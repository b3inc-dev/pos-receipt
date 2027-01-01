/**
 * 会員証の LINE ID → 顧客の表を DB に残す（T さんの決定 2026-12-29・案 B）。
 * サーバーのメモリの表は出し直すと消え、翌朝タグの無い人が来ると全件を読み直していた（約 28 分）。
 *
 * - LINE ユーザー ID はそのまま残さない。キーは SHA-256 のハッシュ（customer.server.ts の memberCardLineKey）
 * - customers/redact でその顧客を外す。アンインストールで店の分を消す（shop/redact は Shop の削除で一緒に消える）
 */
import prisma from "../db.server";
import type { LineIndex, LineIndexStore } from "./customer.server";

/** 表の中身を JSON にする（{"<ハッシュ>": "gid://shopify/Customer/…"}） */
export function serializeLineIndexEntries(map: Map<string, string>): string {
  return JSON.stringify(Object.fromEntries(map));
}

/** JSON から表の中身に戻す。形が違う値は捨てる。 */
export function parseLineIndexEntries(json: string): Map<string, string> {
  const map = new Map<string, string>();
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return map;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (/^[0-9a-f]{64}$/.test(k) && typeof v === "string" && v.startsWith("gid://shopify/Customer/")) map.set(k, v);
  }
  return map;
}

/** 顧客 ID（数字・GID のどちらでも）の人を表から外す。外した数を返す。 */
export function removeCustomerFromEntries(map: Map<string, string>, customerId: string | number): number {
  const numeric = String(customerId).replace(/\D/g, "");
  if (!numeric) return 0;
  let removed = 0;
  for (const [key, gid] of map) {
    if (gid.replace(/\D/g, "") === numeric) {
      map.delete(key);
      removed += 1;
    }
  }
  return removed;
}

/** customers/redact で外した顧客を残す日数。これより前に始まった表づくりは無いので捨てる */
export const MEMBER_CARD_REDACTED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** 外した顧客の記録 {"<数字 ID>": 時刻(ms)} を読む。古いもの・形が違うものは捨てる */
export function parseRedactedCustomers(json: string | null | undefined, now: number): Map<string, number> {
  const map = new Map<string, number>();
  let raw: unknown;
  try {
    raw = JSON.parse(json ?? "{}");
  } catch {
    return map;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (/^\d+$/.test(k) && typeof v === "number" && now - v < MEMBER_CARD_REDACTED_KEEP_MS) map.set(k, v);
  }
  return map;
}

/** 外した顧客を表から除いた写しを返す */
export function withoutRedactedCustomers(map: Map<string, string>, redacted: Map<string, number>): Map<string, string> {
  if (redacted.size === 0) return map;
  const out = new Map<string, string>();
  for (const [key, gid] of map) {
    if (!redacted.has(gid.replace(/\D/g, ""))) out.set(key, gid);
  }
  return out;
}

/** 残そうとする表が、DB の行より古いか（全件を作った時刻 → 読み足した時刻の順で比べる） */
export function isOlderThanSaved(index: LineIndex, saved: { builtAt: Date; refreshedAt: Date }): boolean {
  const savedBuilt = saved.builtAt.getTime();
  if (index.builtAt !== savedBuilt) return index.builtAt < savedBuilt;
  return index.refreshedAt < saved.refreshedAt.getTime();
}

async function shopIdFor(shopDomain: string): Promise<string | null> {
  const shop = await prisma.shop.findFirst({ where: { shopDomain }, select: { id: true } });
  return shop?.id ?? null;
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "P2002";
}

/**
 * 表は最大 9 万件ほど（JSON で約 9MB・推測）になるので、Prisma の決まり（待ち 2 秒・中 5 秒）では足りないことがある。
 * 時間を決めておく（#199 見直し P3）
 */
export const MEMBER_CARD_TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * 行を鍵をかけて読んでから書く（読む・比べる・書くを 1 回の操作にする。複数台・redact とぶつからない。#199 見直し P3）。
 * 行がまだ無いときに 2 台が同時に作ると片方が P2002 になるので、1 回だけ読み直してやり直す。
 */
