/**
 * 標準のレシートに出す「発送予定日」「スタッフ一覧」を注文のメタフィールドに書く（計算は standardReceiptExtras.ts）
 *
 * 書くきっかけは 2 つ:
 * 1. POS の裏の拡張（pos.app.ready.data）が会計の完了で POST /api/receipt-extras/sync を呼ぶ（すぐ書く）
 * 2. orders/updated の知らせ（POS の注文だけ・遅れることがある。返金が付いたら消す）
 *
 * - 設定がオフの店は何も読まない・書かない（既定オフ）
 * - 今の値を読み、同じなら書かない（メタフィールドの書き込みで orders/updated がまた来ても、くり返さない）
 * - 出さないときは消す（返金が付いた注文・配送先が無くなった注文）
 */
import { getAppSetting } from "../utils/appSettings.server";
import { parseStaffNameMap, STAFF_DISPLAY_NAMES_SETTING_KEY } from "../utils/receiptIssuer";
import {
  computeReceiptExtras,
  EXTRAS_METAFIELD_NAMESPACE,
  factsFromWebhookPayload,
  isPosOrderPayload,
  normalizeStandardReceiptExtras,
  SHIP_ESTIMATE_KEY,
  STAFF_LIST_KEY,
  STANDARD_RECEIPT_EXTRAS_SETTING_KEY,
  ymdInZone,
  type ReceiptExtrasOrderFacts,
  type ReceiptExtrasValues,
  type StandardReceiptExtrasSettings,
} from "./standardReceiptExtras";

type AdminClient = {
  graphql: (query: string, opts?: object) => Promise<{ json: () => Promise<unknown> }>;
};

export async function getStandardReceiptExtrasSettings(shopId: string): Promise<StandardReceiptExtrasSettings> {
  return normalizeStandardReceiptExtras(await getAppSetting<unknown>(shopId, STANDARD_RECEIPT_EXTRAS_SETTING_KEY));
}

async function staffNameMap(shopId: string): Promise<Record<string, string>> {
  return parseStaffNameMap(await getAppSetting<unknown>(shopId, STAFF_DISPLAY_NAMES_SETTING_KEY));
}

function orderGid(orderId: string | number): string {
  const s = String(orderId);
  return s.startsWith("gid://") ? s : `gid://shopify/Order/${s.replace(/\D/g, "")}`;
}

const ORDER_QUERY = `#graphql
  query ReceiptExtrasOrder($id: ID!) {
    shop { ianaTimezone }
    order(id: $id) {
      id
      createdAt
      sourceName
      shippingAddress { address1 }
      shippingLine { title }
      refunds(first: 1) { id }
      lineItems(first: 100) { nodes { customAttributes { key value } } }
      shipEstimate: metafield(namespace: "${EXTRAS_METAFIELD_NAMESPACE}", key: "${SHIP_ESTIMATE_KEY}") { value }
      staffList: metafield(namespace: "${EXTRAS_METAFIELD_NAMESPACE}", key: "${STAFF_LIST_KEY}") { value }
    }
  }
`;

const CURRENT_QUERY = `#graphql
  query ReceiptExtrasCurrent($id: ID!) {
    order(id: $id) {
      id
      shipEstimate: metafield(namespace: "${EXTRAS_METAFIELD_NAMESPACE}", key: "${SHIP_ESTIMATE_KEY}") { value }
      staffList: metafield(namespace: "${EXTRAS_METAFIELD_NAMESPACE}", key: "${STAFF_LIST_KEY}") { value }
    }
  }
`;

const METAFIELDS_SET = `#graphql
  mutation ReceiptExtrasSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) { userErrors { field message } }
  }
`;

const METAFIELDS_DELETE = `#graphql
  mutation ReceiptExtrasDelete($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) { userErrors { field message } }
  }
`;

type GqlResult<T> = { data?: T; errors?: { message: string }[] };

async function gql<T>(admin: AdminClient, query: string, variables: object): Promise<T> {
  const res = await admin.graphql(query, { variables });
  const json = (await res.json()) as GqlResult<T>;
  if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join(", "));
  if (!json.data) throw new Error("no data");
  return json.data;
}

type CurrentValues = { shipEstimate: string; staffList: string };

