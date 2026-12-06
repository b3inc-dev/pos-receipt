/**
 * 会員証: タグで見つからないお客様を、裏で全件から探すキュー（pg-boss / PostgreSQL）。
 *
 * なぜ: 2026-12-05 14:09〜14:17（JST）の本番で、会員証の画面の中で全件スキャンが約 8 分続き、
 * 店の Shopify の読み取りの枠を使い切って、売上サマリー（POS・裏の計算）まで Throttled で失敗した。
 * いまは画面ではタグだけを見て、見つからなければすぐ「準備しています」を返し、ここで探す。
 *
 * - 1 ジョブ = 1 店 × 1 人（LINE の ID）。同じ人は 1 つしか積まない（policy short + singletonKey）
 * - 同時に動くのは 1 つだけ（batchSize 1）。1 ページは小さく（50 人）、1 ページ読むごとに
 *   読み取りの枠の残りを見て、半分を切っていたら戻るまで待つ（売上サマリー・精算を先に通す）
 * - 見つけたら、その顧客 ID を覚える（画面はタグの検索の反映を待たずに ID で読む）。タグも付く
 * - 最後まで見つからなければ「見つからない」を NOT_FOUND_TTL_MS のあいだ覚え、その間は探し直さない
 * - MEMBER_CARD_BACKGROUND_LOOKUP=0 または false、または DATABASE_URL が無いときは使わない
 *   （画面の中で全件を探す前の動きに戻る）
 *
 * 覚える物はプロセスの中だけ（本番のサーバーは 1 台）。再起動で消えても、タグが付いていれば速く出る。
 */
import PgBoss from "pg-boss";
import {
  getMemberIdByLineId,
  type CustomersJson,
  type GetMemberIdResponse,
  type ThrottleStatus,
} from "../lib/customer.server";
import { sleep } from "../lib/shopifyGraphqlThrottle.server";

export const MEMBER_CARD_LOOKUP_QUEUE_NAME = "pos-receipt-member-card-lookup";

/** 裏の全件スキャンの 1 ページの人数（画面の 250 より小さくし、1 回の読み取りで枠を使いすぎない） */
export const BACKGROUND_PAGE_SIZE = 50;
/** 枠の残りがこの割合を切ったら待つ */
export const KEEP_AVAILABLE_RATIO = 0.5;
/** ページの間の最小の間（ミリ秒） */
export const MIN_PAGE_GAP_MS = 300;
/** 「見つからない」を覚える時間 */
export const NOT_FOUND_TTL_MS = 60 * 60 * 1000;
/** 見つけた顧客 ID を覚える時間（タグの検索に反映されるまでのつなぎ） */
export const FOUND_TTL_MS = 24 * 60 * 60 * 1000;

export type MemberCardLookupJobData = { shopDomain: string; lineUserId: string };

type Remembered = { expiresAt: number };
const notFound = new Map<string, Remembered>();
const found = new Map<string, Remembered & { customerId: string }>();

export function lookupKey(shopDomain: string, lineUserId: string): string {
  return `${shopDomain}|${lineUserId.trim().toLowerCase()}`;
}

/** 試験用 */
export function clearMemberCardLookupMemory(): void {
  notFound.clear();
  found.clear();
}

export function rememberedNotFound(shopDomain: string, lineUserId: string, now = Date.now()): boolean {
  const key = lookupKey(shopDomain, lineUserId);
  const hit = notFound.get(key);
  if (!hit) return false;
  if (hit.expiresAt <= now) {
    notFound.delete(key);
    return false;
  }
  return true;
}

export function rememberedCustomerId(shopDomain: string, lineUserId: string, now = Date.now()): string | null {
  const key = lookupKey(shopDomain, lineUserId);
  const hit = found.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= now) {
    found.delete(key);
    return null;
  }
  return hit.customerId;
}

export function forgetCustomerId(shopDomain: string, lineUserId: string): void {
  found.delete(lookupKey(shopDomain, lineUserId));
}

/**
 * 読み取りの枠の残りが少なければ、戻るまでの時間（ミリ秒）を返す。少なくなければ MIN_PAGE_GAP_MS。
 * 枠の情報が無いときは 1 秒待つ（分からないときは控えめに）。
 */
export function waitMsForThrottle(status: ThrottleStatus | undefined): number {
  const available = status?.currentlyAvailable;
  const max = status?.maximumAvailable;
  const rate = status?.restoreRate;
  if (typeof available !== "number" || typeof max !== "number" || typeof rate !== "number" || rate <= 0 || max <= 0) {
    return 1000;
  }
  const keep = max * KEEP_AVAILABLE_RATIO;
  if (available >= keep) return MIN_PAGE_GAP_MS;
  return Math.max(MIN_PAGE_GAP_MS, Math.ceil(((keep - available) / rate) * 1000));
}

export type LookupJobDeps = {
  getAdmin: (shopDomain: string) => Promise<Parameters<typeof getMemberIdByLineId>[0]>;
  find?: typeof getMemberIdByLineId;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
};

/**
 * 1 人を全件から探す。結果: found・not_found・member_id_not_set。
 * 読めなかった（Throttled を使い切った・API のエラー）ときは投げる（pg-boss がやり直す）。
 */
