/**
 * Shopify 顧客から LINE ユーザー ID の顧客メタフィールドで照合し、membership.id（会員番号）を取得する。
 * 読む項目と順番は memberCardLineFields.ts（既定: line_crm.line_user_id → socialplus.line。
 * 環境変数 MEMBER_CARD_LINE_ID_METAFIELDS で並べ替えられる）。照合・取得はサーバーのみで行う。
 */

import { createHash } from "node:crypto";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { memberMetafieldValues, type MemberMetafieldNode } from "../utils/memberMetafields";
import { lineFieldFilterState, markFieldNotFilterable } from "./memberCardFieldFilter.server";
import {
  adminGraphqlWithRetry,
  settlementWorkActive,
  sleep,
  ThrottledExhaustedError,
  type AdminGraphqlClient,
} from "./shopifyGraphqlThrottle.server";
import {
  customerLineId,
  fieldLabel,
  fieldLineId,
  fullScanQuery,
  isLegacyLineIdField,
  lineFieldSelections,
  readLineIdFields,
  type LineIdField,
} from "../utils/memberCardLineFields";

/** 読む LINE ユーザー ID の項目を別名（lineField0…）で入れた問い合わせ。 */
export function customersQuery(fields: readonly LineIdField[]): string {
  const line = lineFieldSelections(fields);
  return `#graphql
  query findCustomerByLineId($query: String!, $first: Int!, $after: String, ${line.variableDefs}) {
    customers(first: $first, query: $query, after: $after) {
      nodes {
        id
        metafield(namespace: "membership", key: "id") {
          value
        }
        ${line.selections}
        spRankName: metafield(namespace: "shop_point", key: "rank_name") {
          value
        }
        spPointsApproved: metafield(namespace: "shop_point", key: "points_approved") {
          value
        }
        spRankDecisionPurchasePrice: metafield(namespace: "shop_point", key: "rank_decision_purchase_price") {
          value
        }
        spUpcomingExpirations: metafield(namespace: "shop_point", key: "upcoming_expirations") {
          value
        }
        vipRankName: metafield(namespace: "vip", key: "rank_name") {
          value
        }
        vipPointsApproved: metafield(namespace: "vip", key: "points_approved") {
          value
        }
        vipRankDecisionPurchasePrice: metafield(namespace: "vip", key: "rank_decision_purchase_price") {
          value
        }
        vipExpiryDate: metafield(namespace: "vip", key: "expiry_date") {
          value
        }
        vipExpiringPoints: metafield(namespace: "vip", key: "expiring_points") {
          value
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;
}

const TAGS_ADD_MUTATION = `#graphql
  mutation tagsAdd($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) {
      node { id }
      userErrors { field message }
    }
  }
