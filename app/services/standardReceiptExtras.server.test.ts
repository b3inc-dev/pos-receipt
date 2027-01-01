import assert from "node:assert/strict";
import { mock, test } from "node:test";

const settings = new Map<string, string>();
mock.module("../utils/appSettings.server", { namedExports: {
  getAppSetting: async (_shopId: string, key: string) => {
    const v = settings.get(key);
    return v === undefined ? null : JSON.parse(v);
  },
} });

const mod = await import("./standardReceiptExtras.server");

type Call = { query: string; variables: any };
function fakeAdmin(responses: ((c: Call) => unknown)[]) {
  const calls: Call[] = [];
  let i = 0;
  return {
    calls,
    admin: {
      graphql: async (query: string, opts?: { variables?: unknown }) => {
        const c = { query, variables: opts?.variables };
        calls.push(c);
        const fn = responses[i++] ?? (() => ({ data: {} }));
        const body = fn(c);
        return { json: async () => body };
      },
    },
  };
}

const order = (patch: Record<string, unknown> = {}) => ({
  id: "gid://shopify/Order/1",
  createdAt: "2027-01-06T01:00:00Z",
  sourceName: "pos",
  shippingAddress: { address1: "大阪市" },
  shippingLine: null,
  refunds: [],
  lineItems: { nodes: [{ customAttributes: [{ key: "スタッフ", value: "山田" }] }] },
  shipEstimate: null,
  staffList: null,
  ...patch,
});

test("オフの店は Shopify を読まない・書かない", async () => {
  settings.clear();
  const { admin, calls } = fakeAdmin([]);
  assert.deepEqual(await mod.syncReceiptExtrasForOrder(admin, "s1", "1", null), { status: "disabled" });
  assert.deepEqual(await mod.syncReceiptExtrasFromWebhook(admin, "s1", { source_name: "pos", id: 1 }), { status: "disabled" });
  assert.equal(calls.length, 0);
});

test("会計から: 注文を読み、2 つのメタフィールドを書く", async () => {
  settings.set("standard_receipt_extras_v1", JSON.stringify({ enabled: true }));
  const { admin, calls } = fakeAdmin([
    () => ({ data: { shop: { ianaTimezone: "Asia/Tokyo" }, order: order() } }),
    () => ({ data: { metafieldsSet: { userErrors: [] } } }),
  ]);
  const r = await mod.syncReceiptExtrasForOrder(admin, "s1", "1", null);
  assert.equal(r.status, "ok");
  assert.equal(calls.length, 2);
  const mf = calls[1].variables.metafields;
  assert.deepEqual(mf.map((m: any) => [m.namespace, m.key, m.value]), [
    ["pos", "receipt_ship_estimate", "発送予定日：2027年01月13日〜2027年01月18日頃"],
    ["pos", "receipt_staff_list", "スタッフ：山田"],
  ]);
  assert.equal(mf[0].ownerId, "gid://shopify/Order/1");
});

test("同じ値がもう入っていれば書かない（知らせのくり返しにならない）", async () => {
  settings.set("standard_receipt_extras_v1", JSON.stringify({ enabled: true }));
  const { admin, calls } = fakeAdmin([
    () => ({ data: { shop: { ianaTimezone: "Asia/Tokyo" }, order: order({
      shipEstimate: { value: "発送予定日：2027年01月13日〜2027年01月18日頃" },
      staffList: { value: "スタッフ：山田" },
    }) } }),
  ]);
  const r = await mod.syncReceiptExtrasForOrder(admin, "s1", "1", null);
  assert.equal(r.status === "ok" && r.changed, false);
  assert.equal(calls.length, 1);
});

test("POS 以外の注文には書かない", async () => {
  settings.set("standard_receipt_extras_v1", JSON.stringify({ enabled: true }));
  const { admin, calls } = fakeAdmin([() => ({ data: { shop: {}, order: order({ sourceName: "web" }) } })]);
  assert.deepEqual(await mod.syncReceiptExtrasForOrder(admin, "s1", "1", null), { status: "not_pos" });
  assert.equal(calls.length, 1);
  const w = fakeAdmin([]);
  assert.deepEqual(await mod.syncReceiptExtrasFromWebhook(w.admin, "s1", { source_name: "web", id: 1 }), { status: "not_pos" });
  assert.equal(w.calls.length, 0);
});

test("知らせから: 返金が付いたら発送予定日を消し、スタッフは残す", async () => {
  settings.set("standard_receipt_extras_v1", JSON.stringify({ enabled: true }));
  const { admin, calls } = fakeAdmin([
    () => ({ data: { order: { id: "gid://shopify/Order/1", shipEstimate: { value: "発送予定日：…" }, staffList: { value: "スタッフ：山田" } } } }),
    () => ({ data: { metafieldsDelete: { userErrors: [] } } }),
  ]);
  const r = await mod.syncReceiptExtrasFromWebhook(admin, "s1", {
    id: 1,
    admin_graphql_api_id: "gid://shopify/Order/1",
    source_name: "pos",
    created_at: "2027-01-06T10:00:00+09:00",
    shipping_address: { address1: "大阪市" },
    refunds: [{ id: 9 }],
    line_items: [{ properties: [{ name: "スタッフ", value: "山田" }] }],
  });
  assert.equal(r.status === "ok" && r.changed, true);
  assert.equal(calls.length, 2);
  assert.match(calls[1].query, /metafieldsDelete/);
  assert.deepEqual(calls[1].variables.metafields, [{ ownerId: "gid://shopify/Order/1", namespace: "pos", key: "receipt_ship_estimate" }]);
});

test("明細に名前が無ければ、POS のスタッフの登録名を使う", async () => {
  settings.set("standard_receipt_extras_v1", JSON.stringify({ enabled: true }));
  settings.set("staff_display_names_v1", JSON.stringify({ names: { "77": "鈴木" } }));
  const { admin, calls } = fakeAdmin([
    () => ({ data: { shop: { ianaTimezone: "Asia/Tokyo" }, order: order({ shippingAddress: null, lineItems: { nodes: [] } }) } }),
    () => ({ data: { metafieldsSet: { userErrors: [] } } }),
  ]);
  await mod.syncReceiptExtrasForOrder(admin, "s1", "1", "77");
  assert.deepEqual(calls[1].variables.metafields.map((m: any) => [m.key, m.value]), [["receipt_staff_list", "スタッフ：鈴木"]]);
});

test("書き込みのエラーは投げる（知らせの側でログに残す）", async () => {
  settings.set("standard_receipt_extras_v1", JSON.stringify({ enabled: true }));
  settings.delete("staff_display_names_v1");
  const { admin } = fakeAdmin([
    () => ({ data: { shop: {}, order: order() } }),
    () => ({ data: { metafieldsSet: { userErrors: [{ message: "Access denied" }] } } }),
  ]);
  await assert.rejects(() => mod.syncReceiptExtrasForOrder(admin, "s1", "1", null), /Access denied/);
});