export async function processMemberCardLookupJob(
  data: MemberCardLookupJobData,
  deps: LookupJobDeps,
): Promise<"found" | "not_found" | "member_id_not_set"> {
  const { shopDomain, lineUserId } = data;
  const last4 = lineUserId.trim().toLowerCase().slice(-4);
  const wait = deps.wait ?? sleep;
  const now = deps.now ?? Date.now;
  const find = deps.find ?? getMemberIdByLineId;
  const admin = await deps.getAdmin(shopDomain);
  const startedAt = now();
  let pages = 0;
  const result: GetMemberIdResponse = await find(admin, lineUserId, {
    shop: shopDomain,
    pageSize: BACKGROUND_PAGE_SIZE,
    sleep: wait,
    onPage: async (json: CustomersJson) => {
      pages += 1;
      await wait(waitMsForThrottle(json.extensions?.cost?.throttleStatus));
    },
  });
  const seconds = Math.round((now() - startedAt) / 1000);
  const key = lookupKey(shopDomain, lineUserId);
  if (result.ok) {
    if (result.customerId) found.set(key, { customerId: result.customerId, expiresAt: now() + FOUND_TTL_MS });
    notFound.delete(key);
    console.info(`[member-card] lookup_found sub=${last4} pages=${pages} seconds=${seconds}`);
    return "found";
  }
  if (result.error === "CUSTOMER_NOT_FOUND") {
    notFound.set(key, { expiresAt: now() + NOT_FOUND_TTL_MS });
    console.info(`[member-card] lookup_not_found sub=${last4} pages=${pages} seconds=${seconds}`);
    return "not_found";
  }
  if (result.error === "MEMBER_ID_NOT_SET") {
    // 見つかったが会員番号が無い。画面は次に開いたとき（タグで）同じ理由を出す
    console.info(`[member-card] lookup_found sub=${last4} pages=${pages} seconds=${seconds} member_id=none`);
    return "member_id_not_set";
  }
  console.warn(`[member-card] lookup_failed sub=${last4} pages=${pages} seconds=${seconds} reason=${result.error}`);
  throw new Error(`member-card lookup failed: ${result.error}`);
}

let bossStartPromise: Promise<PgBoss | null> | null = null;

export function backgroundLookupDisabled(): boolean {
  const v = process.env.MEMBER_CARD_BACKGROUND_LOOKUP;
  return v === "0" || v === "false" || !process.env.DATABASE_URL?.trim();
}

async function startBoss(): Promise<PgBoss | null> {
  if (backgroundLookupDisabled()) return null;
  const boss = new PgBoss({
    connectionString: process.env.DATABASE_URL,
    application_name: "pos-receipt-member-card-lookup",
    max: 2,
  });
  boss.on("error", (err: Error) => console.error("[pg-boss member-card lookup]", err));
  await boss.start();
  await boss
    .createQueue(MEMBER_CARD_LOOKUP_QUEUE_NAME, {
      name: MEMBER_CARD_LOOKUP_QUEUE_NAME,
      // 積んで待っている同じ人は 1 つだけ
      policy: "short",
      retryLimit: 3,
      retryDelay: 60,
      retryBackoff: true,
      // 約 3.6 万人を枠を見ながら読むと 10 分を超えうる
      expireInSeconds: 60 * 60,
    })
    .catch(() => {
      /* キューが既にある */
    });

  await boss.work(MEMBER_CARD_LOOKUP_QUEUE_NAME, { batchSize: 1, pollingIntervalSeconds: 2 }, async (jobs) => {
    for (const job of jobs) {
      await processMemberCardLookupJob(job.data as MemberCardLookupJobData, {
        getAdmin: async (shopDomain) => {
          const { unauthenticated } = await import("../shopify.server");
          return (await unauthenticated.admin(shopDomain)).admin;
        },
      });
    }
  });

  const stop = () => {
    void boss.stop({ timeout: 20000 }).catch(() => {});
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  return boss;
}

/** キューを起こす（1 プロセス 1 回）。使えないときは null。 */
export async function ensureMemberCardLookupWorker(): Promise<PgBoss | null> {
  if (backgroundLookupDisabled()) return null;
  if (!bossStartPromise) {
    bossStartPromise = startBoss().catch((e) => {
      console.error("[pg-boss member-card lookup] start failed:", e);
      bossStartPromise = null;
      return null;
    });
  }
  return bossStartPromise;
}

/** 1 人を裏で探すよう積む。同じ人が待っていれば積まない。キューが使えなければ false。 */
export async function enqueueMemberCardLookup(shopDomain: string, lineUserId: string): Promise<boolean> {
  const boss = await ensureMemberCardLookupWorker();
  if (!boss) return false;
  try {
    const data: MemberCardLookupJobData = { shopDomain, lineUserId };
    await boss.send(MEMBER_CARD_LOOKUP_QUEUE_NAME, data, {
      singletonKey: lookupKey(shopDomain, lineUserId),
      retryLimit: 3,
      retryDelay: 60,
      retryBackoff: true,
      expireInSeconds: 60 * 60,
    });
    console.info(`[member-card] lookup_queued sub=${lineUserId.trim().toLowerCase().slice(-4)}`);
    return true;
  } catch (e) {
    console.warn("[member-card] lookup_failed reason=enqueue", e instanceof Error ? e.message : e);
    return false;
  }
}
