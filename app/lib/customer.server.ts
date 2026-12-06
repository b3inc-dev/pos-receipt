/**
 * Shopify 顧客から LINE ユーザー ID の顧客メタフィールドで照合し、membership.id（会員番号）を取得する。
 * 読む項目と順番は memberCardLineFields.ts（既定: line_crm.line_user_id → socialplus.line。
 * 環境変数 MEMBER_CARD_LINE_ID_METAFIELDS で並べ替えられる）。照合・取得はサーバーのみで行う。
 */

import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { memberMetafieldValues, type MemberMetafieldNode } from "../utils/memberMetafields";
import { lineFieldFilterState, markFieldNotFilterable } from "./memberCardFieldFilter.server";
import {
  adminGraphqlWithRetry,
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

/** 顧客 1 人ぶんの読む項目（会員番号・LINE の ID・ポイントの項目）。一覧と 1 人読みで同じ物を使う。 */
function customerNodeFields(fields: readonly LineIdField[]): string {
  const line = lineFieldSelections(fields);
  return `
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
      `;
}

/** 読む LINE ユーザー ID の項目を別名（lineField0…）で入れた問い合わせ。 */
export function customersQuery(fields: readonly LineIdField[]): string {
  const line = lineFieldSelections(fields);
  return `#graphql
  query findCustomerByLineId($query: String!, $first: Int!, $after: String, ${line.variableDefs}) {
    customers(first: $first, query: $query, after: $after) {
      nodes {${customerNodeFields(fields)}
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;
}

/** 顧客を ID で 1 人読む（裏の探し直しで見つけた人を、タグの検索の反映を待たずに出すため） */
export function customerByIdQuery(fields: readonly LineIdField[]): string {
  const line = lineFieldSelections(fields);
  return `#graphql
  query findCustomerById($id: ID!, ${line.variableDefs}) {
    customer(id: $id) {${customerNodeFields(fields)}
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
  /** 見つけた顧客の ID（裏の探し直しで見つけた人を覚えておくため） */
  customerId?: string;
}

export interface GetMemberIdError {
  ok: false;
  /** NEEDS_LOOKUP = タグで見つからなかった（tagOnly のときだけ。全件の探し直しは裏の仕事でする） */
  error: "CUSTOMER_NOT_FOUND" | "MEMBER_ID_NOT_SET" | "API_ERROR" | "THROTTLED" | "NEEDS_LOOKUP";
}

export type GetMemberIdResponse = GetMemberIdResult | GetMemberIdError;

const FIRST_PAGE = 250;

export type ThrottleStatus = { currentlyAvailable?: number; maximumAvailable?: number; restoreRate?: number };

export type CustomersJson = {
  extensions?: { cost?: { throttleStatus?: ThrottleStatus } };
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
};

type CustomerNode = {
  id: string;
  metafield?: { value?: string } | null;
} & MemberMetafieldNode;

/** ノードからメンバー情報を組み立てる共通処理 */
function buildMemberResult(node: CustomerNode): GetMemberIdResult | GetMemberIdError {
  const customerId = node?.id;
  const memberIdRaw = node?.metafield?.value;
  const memberId = typeof memberIdRaw === "string" ? memberIdRaw.trim() : undefined;
  if (!memberId) return { ok: false, error: "MEMBER_ID_NOT_SET" };

  const { rankName, pointsApproved, rankDecisionPurchasePrice, expiryDate, expiringPoints } = memberMetafieldValues(node);
  return { ok: true, memberId, rankName, pointsApproved, rankDecisionPurchasePrice, expiryDate, expiringPoints, customerId };
}

/**
 * LINE user ID（sub）に一致する LINE ユーザー ID の顧客メタフィールドを持つ顧客を検索し、
 * その顧客の membership.id（会員番号）を返す。
 *
 * 顧客の LINE ユーザー ID は、読む項目（既定: line_crm.line_user_id → socialplus.line）を並べた順で
 * 最初に値が入っている項目の値（memberCardLineFields.ts の customerLineId）。
 *
 * ファストパス: tag:"line:<lineUserId>" で1回検索（タグ登録済みの場合）。
 * スローパス:  項目ごとに metafields.<namespace>.<key>:* で全件スキャン（並べた順。ページ制限なし）。
 *              会員証の画面（tagOnly）ではしない。裏の仕事（memberCardLookupQueue.server.ts）が、
 *              読み取りの枠の残りを見ながら小さいページで読む（2026-12-05 の 8 分の全件スキャンで売上サマリーまで止まった件）。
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
    /** true: タグで見つからなければ全件を探さずに NEEDS_LOOKUP を返す（会員証の画面。全件は裏の仕事で探す） */
    tagOnly?: boolean;
    /** 全件スキャンの 1 ページの人数（既定 250。裏の仕事は小さくして読み取りの枠を少しずつ使う） */
    pageSize?: number;
    /** 全件スキャンで 1 ページ読むごとに呼ぶ（裏の仕事が読み取りの枠の残りを見て待つ） */
    onPage?: (json: CustomersJson) => Promise<void>;
  } = {}
): Promise<GetMemberIdResponse> {
  if (!lineUserId?.trim()) {
    return { ok: false, error: "CUSTOMER_NOT_FOUND" };
  }

  const fields = options.fields && options.fields.length > 0 ? options.fields : readLineIdFields();
  const wait = options.sleep ?? sleep;
  const query = customersQuery(fields);
  const lineVariables = lineFieldSelections(fields).variables;
  const pageSize = options.pageSize && options.pageSize > 0 ? Math.min(options.pageSize, FIRST_PAGE) : FIRST_PAGE;
  const lineIdNorm = lineUserId.trim().toLowerCase();
  console.info("[member-card] Searching for LINE sub (last4):", lineIdNorm.slice(-4));

  const matches = (node: CustomerNode & Record<string, unknown>) => {
    const storedLineId = customerLineId(node, fields);
    return Boolean(storedLineId && storedLineId.toLowerCase() === lineIdNorm);
  };

  const runQuery = async (search: string, after: string | null): Promise<CustomersJson> => {
    const res = await admin.graphql(query, {
      variables: { query: search, first: pageSize, after, ...lineVariables },
    });
    return (await res.json()) as CustomersJson;
  };

  /** 検索。Throttled は待ってやり直し（2s → 4s → 8s → 16s）、使い切ったら ThrottledExhaustedError を投げる。 */
  const runQueryWithRetry = (search: string, after: string | null): Promise<CustomersJson> =>
    adminGraphqlWithRetry<CustomersJson>(
      admin as unknown as AdminGraphqlClient,
      query,
      { variables: { query: search, first: pageSize, after, ...lineVariables } },
      "member-card customers",
      { sleep: wait }
    );

  try {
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

    // ── スローパス: 項目ごとに全件スキャン（件数制限なし）──
    // socialplus.line（前からの項目）は main と同じく、定義を確かめずに全件を見る。
    // ほかの項目は、定義で絞り込みが効く（adminFilterable が FILTERABLE）と確かめられたときだけ見る。
    // 効かない項目で全件を見ない（2026-07 までは条件が無視されて全顧客が返り、2026-10 からはエラーになるため）。
    // 値の空の人が返ってきたら絞り込みが効いていないと見て、その項目は打ち切る。
    // 定義が無い・絞り込みがオフの項目は「確かめた。見ない」として次の項目へ進む（今の本番＝line_crm の定義なし は main と同じ）。
    // その項目を見られなかったとき（定義を読めない・検索のエラー。本物の client は GraphQL の errors・5xx・通信の切断を
    // 「投げる」ので、投げられたときも同じ）は、後の項目へ進まずに API_ERROR を返す（固く倒す。レビュー #36 の P2-1）。
    // 後の項目で見つけた人を返すと、先の項目にいる本人とは別の人を返し、タグまで付けてファストパスで返し続けるため。
    // Throttled を使い切ったときは THROTTLED を返す（定義の読み込みも検索も同じ）。
    if (options.tagOnly) {
      console.info("[member-card] Tag miss (last4):", lineIdNorm.slice(-4));
      return { ok: false, error: "NEEDS_LOOKUP" };
    }
    console.info("[member-card] Tag miss. Falling back to full scan (last4):", lineIdNorm.slice(-4));

    /** 1 項目を全件スキャンする。見つけた人・"none"（いない）・"failed"（見られなかった）を返す。 */
    const scanField = async (
      field: LineIdField,
      fieldIndex: number
    ): Promise<CustomerNode | "none" | "failed"> => {
      const legacy = isLegacyLineIdField(field);
      if (!legacy) {
        const state = await lineFieldFilterState(admin, options.shop, field, Date.now(), { sleep: wait });
        if (state !== "usable") {
          console.warn("[member-card] Skip full scan: filter not usable for", fieldLabel(field), state);
          return state === "unknown" ? "failed" : "none";
        }
      }
      const search = fullScanQuery(field);
      let cursor: string | null = null;
      let pageCount = 0;

      while (true) {
        const json = await runQueryWithRetry(search, cursor);
        if (options.onPage) await options.onPage(json);

        if (json.errors?.length) {
          // 本文で errors を返す client のとき（@shopify/shopify-api は投げるので下の catch に来る）。
          console.error("Customer query errors:", search, json.errors);
          return "failed";
        }

        const nodes = json.data?.customers?.nodes ?? [];
        const pageInfo = json.data?.customers?.pageInfo;

        if (pageCount === 0) {
          if (nodes.length === 0) {
            console.warn("[member-card]", search, "returned 0 customers.");
            return "none";
          }
          console.info("[member-card] Full scan first page:", search, nodes.length, "customers");
        }

        for (const node of nodes) {
          if (!node) continue;
          if (!legacy && !fieldLineId(node, fieldIndex)) {
            // 絞り込みが効いていれば値のある人だけが返る。値の空の人がいれば全顧客を見ている。
            console.warn("[member-card] Filter ignored (customer without value returned). Stop full scan:", search);
            markFieldNotFilterable(options.shop, field);
            return "none";
          }
          if (matches(node)) return node;
        }

        if (!pageInfo?.hasNextPage || !pageInfo?.endCursor) return "none";

        cursor = pageInfo.endCursor;
        pageCount++;
      }
    };

    for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
      const field = fields[fieldIndex];
      let found: CustomerNode | "none" | "failed";
      try {
        found = await scanField(field, fieldIndex);
      } catch (err) {
        if (err instanceof ThrottledExhaustedError) throw err;
        console.error("[member-card] Full scan failed for", fieldLabel(field), err instanceof Error ? err.message : err);
        found = "failed";
      }
      if (found === "failed") {
        // 見られなかった項目にいる人かもしれないので、後の項目で探さず「見つからない」とも言わない。
        console.warn("[member-card] Could not scan", fieldLabel(field), "- stop (no later field). sub (last4):", lineIdNorm.slice(-4));
        return { ok: false, error: "API_ERROR" };
      }
      if (found === "none") continue;

      const node = found;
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
    console.warn("[member-card] No match found. sub (last4):", lineIdNorm.slice(-4));
    return { ok: false, error: "CUSTOMER_NOT_FOUND" };
  } catch (err) {
    if (err instanceof ThrottledExhaustedError) {
      return { ok: false, error: "THROTTLED" };
    }
    console.error("getMemberIdByLineId error:", err);
    return { ok: false, error: "API_ERROR" };
  }
}

/**
 * 覚えておいた顧客 ID で 1 人読み、LINE の ID が同じなら会員情報を返す。
 * 違う・いない・読めないときは null（呼ぶ側はタグの検索へ進む）。
 */
export async function getMemberByCustomerId(
  admin: Pick<AdminApiContext, "graphql">,
  customerId: string,
  lineUserId: string,
  options: { fields?: readonly LineIdField[] } = {}
): Promise<GetMemberIdResult | GetMemberIdError | null> {
  const fields = options.fields && options.fields.length > 0 ? options.fields : readLineIdFields();
  try {
    const res = await admin.graphql(customerByIdQuery(fields), {
      variables: { id: customerId, ...lineFieldSelections(fields).variables },
    });
    const json = (await res.json()) as { data?: { customer?: (CustomerNode & Record<string, unknown>) | null } };
    const node = json.data?.customer;
    if (!node) return null;
    const stored = customerLineId(node, fields);
    if (!stored || stored.toLowerCase() !== lineUserId.trim().toLowerCase()) return null;
    return buildMemberResult(node);
  } catch {
    return null;
  }
}
