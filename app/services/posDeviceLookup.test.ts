/**
 * POS のキャンセル返金の端末の読み足し（#190 見直し P2）:
 * - 同じ注文は覚えておいて読み直さない（1 回の精算の中の fetchAllOrders 4 回以上・売上サマリーの「日数 × 店」）
 * - 5 件ずつまとめて読む。まとめて読めなかったら 1 件ずつ読み直す
 * - 読めなかった注文は前の数え方のまま（精算は止めない）
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

mock.module("../db.server", { defaultExport: {} });
mock.module("../shopify.server", { namedExports: { authenticate: {}, unauthenticated: {} } });

const { fetchSettlementOrdersByIds, resetPosDeviceLookupCacheForTest, POS_DEVICE_LOOKUP_CHUNK, posDeviceLookupFailedIds } = await import(
  "./settlementEngine.server"
);
const { mergeCrossLocationRefundOrders } = await import("./settlementAggregatePure.server");

const store = "gid://shopify/Location/84233748726";

function order(n: number) {
  return {
    id: `gid://shopify/Order/${n}`,
    name: `#${n}`,
    tags: [],
    retailLocation: { id: store },
    transactions: [
      { id: `gid://shopify/OrderTransaction/${n}1`, kind: "SALE", status: "SUCCESS", gateway: "cash", amountSet: { shopMoney: { amount: "100" } }, location: { id: store } },
    ],
    refunds: [
      {
        id: `gid://shopify/Refund/${n}`,
        createdAt: "2026-12-26T04:05:53Z",
        refundLineItems: { nodes: [] },
        transactions: {
          nodes: [
            {
              id: `gid://shopify/OrderTransaction/${n}2`,
              kind: "REFUND",
              status: "SUCCESS",
              gateway: "cash",
              amountSet: { shopMoney: { amount: "100" } },
              location: null,
              parentTransaction: { id: `gid://shopify/OrderTransaction/${n}1`, location: { id: store } },
            },
          ],
        },
      },
    ],
  };
}

function fakeAdmin(count: number, opts: { failBatch?: boolean; failIds?: string[] } = {}) {
  const deviceCalls: string[][] = [];
  const admin = {
    graphql: async (query: string, o?: { variables?: { ids?: string[] } }) => {
      let body: unknown;
      if (query.includes("OrderRefundDevices")) {
        const ids = o?.variables?.ids ?? [];
        deviceCalls.push(ids);
        if ((opts.failBatch && ids.length > 1) || ids.some((id) => opts.failIds?.includes(id))) {
          body = { errors: [{ message: "Query cost is 1200, which exceeds the single query max cost limit (1000)." }] };
        } else {
          body = {
            data: {
              nodes: ids.map((id) => ({
                id,
                transactions: [{ id: `gid://shopify/OrderTransaction/${id.replace(/\D/g, "")}2`, device: { id: "gid://shopify/PointOfSaleDevice/1" } }],
              })),
            },
          };
        }
      } else {
        body = {
          data: {
            orders: {
              nodes: Array.from({ length: count }, (_, i) => order(i + 1)),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        };
      }
      return { json: async () => body };
    },
  };
  return { admin, deviceCalls };
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => `gid://shopify/Order/${i + 1}`);
const refundLocation = (o: { refunds: Array<{ transactions: Array<{ location?: { id?: string } | null }> }> }) =>
  o.refunds[0].transactions[0].location?.id ?? null;

describe("端末の読み足しを覚えて、まとめて読む（#190 見直し P2）", () => {
  beforeEach(() => resetPosDeviceLookupCacheForTest());

  it("5 件ずつまとめて読み、2 回目は読み直さない", async () => {
    assert.equal(POS_DEVICE_LOOKUP_CHUNK, 5);
    const { admin, deviceCalls } = fakeAdmin(7);
    const first = await fetchSettlementOrdersByIds(admin as never, ids(7));
    assert.deepEqual(deviceCalls.map((c) => c.length), [5, 2]);
    assert.ok(first.every((o) => refundLocation(o as never) === store), "販売店で数える");
    await fetchSettlementOrdersByIds(admin as never, ids(7));
    assert.equal(deviceCalls.length, 2, "同じ注文・同じ返金は読み直さない");
  });

  it("まとめて読めなかったら 1 件ずつ読み直す", async () => {
    const { admin, deviceCalls } = fakeAdmin(3, { failBatch: true });
    const got = await fetchSettlementOrdersByIds(admin as never, ids(3));
    assert.deepEqual(deviceCalls.map((c) => c.length), [3, 1, 1, 1]);
    assert.ok(got.every((o) => refundLocation(o as never) === store));
  });

  it("読めなかった注文は前の数え方のまま（ロケーション無し）で、精算は止めない。次は読み直す", async () => {
    const { admin, deviceCalls } = fakeAdmin(2, { failIds: ["gid://shopify/Order/2"] });
    const got = await fetchSettlementOrdersByIds(admin as never, ids(2));
    assert.equal(refundLocation(got[0] as never), store);
    assert.equal(refundLocation(got[1] as never), null);
    const before = deviceCalls.length;
    await fetchSettlementOrdersByIds(admin as never, ids(2));
    assert.deepEqual(deviceCalls.slice(before), [["gid://shopify/Order/2"]], "読めた注文は覚え、読めなかった注文だけ読み直す");
  });

  it("前の取得で読めず、あとの取得で読めた注文は失敗に数えない（#190 見直し P3）", async () => {
    const stats = { failedOrderIds: new Set<string>() };
    const broken = fakeAdmin(2, { failIds: ["gid://shopify/Order/2"] });
    await fetchSettlementOrdersByIds(broken.admin as never, ids(2), stats);
    assert.deepEqual([...stats.failedOrderIds], ["gid://shopify/Order/2"]);
    const ok = fakeAdmin(2);
    await fetchSettlementOrdersByIds(ok.admin as never, ids(2), stats);
    assert.equal(stats.failedOrderIds.size, 0);
  });
  it("精算で使う写しが読めなかったほうなら、あとの取得で読めても失敗に数える（#203 見直し P2）", async () => {
    // 例: 前日売上・今日 POS で返金の注文。店の取得（qUpdated）では端末を読めず、返金の取得（qRefundUpdated）では読めた
    const broken = fakeAdmin(1, { failIds: ["gid://shopify/Order/1"] });
    const [failedCopy] = await fetchSettlementOrdersByIds(broken.admin as never, ids(1));
    const ok = fakeAdmin(1);
    const [goodCopy] = await fetchSettlementOrdersByIds(ok.admin as never, ids(1));
    assert.equal(refundLocation(failedCopy as never), null);
    assert.equal(refundLocation(goodCopy as never), store);
    // 入っている注文は置きかえない → 精算は読めなかった写しを使う
    const used = mergeCrossLocationRefundOrders([failedCopy] as never[], [goodCopy] as never[], () => true, store, "84233748726", "refund_transaction_pos_location");
    assert.deepEqual([...posDeviceLookupFailedIds(used)], ["gid://shopify/Order/1"]);
    // 読めた写しが使われるなら数えない
    assert.equal(posDeviceLookupFailedIds([goodCopy]).size, 0);
    // 写しを作り直しても（{ ...order }）印は残り、JSON には出ない
    assert.deepEqual([...posDeviceLookupFailedIds([{ ...failedCopy }])], ["gid://shopify/Order/1"]);
    assert.ok(!JSON.stringify(failedCopy).includes("posDeviceLookupFailed"));
  });
});