async function withLockedRow(
  shopId: string,
  fieldKey: string,
  fn: (tx: Tx, row: { builtAt: Date; refreshedAt: Date; redactedJson: string } | null) => Promise<void>
): Promise<void> {
  const attempt = () =>
    prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "MemberCardLineIndex" WHERE "shopId" = ${shopId} AND "fieldKey" = ${fieldKey} FOR UPDATE`;
      const row = await tx.memberCardLineIndex.findUnique({
        where: { shopId_fieldKey: { shopId, fieldKey } },
        select: { builtAt: true, refreshedAt: true, redactedJson: true },
      });
      await fn(tx, row);
    }, MEMBER_CARD_TX_OPTIONS);
  try {
    await attempt();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    await attempt();
  }
}

export const prismaLineIndexStore: LineIndexStore = {
  async load(shopDomain, fieldKey) {
    const shopId = await shopIdFor(shopDomain);
    if (!shopId) return null;
    const row = await prisma.memberCardLineIndex.findUnique({ where: { shopId_fieldKey: { shopId, fieldKey } } });
    if (!row) return null;
    const index: LineIndex = {
      builtAt: row.builtAt.getTime(),
      refreshedAt: row.refreshedAt.getTime(),
      map: parseLineIndexEntries(row.entriesJson),
    };
    return index;
  },
  async save(shopDomain, fieldKey, index) {
    const shopId = await shopIdFor(shopDomain);
    if (!shopId) return;
    await withLockedRow(shopId, fieldKey, async (tx, existing) => {
      // DB の行のほうが新しい（ほかのサーバー・あとから始まった表づくりが先に残した）ときは上書きしない（#199 見直し P3）
      if (existing && isOlderThanSaved(index, existing)) return;
      // redact の前に始まった表づくりでも、外した顧客は書き戻さない（再起動してメモリの記録が消えても DB の記録で外す）
      const redacted = parseRedactedCustomers(existing?.redactedJson, Date.now());
      const entries = withoutRedactedCustomers(index.map, redacted);
      const data = {
        builtAt: new Date(index.builtAt),
        refreshedAt: new Date(index.refreshedAt),
        entriesJson: serializeLineIndexEntries(entries),
        entryCount: entries.size,
        redactedJson: JSON.stringify(Object.fromEntries(redacted)),
      };
      await tx.memberCardLineIndex.upsert({
        where: { shopId_fieldKey: { shopId, fieldKey } },
        create: { shopId, fieldKey, ...data },
        update: data,
      });
    });
  },
};

/** customers/redact: DB の表からその顧客を外す。外した数を返す。 */
export async function redactMemberCardCustomer(shopDomain: string, customerId: string | number): Promise<number> {
  const shopId = await shopIdFor(shopDomain);
  if (!shopId) return 0;
  const numeric = String(customerId).replace(/\D/g, "");
  if (!numeric) return 0;
  const rows = await prisma.memberCardLineIndex.findMany({ where: { shopId }, select: { fieldKey: true } });
  let removed = 0;
  for (const { fieldKey } of rows) {
    await withLockedRow(shopId, fieldKey, async (tx) => {
      const row = await tx.memberCardLineIndex.findUnique({ where: { shopId_fieldKey: { shopId, fieldKey } } });
      if (!row) return;
      const map = parseLineIndexEntries(row.entriesJson);
      removed += removeCustomerFromEntries(map, numeric);
      // 外した顧客を覚えておき、redact の前に始まった表づくりが残しに来ても外す（30 日で捨てる）
      const now = Date.now();
      const redacted = parseRedactedCustomers(row.redactedJson, now);
      redacted.set(numeric, now);
      await tx.memberCardLineIndex.update({
        where: { shopId_fieldKey: { shopId, fieldKey } },
        data: {
          entriesJson: serializeLineIndexEntries(map),
          entryCount: map.size,
          redactedJson: JSON.stringify(Object.fromEntries(redacted)),
        },
      });
    });
  }
  return removed;
}

/** アンインストール: DB の表から店の分を消す。 */
export async function deleteMemberCardShopIndex(shopDomain: string): Promise<void> {
  await prisma.memberCardLineIndex.deleteMany({ where: { shop: { shopDomain } } });
}

/** DB にその店の表が 1 つでもあるか（起動したときに作り始めるかを決める） */
export async function hasMemberCardIndex(shopDomain: string): Promise<boolean> {
  const row = await prisma.memberCardLineIndex.findFirst({ where: { shop: { shopDomain } }, select: { id: true } });
  return Boolean(row);
}

/**
 * 会員証を使っている店（夜中の作り直し・起動したときの作り始めの対象）。
 * 自社用で LINE とのつなぎ込みが済んでいれば、入っている店（オフラインの鍵がある店）をすべて。
 * それに、表を残している店を足す（#199 見直し P2②。前は表を残している店だけで、出した直後は誰も対象にならなかった）。
 */
export async function memberCardShops({ inhouse, configured }: { inhouse: boolean; configured: boolean }): Promise<string[]> {
  const shops = new Set(await shopsWithMemberCardIndex());
  if (inhouse && configured) {
    const sessions = await prisma.session.findMany({ where: { isOnline: false }, select: { shop: true }, distinct: ["shop"] });
    for (const s of sessions) shops.add(s.shop);
  }
  return [...shops].sort();
}

/** 表を残している店。 */
export async function shopsWithMemberCardIndex(): Promise<string[]> {
  const rows = await prisma.memberCardLineIndex.findMany({
    select: { shop: { select: { shopDomain: true } } },
    distinct: ["shopId"],
  });
  return rows.map((r) => r.shop.shopDomain);
}
