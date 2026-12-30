/**
 * POS の「注文のキャンセル」の返金（device はあるが location が無い）を販売した店で数える
 * （2026-12-26 #303134446: 岡崎店の返金がオンラインストアで数えられていた）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fillPosDeviceRefundLocations,
  mergePosDeviceTxExtras,
  orderHasRefundWithoutLocation,
  resolveRefundAggregationLocationGid,
  type RefundAggregationContext,
} from "./refundAggregationPure.server";
import { aggregateGasStyleForOrders } from "./settlementAggregatePure.server";

const store = "gid://shopify/Location/84233748726";
const online = "gid://shopify/Location/67711566070";
const m = (a: number) => ({ shopMoney: { amount: String(a), currencyCode: "JPY" } });
const saleTx = {
  id: "gid://shopify/OrderTransaction/1",
  kind: "SALE",
  status: "SUCCESS",
  gateway: "WAONポイント",
  createdAt: "2026-12-26T04:05:35Z",
  amountSet: m(9801),
  location: { id: store },
};

function cancelledOrder(opts: { device: boolean; metafield?: string | null }) {
  const refundTx = {
    id: "gid://shopify/OrderTransaction/2",
    kind: "REFUND",
    status: "SUCCESS",
    gateway: "WAONポイント",
    createdAt: "2026-12-26T04:05:53Z",
    amountSet: m(9801),
    location: null as { id: string } | null,
    device: opts.device ? { id: "gid://shopify/PointOfSaleDevice/5622759670" } : null,
    parentTransaction: { id: saleTx.id, location: { id: store } },
  };
  return {
    id: "gid://shopify/Order/7572932460790",
    processedAt: "2026-12-26T04:05:35Z",
    cancelledAt: "2026-12-26T04:05:54Z",
    totalPriceSet: m(9801),
    retailLocation: { id: store },
    refundAggregationLocationGid: opts.metafield ?? null,
    lineItems: { nodes: [] },
    transactions: [saleTx, refundTx],
    refunds: [
      {
        id: "gid://shopify/Refund/1",
        createdAt: "2026-12-26T04:05:53Z",
        refundLineItems: [],
        transactions: [{ ...refundTx }],
      },
    ],
  };
}

const ctx: RefundAggregationContext = {
  mode: "refund_transaction_pos_location",
  nonPosRefundFallbackMode: "order_retail_location",
  nonPosRefundTargetLocationGid: online,
};
const start = new Date("2026-12-25T15:00:00Z").getTime();
const end = new Date("2026-12-26T14:59:59Z").getTime();
const inDay = (iso?: string) => !!iso && new Date(iso).getTime() >= start && new Date(iso).getTime() <= end;

function aggregateAt(order: unknown, locRaw: string) {
  return aggregateGasStyleForOrders([order as never], inDay, {
    attributionCtx: ctx,
    settlementLocationId: `gid://shopify/Location/${locRaw}`,
    locIdRaw: locRaw,
  });
}

describe("fillPosDeviceRefundLocations", () => {
  it("POS 端末の返金でロケーションが無いものは、元の決済の店を入れる", () => {
    const filled = fillPosDeviceRefundLocations(cancelledOrder({ device: true }));
    assert.equal(filled.refunds[0].transactions[0].location?.id, store);
    assert.equal(filled.transactions[1].location?.id, store);
    assert.equal(resolveRefundAggregationLocationGid(filled, ctx), store);
  });

  it("元の決済の店が読めなければ、注文の販売店を入れる", () => {
    const o = cancelledOrder({ device: true });
    o.transactions[1] = { ...o.transactions[1], parentTransaction: null } as never;
    o.refunds[0].transactions[0] = { ...o.refunds[0].transactions[0], parentTransaction: null } as never;
    o.transactions = [o.transactions[1]];
    const filled = fillPosDeviceRefundLocations(o);
    assert.equal(filled.refunds[0].transactions[0].location?.id, store);
  });

  it("POS 端末の付かない返金（管理画面など）はそのまま", () => {
    const o = cancelledOrder({ device: false });
    const filled = fillPosDeviceRefundLocations(o);
    assert.equal(filled.refunds[0].transactions[0].location, null);
    assert.equal(resolveRefundAggregationLocationGid(filled, ctx), online);
  });

  it("店の付いた返金・売上の決済は変えない", () => {
    const o = cancelledOrder({ device: true });
    o.refunds[0].transactions[0] = {
      ...o.refunds[0].transactions[0],
      location: { id: "gid://shopify/Location/999" },
    } as never;
    o.transactions[1] = { ...o.transactions[1], location: { id: "gid://shopify/Location/999" } } as never;
    const filled = fillPosDeviceRefundLocations(o);
    assert.equal(filled.refunds[0].transactions[0].location?.id, "gid://shopify/Location/999");
    assert.equal(filled.transactions[0].location?.id, store);
  });
});

describe("POS のキャンセル返金の精算（返金基準・POS 以外の返金の計上先 = オンラインストア）", () => {
  it("直す前: 販売店は売上だけ、オンラインストアが返金を持つ（metafield もオンラインストア）", () => {
    const o = cancelledOrder({ device: true, metafield: online });
    assert.equal(aggregateAt(o, "84233748726").refundsGross, 0);
  });

  it("直した後: 販売店で売上と返金の両方を数える（metafield が古いオンラインストアのままでも）", () => {
    const o = fillPosDeviceRefundLocations(cancelledOrder({ device: true, metafield: online }));
    const atStore = aggregateAt(o, "84233748726");
    assert.equal(atStore.refundsGross, 9801);
    const bucket = Object.values(atStore.pay)[0];
    assert.equal(bucket.sale - bucket.refund, 0);
    assert.equal(aggregateAt(o, "67711566070").refundsGross, 0);
  });
});

/**
 * 精算の読み込み（settlementOrders）の形: 返金 TX に device・parentTransaction が無く、
 * 注文の取引にだけ parentTransaction { id } がある。端末は別の問い合わせで読み足す（#187 の作り直し）。
 */