`;

/** タグ検索のプレフィックス。例: "line:u1234..." */
const LINE_TAG_PREFIX = 'line:';

export interface GetMemberIdResult {
  ok: true;
  memberId: string;
  rankName?: string;
  pointsApproved?: string;
  /** ランク判定用累計購入額（円）。未設定時は undefined */
  rankDecisionPurchasePrice?: number;
  /** ポイント失効予定日（shop_point.upcoming_expirations の最も早い日、無ければ vip.expiry_date）。未設定時は undefined */
  expiryDate?: string;
  /** 失効予定ポイント数（同じ日の点数、無ければ vip.expiring_points）。未設定時は undefined */
  expiringPoints?: string;
}

export interface GetMemberIdError {
  ok: false;
  error: "CUSTOMER_NOT_FOUND" | "MEMBER_ID_NOT_SET" | "API_ERROR" | "THROTTLED";
}

export type GetMemberIdResponse = GetMemberIdResult | GetMemberIdError;

const FIRST_PAGE = 250;

type CustomersJson = {
  data?: {
    customers?: {
      nodes?: Array<{
        id: string;
        metafield?: { value?: string } | null;
      } & MemberMetafieldNode & Record<string, unknown>>;
      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
    };
  };
  errors?: Array<{ message?: string }>;
  extensions?: {
    cost?: {
      requestedQueryCost?: number;
      actualQueryCost?: number;
      throttleStatus?: { maximumAvailable: number; currentlyAvailable: number; restoreRate: number };
    };
  };
};

type CustomerNode = {
  id: string;
  metafield?: { value?: string } | null;
} & MemberMetafieldNode;

/** ノードからメンバー情報を組み立てる共通処理 */
function buildMemberResult(node: CustomerNode): GetMemberIdResult | GetMemberIdError {
  const memberIdRaw = node?.metafield?.value;
  const memberId = typeof memberIdRaw === "string" ? memberIdRaw.trim() : undefined;
  if (!memberId) return { ok: false, error: "MEMBER_ID_NOT_SET" };

  const { rankName, pointsApproved, rankDecisionPurchasePrice, expiryDate, expiringPoints } = memberMetafieldValues(node);
  return { ok: true, memberId, rankName, pointsApproved, rankDecisionPurchasePrice, expiryDate, expiringPoints };
}

// ── 全件を見て作る「LINE ユーザー ID → 顧客 ID」の表 ──
// 2026-12-19 の本番: タグの無いお客様ごとに全件（約 8 分）を見ていて、会員証の問い合わせが 1 列に並び、
// 後ろの人は数十分待たされ、待つ間に Shopify の鍵（1 時間で切れる）が切れて 401 でまとめて失敗した。
// また全件を見続けて Shopify の枠を使い切り、精算・売上サマリーも Throttled で失敗した。
// そこで、全件を見るのは店・項目ごとに同時に 1 回だけにし、見た結果を表にして 15 分使い回す。
// 問い合わせは表ができるのを最大 25 秒だけ待ち、間に合わなければ「混雑」を返す（表づくりは裏で続く）。

/** 表を使い回す時間。過ぎたら次の問い合わせで「変わった人だけ」読み足す。 */
export const MEMBER_CARD_INDEX_TTL_MS = 15 * 60 * 1000;
/** 全件を見直す間隔。これより新しい表は、変わった人（updated_at）だけ読み足して使う。 */
export const MEMBER_CARD_FULL_REBUILD_MS = 6 * 60 * 60 * 1000;
/**
 * 表を DB に残す店（indexStore を渡す route）は、全件の見直しを 24 時間に 1 回にする（夜中 4:00 の作り直しがあるので、
 * 昼の 10:00・16:00・22:00 ごろに精算の時間帯で約 28 分の全件を読まない。#199 見直し P2）。
 * 古い行は、表で見つけた人を読み直して今の LINE ID と合うか確かめるので、別の人は返さない。
 */
export const MEMBER_CARD_FULL_REBUILD_WITH_DB_MS = 24 * 60 * 60 * 1000;
/** 表にいない人が来たとき、表がこれより古ければ変わった人だけ読み足してから答える（連携したばかりの人のため）。 */
export const MEMBER_CARD_MISS_REFRESH_MS = 2 * 60 * 1000;
/** 読み足すときに前の時刻からさかのぼる幅（時計のずれ・反映の遅れの分）。 */
const INCREMENTAL_OVERLAP_MS = 10 * 60 * 1000;
/** 表づくりは Shopify の枠がこの割合より少なくなったら、戻るまで待つ（精算・売上サマリーの分を残す）。 */
export const MEMBER_CARD_BUDGET_FLOOR = 0.8;
/** 精算・売上の読み込みが動いている間、表づくりが待つ間隔と、1 ページで待つ上限 */
export const MEMBER_CARD_YIELD_STEP_MS = 1000;
export const MEMBER_CARD_YIELD_CAP_MS = 2 * 60 * 1000;
/** 枠が戻るのを 1 回で待つ上限（restoreRate から床まで戻る時間を計算して待つ。ふつうは 10 秒以内）。 */
const BUDGET_WAIT_CAP_MS = 30 * 1000;
/** 1 回の問い合わせが表を待つ時間。過ぎたら「混雑」を返す。 */
export const MEMBER_CARD_WAIT_MS = 25 * 1000;
/**
 * 後ろに項目がある項目（既定の line_crm.line_user_id）の表を初めて作るとき、待つのはここまで。
 * 間に合わなければ後の項目（socialplus.line）の表で答える（#199 見直し P2①。1/7 の LINE CRM の切り替えで、
 * line_crm の全件読みが終わるまで全員が 503 にならないように）。
 */
export const MEMBER_CARD_FIRST_BUILD_GRACE_MS = 3 * 1000;
/** 表づくりでページの間に置く最小の間。枠が減っていればもっと待つ（paceByBudget）。 */
export const MEMBER_CARD_PAGE_PAUSE_MS = 300;
/**
 * 表づくりの途中で Shopify の鍵を取り直す間隔。
 * 鍵（offline token）は 1 時間で切れ、問い合わせの始めに受け取った鍵は「あと 5 分以上ある」ことしか保証されない。
 * 枠を半分に保つと全件は 25 分以上かかることがあり、12/22 18:58 に途中で 401 になって表ができなかった。
 */
export const MEMBER_CARD_ADMIN_REFRESH_MS = 3 * 60 * 1000;

/**
 * builtAt = 全件を見終えた時刻、refreshedAt = 最後に読み足した（または全件を見た）時刻。
 * map のキーは LINE ユーザー ID のハッシュ（memberCardLineKey）、値は顧客 GID。
 */
export type LineIndex = { builtAt: number; refreshedAt: number; map: Map<string, string> };
type IndexOutcome = LineIndex | "none" | "failed" | "throttled";

/**
 * 表を DB に残す入れ物（T さんの決定 2026-12-29・案 B）。出し直したあとは DB から読み、変わった人だけ読み足す。
 * route と夜中の作り直しだけが渡す（試験では渡さない＝今までどおりメモリだけ）。
 */
export type LineIndexStore = {
  load(shop: string, fieldKey: string): Promise<LineIndex | null>;
  save(shop: string, fieldKey: string, index: LineIndex): Promise<void>;
};

const lineIndexCache = new Map<string, LineIndex>();
const lineIndexBuilds = new Map<string, Promise<IndexOutcome>>();
const lineIndexLoads = new Map<string, Promise<void>>();
/** DB に最後に残した時刻（読み足しのたびに数 MB を書かないよう、読み足しは 30 分に 1 回まで残す） */
const lineIndexSavedAt = new Map<string, number>();
/** 表を DB に残した結果（キーごとに最後の 1 回）。null はうまくいった、文は失敗の訳。夜中の作り直しが待って数える */
const lineIndexSaveResults = new Map<string, Promise<string | null>>();
/** 作りかけが全件の表づくりか（読み足しでないか）。夜中・起動したときの作り直しが、全件の作りかけに相乗りできるように */
const lineIndexBuildFull = new Map<string, boolean>();
export const MEMBER_CARD_INCREMENTAL_SAVE_MS = 30 * 60 * 1000;

/** 試験用: 表と作りかけの記録を消す。 */
export function resetMemberCardLineIndex(): void {
  lineIndexCache.clear();
  lineIndexBuilds.clear();
  lineIndexBuildFull.clear();
  lineIndexSaveResults.clear();
  lineIndexLoads.clear();
  lineIndexSavedAt.clear();
  redactedCustomers.clear();
}

/**
 * 表のキー: LINE ユーザー ID を前後の空白を取って小文字にし、SHA-256 にしたもの。
 * DB には LINE ユーザー ID をそのまま残さない（T さんの決定 2026-12-29）。
 */
export function memberCardLineKey(lineUserId: string): string {
  return createHash("sha256").update(lineUserId.trim().toLowerCase()).digest("hex");
}

/**
 * customers/redact で外した顧客（店ごと）。redact の前に始まった表づくりが終わったとき、
 * 消した顧客の行を書き戻さないよう、表に入れる前にもう一度外す（#199 見直し P2）。
 */
const redactedCustomers = new Map<string, Set<string>>();

/** 作り終えた表から、redact した顧客を外す */
function dropRedactedCustomers(shop: string | undefined, index: LineIndex): void {
  const ids = redactedCustomers.get(shop ?? "");
  if (!ids || ids.size === 0) return;
  for (const [lineKey, gid] of index.map) {
    const numeric = numericCustomerId(gid);
    if (numeric && ids.has(numeric)) index.map.delete(lineKey);
  }
}

/** customers/redact: メモリの表からその顧客を外す（DB は memberCardLineIndexStore.server.ts で外す）。 */
export function forgetMemberCardCustomer(shop: string, customerId: string | number): number {
  const numeric = String(customerId).replace(/\D/g, "");
  if (!numeric) return 0;
  const ids = redactedCustomers.get(shop) ?? new Set<string>();
  ids.add(numeric);
  redactedCustomers.set(shop, ids);
  let removed = 0;
  for (const [key, index] of lineIndexCache) {
    if (!key.startsWith(`${shop}\n`)) continue;
    for (const [lineKey, gid] of index.map) {
      if (numericCustomerId(gid) === numeric) {
        index.map.delete(lineKey);
        removed += 1;
      }
    }
  }
  return removed;
}

/** アンインストール・shop/redact: メモリの表から店の分を消す。 */
export function forgetMemberCardShop(shop: string): void {
  for (const key of [...lineIndexCache.keys()]) {
    if (key.startsWith(`${shop}\n`)) lineIndexCache.delete(key);
  }
}

function lineIndexKey(shop: string | undefined, field: LineIdField): string {
  return `${shop ?? ""}\n${fieldLabel(field)}`;
}

function numericCustomerId(gid: string): string | undefined {
  const m = /(\d+)$/.exec(gid);
  return m ? m[1] : undefined;
}

/**
 * LINE user ID（sub）に一致する LINE ユーザー ID の顧客メタフィールドを持つ顧客を検索し、
 * その顧客の membership.id（会員番号）を返す。
 *
 * 顧客の LINE ユーザー ID は、読む項目（既定: line_crm.line_user_id → socialplus.line）を並べた順で
 * 最初に値が入っている項目の値（memberCardLineFields.ts の customerLineId）。
 *
 * ファストパス: tag:"line:<lineUserId>" で1回検索（タグ登録済みの場合）。
 * スローパス:  項目ごとに metafields.<namespace>.<key>:* で全件を見て表を作り（店・項目ごとに同時に 1 回、15 分使い回す）、
 *              表で見つけた顧客 ID でその人だけを読み直す。表を 25 秒待っても間に合わなければ THROTTLED。
 *              socialplus.line 以外は、定義の絞り込みが効く項目だけ（memberCardFieldFilter.server.ts）。
 *              先の項目を見られなかったら、後の項目は見ずに API_ERROR（別の人を返さない）。
 *              見つかった顧客に line: タグを fire-and-forget で追加し、次回からファストパスが効く。
 */
export async function getMemberIdByLineId(
  admin: Pick<AdminApiContext, "graphql">,
  lineUserId: string,
  options: {
    fields?: readonly LineIdField[];
    sleep?: (ms: number) => Promise<void>;
    shop?: string;
    now?: () => number;
    waitMs?: number;
    pagePauseMs?: number;
    indexTtlMs?: number;
    fullRebuildMs?: number;
    missRefreshMs?: number;
    /** 後ろに項目がある項目の、初めての表づくりを待つ時間（ミリ秒）。試験で差しかえる。 */
    firstBuildGraceMs?: number;
    /** 表づくりの途中で鍵を取り直すための関数（route では unauthenticated.admin(shop)）。無ければ admin を使い続ける。 */
    freshAdmin?: () => Promise<Pick<AdminApiContext, "graphql">>;
    adminRefreshMs?: number;
    /** 精算・売上の読み込みが動いているか（動いている間は表づくりを待つ）。試験で差しかえる。 */
    moneyWorkActive?: () => boolean;
    /** 表を DB に残す入れ物（route・夜中の作り直しだけが渡す）。 */
    indexStore?: LineIndexStore;
    /** 夜中の作り直し: 探さずに、項目ごとに全件を見て表を作り直すだけ（rebuildMemberCardLineIndex から使う）。 */
    rebuildOnly?: (fieldKey: string, outcome: string) => void;
  } = {}
): Promise<GetMemberIdResponse> {
  if (!lineUserId?.trim() && !options.rebuildOnly) {
    return { ok: false, error: "CUSTOMER_NOT_FOUND" };
  }

  const fields = options.fields && options.fields.length > 0 ? options.fields : readLineIdFields();
  const wait = options.sleep ?? sleep;
  const now = options.now ?? Date.now;
  const waitMs = options.waitMs ?? MEMBER_CARD_WAIT_MS;
  const pagePauseMs = options.pagePauseMs ?? MEMBER_CARD_PAGE_PAUSE_MS;
  const indexTtlMs = options.indexTtlMs ?? MEMBER_CARD_INDEX_TTL_MS;
  const fullRebuildMs =
    options.fullRebuildMs ?? (options.indexStore ? MEMBER_CARD_FULL_REBUILD_WITH_DB_MS : MEMBER_CARD_FULL_REBUILD_MS);
  const missRefreshMs = options.missRefreshMs ?? MEMBER_CARD_MISS_REFRESH_MS;
  const firstBuildGraceMs = options.firstBuildGraceMs ?? MEMBER_CARD_FIRST_BUILD_GRACE_MS;
  const adminRefreshMs = options.adminRefreshMs ?? MEMBER_CARD_ADMIN_REFRESH_MS;
  const moneyWorkActive = options.moneyWorkActive ?? settlementWorkActive;
  const query = customersQuery(fields);
  const lineVariables = lineFieldSelections(fields).variables;
  const lineIdNorm = lineUserId.trim().toLowerCase();
  const lineKeyNorm = memberCardLineKey(lineIdNorm);
  const startedAt = now();
  const waitUntil = startedAt + waitMs;
  console.info("[member-card] Searching for LINE sub (last4):", lineIdNorm.slice(-4));

  const matches = (node: CustomerNode & Record<string, unknown>) => {
    const storedLineId = customerLineId(node, fields);
    return Boolean(storedLineId && storedLineId.toLowerCase() === lineIdNorm);
  };

  const runQuery = async (search: string, after: string | null): Promise<CustomersJson> => {
    const res = await admin.graphql(query, {
      variables: { query: search, first: FIRST_PAGE, after, ...lineVariables },
    });
    return (await res.json()) as CustomersJson;
  };

  /** 検索。Throttled は待ってやり直し（2s → 4s → 8s → 16s）、使い切ったら ThrottledExhaustedError を投げる。 */
  const runQueryWithRetry = (
    search: string,
    after: string | null,
    deadlineAt?: number,
    client: Pick<AdminApiContext, "graphql"> = admin
  ): Promise<CustomersJson> =>
    adminGraphqlWithRetry<CustomersJson>(
      client as unknown as AdminGraphqlClient,
      query,
      { variables: { query: search, first: FIRST_PAGE, after, ...lineVariables } },
      "member-card customers",
      { sleep: wait, deadlineAt, now }
    );

  /** 枠が床より少なければ、戻るまで待つ（最大 10 秒）。cost が無い client では固定の間だけ置く。 */
  const paceByBudget = async (json: CustomersJson) => {
    const t = json.extensions?.cost?.throttleStatus;
    let waitFor = pagePauseMs;
    if (t && t.maximumAvailable > 0 && t.restoreRate > 0) {
      const floor = t.maximumAvailable * MEMBER_CARD_BUDGET_FLOOR;
      if (t.currentlyAvailable < floor) {
        waitFor = Math.max(waitFor, Math.min(BUDGET_WAIT_CAP_MS, Math.ceil(((floor - t.currentlyAvailable) / t.restoreRate) * 1000)));
      }
    }
    if (waitFor > 0) await wait(waitFor);
    // 精算・売上の読み込みが動いている間は、次のページを読まずに待つ（集計を先にする。1 ページで最大 2 分）
    let yielded = 0;
    while (moneyWorkActive() && yielded < MEMBER_CARD_YIELD_CAP_MS) {
      await wait(MEMBER_CARD_YIELD_STEP_MS);
      yielded += MEMBER_CARD_YIELD_STEP_MS;
    }
    return yielded;
  };

  /**
   * 1 項目を見て表を作る。base を渡すと「変わった人だけ」（updated_at が since より後）を読み足す。
   * 値の空の人が返れば絞り込みが効いていないと見て "none"。
   */
  const buildFieldIndex = async (
    field: LineIdField,
    fieldIndex: number,
    base?: LineIndex
  ): Promise<IndexOutcome> => {
    const legacy = isLegacyLineIdField(field);
    const startedScan = now();
    const since = base ? new Date(base.refreshedAt - INCREMENTAL_OVERLAP_MS).toISOString() : null;
    const search = since ? `${fullScanQuery(field)} AND updated_at:>'${since}'` : fullScanQuery(field);
    const map = base ? new Map(base.map) : new Map<string, string>();
    let cursor: string | null = null;
    let pageCount = 0;
    let seen = 0;
    let yieldedMs = 0;
    // 長い表づくりの間に鍵が切れないよう、一定の間隔で取り直す（取り直しに失敗したら今の鍵で続ける）。
    let scanAdmin = admin;
    let adminAt = startedScan;
    const currentAdmin = async () => {
      if (options.freshAdmin && now() - adminAt >= adminRefreshMs) {
        try {
          scanAdmin = await options.freshAdmin();
          adminAt = now();
        } catch (err) {
          console.warn("[member-card] Could not refresh admin during index build:", err instanceof Error ? err.message : err);
        }
      }
      return scanAdmin;
    };
    try {
      while (true) {
        const json = await runQueryWithRetry(search, cursor, undefined, await currentAdmin());
        if (json.errors?.length) {
          // 本文で errors を返す client のとき（@shopify/shopify-api は投げるので下の catch に来る）。
          console.error("Customer query errors:", search, json.errors);
          return "failed";
        }
        const nodes = json.data?.customers?.nodes ?? [];
        const pageInfo = json.data?.customers?.pageInfo;
        if (pageCount === 0 && !base) {
          if (nodes.length === 0) console.warn("[member-card]", search, "returned 0 customers.");
          else
            console.info(
              "[member-card] Full scan first page:", search, nodes.length, "customers",
              // 1 回の問い合わせの重さ（Shopify の上限は 1000。#199 の P1 で開発ストアの数字を取る）
              `requestedQueryCost=${json.extensions?.cost?.requestedQueryCost ?? "?"}`,
              `actualQueryCost=${json.extensions?.cost?.actualQueryCost ?? "?"}`
            );
        }
        for (const node of nodes) {
          if (!node) continue;
          seen += 1;
          if (!legacy && !fieldLineId(node, fieldIndex)) {
            // 絞り込みが効いていれば値のある人だけが返る。値の空の人がいれば全顧客を見ている。
            console.warn("[member-card] Filter ignored (customer without value returned). Stop full scan:", search);
            markFieldNotFilterable(options.shop, field);
            return "none";
          }
          const stored = customerLineId(node, fields);
          if (stored) {
            const key = memberCardLineKey(stored);
            // 同じ LINE ID が 2 人にあるとき: 全件では先に返った人（Shopify の並び順で先の人）を残し、
            // 読み足しでは新しく変わった人で上書きする（LINE の連携を別の人に付け替えたときに新しい人を出す）。
            // 前の 1 人ずつ全件を見る作りも、先に見つけた人を返していた。
            if (base || !map.has(key)) map.set(key, node.id);
          }
        }
        if (!pageInfo?.hasNextPage || !pageInfo?.endCursor) break;
        cursor = pageInfo.endCursor;
        pageCount++;
        yieldedMs += await paceByBudget(json);
      }
      console.info(
        base ? "[member-card] Index refreshed:" : "[member-card] Index built:",
        fieldLabel(field), map.size, "ids,", seen, "read,", pageCount + 1, "pages,", now() - startedScan, "ms,",
        "waited for settlement", Math.round(yieldedMs / 1000), "s"
      );
      return base
        ? { builtAt: base.builtAt, refreshedAt: startedScan, map }
        : { builtAt: startedScan, refreshedAt: startedScan, map };
    } catch (err) {
      if (err instanceof ThrottledExhaustedError) {
        console.warn("[member-card] Index build throttled:", fieldLabel(field));
        return "throttled";
      }
      console.error("[member-card] Full scan failed for", fieldLabel(field), err instanceof Error ? err.message : err);
      return "failed";
    }
  };

  /** メモリに表が無ければ、DB に残した表を 1 回だけ読む（出し直したあと）。読めなくても続ける。 */
  const triedLoad = new Set<string>();
  const loadPersistedIndex = async (key: string, field: LineIdField) => {
    const store = options.indexStore;
    if (!store || !options.shop || lineIndexCache.has(key)) return;
    // 1 回の問い合わせで DB を読むのは 1 回まで（読めなければ次の問い合わせで読む）
    if (triedLoad.has(key)) return;
    triedLoad.add(key);
    let loading = lineIndexLoads.get(key);
    if (!loading) {
      const shop = options.shop;
      loading = store
        .load(shop, fieldLabel(field))
        .then((saved) => {
          if (saved && !lineIndexCache.has(key)) {
            dropRedactedCustomers(shop, saved);
            lineIndexCache.set(key, saved);
            console.info(
              "[member-card] Index loaded from DB:", fieldLabel(field), saved.map.size, "ids,",
              "built", Math.round((now() - saved.builtAt) / 60000), "min ago"
            );
          }
        })
        .catch((err) => {
          console.warn("[member-card] Could not load index from DB:", fieldLabel(field), err instanceof Error ? err.message : err);
          // 一度の失敗で二度と読まない、にならないよう、次の問い合わせでもう一度読む（#199 見直し P3）
          lineIndexLoads.delete(key);
        });
      lineIndexLoads.set(key, loading);
    }
    await loading;
  };

  /** 作った表を DB に残す（待たない。失敗してもメモリの表で続ける）。全件の表は毎回、読み足しは 30 分に 1 回まで。 */
  const saveIndex = (key: string, field: LineIdField, index: LineIndex, full: boolean) => {
    const store = options.indexStore;
    if (!store || !options.shop) return;
    if (full && index.map.size === 0) {
      // エラー無しで 0 件だった全件の表で、DB の表を消さない（#199 見直し P3）
      console.warn("[member-card] Full index has 0 ids. Not saving to DB:", fieldLabel(field));
      lineIndexSaveResults.set(key, Promise.resolve("empty"));
      return;
    }
    const last = lineIndexSavedAt.get(key);
    if (!full && last !== undefined && now() - last < MEMBER_CARD_INCREMENTAL_SAVE_MS) return;
    lineIndexSavedAt.set(key, now());
    lineIndexSaveResults.set(
      key,
      store.save(options.shop, fieldLabel(field), index).then(
        () => null,
        (err) => {
          const reason = err instanceof Error ? err.message : String(err);
          console.warn("[member-card] Could not save index to DB:", fieldLabel(field), reason);
          return reason;
        }
      )
    );
  };

  /**
   * 表を返す。新しい表があればそれ、作りかけがあれば相乗り、無ければ作り始める。待ちすぎたら "timeout"。
   * 表が 15 分より古く、全件の見直しの間隔（DB に残す店は 24 時間・残さないときは 6 時間）より新しければ、
   * 変わった人だけ読み足す（全件は見ない）。
   * refreshIfOlderThan を渡すと、表がそれより古いときも読み足す（表にいない人が来たとき）。
   */
  const fieldIndexFor = async (
    field: LineIdField,
    fieldIndex: number,
    refreshIfOlderThan?: number,
    forceFull = false,
    graceMs?: number
  ): Promise<IndexOutcome | "timeout" | "building"> => {
    const key = lineIndexKey(options.shop, field);
    await loadPersistedIndex(key, field);
    const cached = lineIndexCache.get(key);
    const maxAge = refreshIfOlderThan ?? indexTtlMs;
    if (!forceFull && cached && now() - cached.refreshedAt < maxAge) return cached;

    let build = lineIndexBuilds.get(key);
    if (build && forceFull) {
      // 作りかけが全件の表づくりなら、それに相乗りして終える（起動した直後に問い合わせが来たとき、全件読みを 2 回重ねない。#199 見直し P3①）
      if (lineIndexBuildFull.get(key)) return build;
      // 夜中の作り直し: 作りかけ（読み足し）が終わるのを待ってから、全件を見る
      await build.catch(() => undefined);
      build = lineIndexBuilds.get(key);
    }
    if (!build) {
      const incremental = !forceFull && cached && now() - cached.builtAt < fullRebuildMs ? cached : undefined;
      console.info(
        incremental ? "[member-card] Refreshing index (changed customers only):" : "[member-card] Tag miss. Building index (full scan):",
        fieldLabel(field)
      );
      build = buildFieldIndex(field, fieldIndex, incremental)
        .then((outcome) => {
          if (typeof outcome === "object") {
            const previous = lineIndexCache.get(key);
            if (!incremental && outcome.map.size === 0 && previous && previous.map.size > 0) {
              // エラー無しで 0 件だった全件の表で、前の表を置きかえない。置きかえると、そのあとの読み足しで
              // DB までほぼ空になり、24 時間「見つからない」が続く（#199 見直し P3）
              console.warn("[member-card] Full index has 0 ids. Keeping previous index:", fieldLabel(field), previous.map.size, "ids");
              return previous;
            }
            dropRedactedCustomers(options.shop, outcome);
            lineIndexCache.set(key, outcome);
            saveIndex(key, field, outcome, !incremental);
          }
          return outcome;
        })
        .catch((): IndexOutcome => "failed")
        .finally(() => {
          if (lineIndexBuilds.get(key) === build) {
            lineIndexBuilds.delete(key);
            lineIndexBuildFull.delete(key);
          }
        });
      lineIndexBuilds.set(key, build);
      lineIndexBuildFull.set(key, !incremental);
    } else {
      console.info("[member-card] Tag miss. Joining index build:", fieldLabel(field));
    }

    if (forceFull) return build;
    // 後ろに項目がある、初めての表づくり: 少しだけ待ち、まだなら作りかけを待たずに次の項目の表で探す（#199 見直し P2①）
    const remaining = graceMs !== undefined ? Math.min(graceMs, Math.max(0, waitUntil - now())) : waitUntil - now();
    if (remaining <= 0) return graceMs !== undefined ? "building" : "timeout";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout" | "building">((resolve) => {
      timer = setTimeout(() => resolve(graceMs !== undefined ? "building" : "timeout"), remaining);
    });
    try {
      return await Promise.race([build, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  try {
    // ── 夜中の作り直し: 探さずに、項目ごとに全件を見て表を作り直す（T さんの決定 2026-12-29・4:00）──
    if (options.rebuildOnly) {
      for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
        const field = fields[fieldIndex];
        if (!isLegacyLineIdField(field)) {
          const state = await lineFieldFilterState(admin, options.shop, field, now(), { sleep: wait });
          if (state !== "usable") {
            options.rebuildOnly(fieldLabel(field), `skipped (${state})`);
            if (state === "unknown") break;
            continue;
          }
        }
        const key = lineIndexKey(options.shop, field);
        // 出し直したあとメモリが空でも、DB の表を読んでから前の表を取る（前の表を残したときに「kept previous」と出す。#199 見直し P3①）
        await loadPersistedIndex(key, field);
        const before = lineIndexCache.get(key);
        lineIndexSaveResults.delete(key);
        const outcome = await fieldIndexFor(field, fieldIndex, undefined, true);
        // DB に残せたかまで待つ。残せなければ失敗として返す（次の出し直しで古い行を使い、昼に全件読みになるのを知らせる。#199 見直し P2）
        const notSaved = typeof outcome === "object" && outcome !== before ? await (lineIndexSaveResults.get(key) ?? null) : null;
        options.rebuildOnly(
          fieldLabel(field),
          typeof outcome !== "object"
            ? outcome
            : outcome === before
              ? `kept previous ${outcome.map.size} ids (full scan returned 0)`
              : notSaved
                ? `built ${outcome.map.size} ids (not saved: ${notSaved})`
                : `built ${outcome.map.size} ids`
        );
        if (outcome === "failed" || outcome === "throttled") break;
      }
      return { ok: false, error: "CUSTOMER_NOT_FOUND" };
    }

    // ── ファストパス: タグ検索（write_customers スコープ取得後、2回目以降に有効）──
    const lineTag = `${LINE_TAG_PREFIX}${lineIdNorm}`;
    const tagJson = await runQuery(`tag:"${lineTag}"`, null).catch(() => null);
    if (tagJson && !tagJson.errors?.length) {
      const tagNodes = tagJson.data?.customers?.nodes ?? [];
      for (const node of tagNodes) {
        if (!node || !matches(node)) continue;
        console.info("[member-card] Cache hit via tag (last4):", lineIdNorm.slice(-4));
        return buildMemberResult(node);
      }
    }

    // ── スローパス: 項目ごとに表で探す ──
    // socialplus.line（前からの項目）は main と同じく、定義を確かめずに全件を見る。
    // ほかの項目は、定義で絞り込みが効く（adminFilterable が FILTERABLE）と確かめられたときだけ見る。
    // 定義が無い・絞り込みがオフの項目は「確かめた。見ない」として次の項目へ進む。
    // その項目を見られなかったときは、後の項目へ進まずに API_ERROR を返す（固く倒す。レビュー #36 の P2-1）。
    // 古い表で答えた・読み足しに失敗した項目で見つからなかったか。
    // 連携したばかりの人がまだ表にいないだけかもしれないので、最後まで見つからなければ「見つからない」とは言わず、
    // 一時的なこととして THROTTLED（503・「しばらくしてから」）を返す（502 などの失敗も同じ。#183 見直し P3①）。
    let unsureMiss = false;
    for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
      const field = fields[fieldIndex];
      let staleReason: string | null = null;
      if (!isLegacyLineIdField(field)) {
        const state = await lineFieldFilterState(admin, options.shop, field, now(), { sleep: wait });
        if (state !== "usable") {
          console.warn("[member-card] Skip full scan: filter not usable for", fieldLabel(field), state);
          if (state === "unknown") {
            console.warn("[member-card] Could not scan", fieldLabel(field), "- stop (no later field). sub (last4):", lineIdNorm.slice(-4));
            return { ok: false, error: "API_ERROR" };
          }
          continue;
        }
      }

      // この項目の表がまだ無く（メモリにも DB にも）、後ろに項目があるときは、表づくりを始めるだけにして
      // 作り終わるまで待たず、次の項目の表で探す。1/7 の LINE CRM の切り替えで line_crm.line_user_id の表を
      // 初めて作る間も、socialplus.line の表にいる人には答えられる（#199 見直し P2①）。
      const fieldKey = lineIndexKey(options.shop, field);
      await loadPersistedIndex(fieldKey, field);
      const hasLaterField = fieldIndex < fields.length - 1;
      let outcome: Awaited<ReturnType<typeof fieldIndexFor>>;
      if (hasLaterField && !lineIndexCache.has(fieldKey)) {
        outcome = await fieldIndexFor(field, fieldIndex, undefined, false, firstBuildGraceMs);
        if (outcome === "building") {
          // 表づくりは裏で続く。後の項目で見つからなくても、この項目にいる人かもしれないので「見つからない」とは言わない。
          // 失敗（failed・throttled）は今までどおり下で止める（後の項目へは進まない。レビュー #36 の P2-1）
          console.warn("[member-card] Index not ready yet. Answer from later field:", fieldLabel(field));
          unsureMiss = true;
          continue;
        }
      } else {
        outcome = await fieldIndexFor(field, fieldIndex);
      }
      // 15 分・6 時間を過ぎた読み足し・見直しが失敗・枠切れ・時間切れでも、手元に表があればそれで答える
      // （全件を見た表なので「いない」も言える。初めての表づくりのときだけ下で混雑・エラーを返す）。
      if (typeof outcome !== "object" && outcome !== "none") {
        const stale = lineIndexCache.get(lineIndexKey(options.shop, field));
        if (stale) {
          console.warn("[member-card] Index refresh not available (", outcome, "). Using previous index:", fieldLabel(field));
          staleReason = outcome;
          outcome = stale;
        }
      }
      // 表にいない人で、表が 2 分より古ければ、変わった人だけ読み足してからもう一度見る（連携したばかりの人）。
      // この問い合わせで読み足しがもう失敗していたら、もう一度は読まない（障害の間に読みが 2 倍にならないように。#183 見直し P3②）。
      if (
        typeof outcome === "object" &&
        !staleReason &&
        !outcome.map.has(lineKeyNorm) &&
        now() - outcome.refreshedAt >= missRefreshMs
      ) {
        const refreshed = await fieldIndexFor(field, fieldIndex, missRefreshMs);
        if (typeof refreshed === "object") {
          outcome = refreshed;
          staleReason = null;
        } else if (refreshed !== "none") {
          // 読み足しが失敗・時間切れ。手元の表にいなくても、連携したばかりの人かもしれない。
          staleReason = refreshed;
        }
      }
      if (outcome === "timeout") {
        console.warn("[member-card] Index not ready within", waitMs, "ms. Reply THROTTLED. sub (last4):", lineIdNorm.slice(-4));
        return { ok: false, error: "THROTTLED" };
      }
      if (outcome === "throttled") return { ok: false, error: "THROTTLED" };
      if (outcome === "failed") {
        // 見られなかった項目にいる人かもしれないので、後の項目で探さず「見つからない」とも言わない。
        console.warn("[member-card] Could not scan", fieldLabel(field), "- stop (no later field). sub (last4):", lineIdNorm.slice(-4));
        return { ok: false, error: "API_ERROR" };
      }
      if (outcome === "none") continue;

      const customerGid = outcome.map.get(lineKeyNorm);
      if (!customerGid) {
        if (staleReason) unsureMiss = true;
        continue;
      }
      const numericId = numericCustomerId(customerGid);
      if (!numericId) continue;

      // 表は最大 15 分前のもの。ポイントなどは今の値を出したいので、その人だけを読み直す。
      const byIdJson = await runQueryWithRetry(`id:${numericId}`, null, now() + waitMs);
      if (byIdJson.errors?.length) {
        console.error("Customer query errors:", `id:${numericId}`, byIdJson.errors);
        return { ok: false, error: "API_ERROR" };
      }
      const node = (byIdJson.data?.customers?.nodes ?? []).find((n) => n && n.id === customerGid);
      if (!node || !matches(node)) {
        // 表を作った後に LINE の連携が外れた・変わった。この項目では見つからない扱い。
        console.warn("[member-card] Index hit but customer no longer matches. sub (last4):", lineIdNorm.slice(-4));
        continue;
      }

      // タグを追加して次回からファストパスが効くようにする（fire-and-forget）
      admin.graphql(TAGS_ADD_MUTATION, { variables: { id: node.id, tags: [lineTag] } })
        .then(async (res) => {
          const j = await res.json() as { data?: { tagsAdd?: { userErrors?: Array<{ message?: string }> } } };
          const errs = j.data?.tagsAdd?.userErrors;
          if (errs?.length) console.warn("[member-card] tagsAdd userErrors:", errs);
          else console.info("[member-card] Tag added for future fast lookup (last4):", lineIdNorm.slice(-4));
        })
        .catch((e) => console.warn("[member-card] tagsAdd failed:", e));

      return buildMemberResult(node);
    }
    if (unsureMiss) {
      console.warn("[member-card] Not in index and refresh not available. Reply THROTTLED. sub (last4):", lineIdNorm.slice(-4));
      return { ok: false, error: "THROTTLED" };
    }
    console.warn("[member-card] No match found. sub (last4):", lineIdNorm.slice(-4));
    return { ok: false, error: "CUSTOMER_NOT_FOUND" };
  } catch (err) {
    if (err instanceof ThrottledExhaustedError) {
      return { ok: false, error: "THROTTLED" };
    }
    console.error("getMemberIdByLineId error:", err instanceof Error ? err.message : err);
    return { ok: false, error: "API_ERROR" };
  }
}

/**
 * 夜中の作り直し（T さんの決定 2026-12-29・4:00）。項目ごとに全件を見て表を作り直し、DB に残す。
 * 精算・売上の読み込みが動いていれば、今までどおりページの合間で待つ。
 */
export async function rebuildMemberCardLineIndex(
  admin: Pick<AdminApiContext, "graphql">,
  options: {
    shop: string;
    indexStore: LineIndexStore;
    freshAdmin?: () => Promise<Pick<AdminApiContext, "graphql">>;
    fields?: readonly LineIdField[];
  }
): Promise<Array<{ field: string; outcome: string }>> {
  const results: Array<{ field: string; outcome: string }> = [];
  await getMemberIdByLineId(admin, "", {
    ...options,
    rebuildOnly: (field, outcome) => {
      results.push({ field, outcome });
    },
  });
  return results;
}