/** 今の値と比べて、変わった物だけ書く・消す。何かしたら true */
export async function writeReceiptExtras(
  admin: AdminClient,
  ownerId: string,
  current: CurrentValues,
  next: ReceiptExtrasValues,
): Promise<{ changed: boolean }> {
  const set: object[] = [];
  const del: object[] = [];
  const pairs: [string, string, string][] = [
    [SHIP_ESTIMATE_KEY, current.shipEstimate, next.shipEstimate],
    [STAFF_LIST_KEY, current.staffList, next.staffList],
  ];
  for (const [key, before, after] of pairs) {
    if (before === after) continue;
    if (after) {
      set.push({ ownerId, namespace: EXTRAS_METAFIELD_NAMESPACE, key, type: "single_line_text_field", value: after });
    } else {
      del.push({ ownerId, namespace: EXTRAS_METAFIELD_NAMESPACE, key });
    }
  }
  if (set.length) {
    const d = await gql<{ metafieldsSet?: { userErrors: { message: string }[] } }>(admin, METAFIELDS_SET, { metafields: set });
    const ue = d.metafieldsSet?.userErrors ?? [];
    if (ue.length) throw new Error(ue.map((e) => e.message).join("; "));
  }
  if (del.length) {
    const d = await gql<{ metafieldsDelete?: { userErrors: { message: string }[] } }>(admin, METAFIELDS_DELETE, { metafields: del });
    const ue = d.metafieldsDelete?.userErrors ?? [];
    if (ue.length) throw new Error(ue.map((e) => e.message).join("; "));
  }
  return { changed: set.length + del.length > 0 };
}

type OrderNode = {
  id: string;
  createdAt: string;
  sourceName: string | null;
  shippingAddress: { address1: string | null } | null;
  shippingLine: { title: string | null } | null;
  refunds: { id: string }[];
  lineItems: { nodes: { customAttributes: { key: string; value: string | null }[] }[] };
  shipEstimate: { value: string } | null;
  staffList: { value: string } | null;
};

export function factsFromOrderNode(
  order: OrderNode,
  timeZone: string | null,
  posStaffName: string | null,
): ReceiptExtrasOrderFacts {
  return {
    createdYmd: ymdInZone(order.createdAt, timeZone),
    hasShipping: Boolean(order.shippingAddress) || Boolean(order.shippingLine),
    hasRefund: (order.refunds ?? []).length > 0,
    lineProperties: (order.lineItems?.nodes ?? []).map((n) =>
      (n.customAttributes ?? []).map((a) => ({ key: a.key, value: a.value ?? "" })),
    ),
    posStaffName,
  };
}

export type SyncResult =
  | { status: "disabled" }
  | { status: "not_found" }
  | { status: "not_pos" }
  | { status: "ok"; changed: boolean; values: ReceiptExtrasValues };

/**
 * POS の会計の完了から呼ぶ: 注文を読んで計算し、書く。
 * staffId は POS にピン留めされているスタッフ（明細にスタッフが無いときの控え）。
 */
export async function syncReceiptExtrasForOrder(
  admin: AdminClient,
  shopId: string,
  orderId: string | number,
  staffId: string | null,
): Promise<SyncResult> {
  const settings = await getStandardReceiptExtrasSettings(shopId);
  if (!settings.enabled) return { status: "disabled" };
  const id = orderGid(orderId);
  const data = await gql<{ shop?: { ianaTimezone?: string | null }; order?: OrderNode | null }>(admin, ORDER_QUERY, { id });
  const order = data.order;
  if (!order) return { status: "not_found" };
  if (String(order.sourceName ?? "").toLowerCase() !== "pos") return { status: "not_pos" };
  const names = staffId && settings.fallbackToPosStaff ? await staffNameMap(shopId) : {};
  const facts = factsFromOrderNode(order, data.shop?.ianaTimezone ?? null, staffId ? names[staffId] ?? null : null);
  const values = computeReceiptExtras(settings, facts);
  const { changed } = await writeReceiptExtras(
    admin,
    order.id,
    { shipEstimate: order.shipEstimate?.value ?? "", staffList: order.staffList?.value ?? "" },
    values,
  );
  return { status: "ok", changed, values };
}

/**
 * orders/updated の知らせから: POS の注文だけ。計算は知らせの中身で行い、今の値を 1 回読んで違うときだけ書く。
 * 会計のときにすでに書けていれば、読むだけで終わる。
 */
export async function syncReceiptExtrasFromWebhook(
  admin: AdminClient,
  shopId: string,
  payload: unknown,
): Promise<SyncResult> {
  if (!isPosOrderPayload(payload)) return { status: "not_pos" };
  const settings = await getStandardReceiptExtrasSettings(shopId);
  if (!settings.enabled) return { status: "disabled" };
  const p = (payload ?? {}) as { admin_graphql_api_id?: string; id?: number | string };
  const raw = p.admin_graphql_api_id ?? p.id;
  if (!raw) return { status: "not_found" };
  const names = settings.fallbackToPosStaff ? await staffNameMap(shopId) : {};
  const values = computeReceiptExtras(settings, factsFromWebhookPayload(payload, names));
  const data = await gql<{ order?: { id: string; shipEstimate: { value: string } | null; staffList: { value: string } | null } | null }>(
    admin,
    CURRENT_QUERY,
    { id: orderGid(raw) },
  );
  if (!data.order) return { status: "not_found" };
  const { changed } = await writeReceiptExtras(
    admin,
    data.order.id,
    { shipEstimate: data.order.shipEstimate?.value ?? "", staffList: data.order.staffList?.value ?? "" },
    values,
  );
  return { status: "ok", changed, values };
}
