/**
 * POS の「注文のキャンセル」の返金（device はあるが location が無い）を販売した店で数える
 * （2026-12-26 #303134446: 岡崎店の返金がオンラインストアで数えられていた）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fillPosDeviceRefundLocations,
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