function settlementShaped(opts: { metafield?: string | null } = {}) {
  const o = cancelledOrder({ device: false, metafield: opts.metafield });
  const strip = <T extends Record<string, unknown>>(tx: T) => {
    const { device: _d, parentTransaction: _p, ...rest } = tx as Record<string, unknown>;
    return rest as T;
  };
  return {
    ...o,
    transactions: [o.transactions[0], { ...strip(o.transactions[1]), parentTransaction: { id: saleTx.id } }],
    refunds: o.refunds.map((r) => ({ ...r, transactions: r.transactions.map(strip) })),
  };
}

describe("精算の読み込みの形での読み足し（settlementOrders に項目を足さない）", () => {
  it("ロケーションの無い返金がある注文だけを読み足しの対象にする", () => {
    assert.equal(orderHasRefundWithoutLocation(settlementShaped()), true);
    const withLoc = settlementShaped();
    withLoc.transactions[1] = { ...withLoc.transactions[1], location: { id: store } } as never;
    withLoc.refunds[0].transactions[0] = { ...withLoc.refunds[0].transactions[0], location: { id: store } } as never;
    assert.equal(orderHasRefundWithoutLocation(withLoc), false);
    assert.equal(orderHasRefundWithoutLocation({ transactions: [saleTx], refunds: [] }), false);
  });

  it("読み足した端末を id で入れると、元の決済の店（販売店）で数える", () => {
    const merged = mergePosDeviceTxExtras(settlementShaped({ metafield: online }), [
      { id: saleTx.id, device: null },
      { id: "gid://shopify/OrderTransaction/2", device: { id: "gid://shopify/PointOfSaleDevice/5622759670" } },
    ]);
    const filled = fillPosDeviceRefundLocations(merged);
    assert.equal(filled.refunds[0].transactions[0].location?.id, store);
    assert.equal(aggregateAt(filled, "84233748726").refundsGross, 9801);
    assert.equal(aggregateAt(filled, "67711566070").refundsGross, 0);
  });

  it("端末が読めなかった（管理画面の返金・読み足し失敗）ときは今までどおりオンラインストア", () => {
    const filled = fillPosDeviceRefundLocations(mergePosDeviceTxExtras(settlementShaped({ metafield: online }), []));
    assert.equal(filled.refunds[0].transactions[0].location, null);
    assert.equal(aggregateAt(filled, "84233748726").refundsGross, 0);
  });
});
