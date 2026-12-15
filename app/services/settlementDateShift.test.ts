/**
 * 打ち直しを元の日に数える（SettlementDateShift）の集計テスト。合成データだけ。DB / Shopify には触れない。
 *
 * 場面: 前の日に分割払いを間違えて打った注文（クレジット 3,000 ＋ 現金 2,000）を、次の日に全額返金して
 * 新しい注文で打ち直した（クレジット 4,000 ＋ 別の支払方法 1,000）。2 つの注文の「次の日の取引」を前の日に数える。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aggregateGasStyleForOrders,
  totalFromPayBuckets,
  type GasAggregateAttributionOpts,
  type GasStyleOrder,
} from "./settlementAggregatePure.server";
import {
  buildSettlementDateShiftPlan,
  daysBetweenYmd,
  effectiveConfirmedAt,
  isFutureYmd,
  isYmd,
  orderHasActivityOnDay,
  pendingReconfirmDates,
  orderHasOtherLocationActivityOnDay,
  buildDateShiftMetafieldDoc,
  refundsLostAtRetailLocation,
  type SettlementDateShiftRow,
} from "./settlementDateShiftPure.server";
import { locationGidMatches } from "./refundAggregationPure.server";

const STORE_A = "gid://shopify/Location/100";
const STORE_B = "gid://shopify/Location/200";

function jstDay(ymd: string): (iso?: string) => boolean {
  const start = new Date(`${ymd}T00:00:00+09:00`).getTime();
  const end = start + 24 * 60 * 60 * 1000;
  return (iso?: string) => {
    if (!iso) return false;
    const t = new Date(iso).getTime();
    return t >= start && t < end;
  };
}

const DAY_PREV = "2026-12-12";
const DAY = "2026-12-13";
const AT_PREV = "2026-12-12T03:00:00Z";
const AT_DAY = "2026-12-13T02:00:00Z";

function money(amount: number) {
  return { shopMoney: { amount: String(amount), currencyCode: "JPY" } };
}
type Tx = NonNullable<GasStyleOrder["transactions"]>[number];
type Refund = NonNullable<GasStyleOrder["refunds"]>[number];

function sale(id: string, gateway: string, amount: number, createdAt: string): Tx {
  return { id, kind: "SALE", status: "SUCCESS", gateway, amountSet: money(amount), createdAt };
}
function refundTx(id: string, gateway: string, amount: number, createdAt: string): Tx {
  return { id, kind: "REFUND", status: "SUCCESS", gateway, amountSet: money(amount), createdAt };
}
function refund(createdAt: string, qty: number, txs: { id: string; gateway: string; amount: number }[]): Refund {
  return {
    createdAt,
    refundLineItems: [{ quantity: qty }],
    transactions: txs.map((t) => ({ id: t.id, kind: "REFUND", gateway: t.gateway, amountSet: money(t.amount) })),
  };
}
function order(id: string, total: number, transactions: Tx[], refunds: Refund[] = [], retail = STORE_A): GasStyleOrder {
  return {
    id: `gid://shopify/Order/${id}`,
    note: null,
    cancelledAt: null,
    totalPriceSet: money(total),
    totalTaxSet: { shopMoney: { amount: "0" } },
    lineItems: { nodes: [{ quantity: 1, discountAllocations: [] }] },
    transactions,
    refunds,
    retailLocation: { id: retail },
  };
}
function attribution(loc: string): GasAggregateAttributionOpts {
  return {
    settlementLocationId: loc,
    locIdRaw: loc.replace("gid://shopify/Location/", ""),
    attributionCtx: {
      mode: "order_transaction",
      nonPosRefundFallbackMode: "order_retail_location",
      nonPosRefundTargetLocationGid: null,
    },
  };
}
function netByMethod(pay: ReturnType<typeof aggregateGasStyleForOrders>["pay"]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(pay)) {
    const n = Math.round(v.sale - v.refund);
    if (n !== 0) out[k] = n;
  }
  return out;
}
function calc(paymentKey?: undefined) {
  return {
    saleDateBasis: "transaction" as const,
    itemCountExcludedSkuKeys: new Set<string>(),
    refundRemapRules: [],
    locIdRaw: "100",
    paymentKey,
  };
}

// 前の日: 間違えて打った注文（総額 5,000）。次の日に全額返金
const original = order(
  "1",
  5000,
  [
    sale("o1", "credit_card", 3000, AT_PREV),
    sale("o2", "cash", 2000, AT_PREV),
    refundTx("o3", "credit_card", 3000, AT_DAY),
    refundTx("o4", "cash", 2000, AT_DAY),
  ],
  [refund(AT_DAY, 1, [
    { id: "o3", gateway: "credit_card", amount: 3000 },
    { id: "o4", gateway: "cash", amount: 2000 },
  ])],
);
// 次の日: 打ち直した注文（クレジット 4,000 ＋ 別の支払方法 1,000）
const redo = order("2", 5000, [sale("r1", "credit_card", 4000, AT_DAY), sale("r2", "JR Qpo", 1000, AT_DAY)]);
// 次の日のふつうの売上（動かさない）
const other = order("3", 800, [sale("x1", "cash", 800, AT_DAY)]);

const rows: SettlementDateShiftRow[] = [
  { orderId: original.id, locationId: STORE_A, fromDate: DAY, toDate: DAY_PREV },
  { orderId: redo.id, locationId: STORE_A, fromDate: DAY, toDate: DAY_PREV },
];

function planFor(targetDate: string, loc = STORE_A, list = rows) {
  return buildSettlementDateShiftPlan({
    targetDate,
    rows: list,
    inDay: jstDay(targetDate),
    rangeOf: jstDay,
    locationMatches: (l) => l === loc,
  });
}

describe("打ち直しを元の日に数える", () => {
  it("登録が無ければ今までどおり（前の日は間違えた内訳、次の日に返金と打ち直し）", () => {
    const prev = aggregateGasStyleForOrders([original], jstDay(DAY_PREV), attribution(STORE_A));
    assert.deepEqual(netByMethod(prev.pay), { クレジットカード: 3000, 現金: 2000 });
    const day = aggregateGasStyleForOrders([original, redo, other], jstDay(DAY), attribution(STORE_A));
    assert.equal(totalFromPayBuckets(day.pay), 800);
    assert.equal(day.refundsGross, 5000);
  });

  it("前の日の精算に、次の日の返金と打ち直しが入り、正しい内訳になる", () => {
    const plan = planFor(DAY_PREV);
    assert.deepEqual(plan.shiftedInOrderIds.sort(), [original.id, redo.id].sort());
    const prev = aggregateGasStyleForOrders([original, redo], jstDay(DAY_PREV), attribution(STORE_A), undefined, {
      ...calc(),
      inRangeForOrder: plan.inRangeForOrder,
    });
    assert.deepEqual(netByMethod(prev.pay), { クレジットカード: 4000, "JR Qpo": 1000 });
    assert.equal(totalFromPayBuckets(prev.pay), 5000);
    assert.equal(prev.refundsGross, 5000);
  });

  it("次の日の精算からは、その 2 つの注文の取引が外れ、ほかの売上はそのまま", () => {
    const plan = planFor(DAY);
    assert.deepEqual(plan.shiftedOutOrderIds.sort(), [original.id, redo.id].sort());
    const day = aggregateGasStyleForOrders([original, redo, other], jstDay(DAY), attribution(STORE_A), undefined, {
      ...calc(),
      inRangeForOrder: plan.inRangeForOrder,
    });
    assert.deepEqual(netByMethod(day.pay), { 現金: 800 });
    assert.equal(day.refundsGross, 0);
    assert.equal(day.saleOrderSet.size, 1);
  });

  it("2 日の合計は登録の前後で変わらない", () => {
    const before =
      totalFromPayBuckets(aggregateGasStyleForOrders([original], jstDay(DAY_PREV), attribution(STORE_A)).pay) +
      totalFromPayBuckets(aggregateGasStyleForOrders([original, redo, other], jstDay(DAY), attribution(STORE_A)).pay);
    const after =
      totalFromPayBuckets(
        aggregateGasStyleForOrders([original, redo], jstDay(DAY_PREV), attribution(STORE_A), undefined, {
          ...calc(),
          inRangeForOrder: planFor(DAY_PREV).inRangeForOrder,
        }).pay,
      ) +
      totalFromPayBuckets(
        aggregateGasStyleForOrders([original, redo, other], jstDay(DAY), attribution(STORE_A), undefined, {
          ...calc(),
          inRangeForOrder: planFor(DAY).inRangeForOrder,
        }).pay,
      );
    assert.equal(after, before);
  });

  it("ほかのロケーションの精算には足さない（取引があった日から外すのはどこでも）", () => {
    const plan = planFor(DAY_PREV, STORE_B);
    assert.deepEqual(plan.shiftedInOrderIds, []);
    assert.equal(plan.inRangeForOrder(redo.id), undefined);
    const out = planFor(DAY, STORE_B);
    assert.equal(out.inRangeForOrder(redo.id)?.(AT_DAY), false);
  });

  it("登録の無い注文はふつうの判定（undefined）", () => {
    assert.equal(planFor(DAY).inRangeForOrder(other.id), undefined);
  });

  it("取引があった日と数える日が同じ登録は無視する", () => {
    const plan = planFor(DAY, STORE_A, [{ orderId: redo.id, locationId: STORE_A, fromDate: DAY, toDate: DAY }]);
    assert.equal(plan.inRangeForOrder(redo.id), undefined);
  });

  it("日付の確かめ", () => {
    assert.equal(isYmd("2026-12-12"), true);
    assert.equal(isYmd("2026-02-30"), false);
    assert.equal(isYmd("2026/12/12"), false);
    assert.equal(daysBetweenYmd("2026-12-13", "2026-12-12"), 1);
    assert.equal(orderHasActivityOnDay(redo, jstDay(DAY)), true);
    assert.equal(orderHasActivityOnDay(redo, jstDay(DAY_PREV)), false);
    assert.equal(orderHasActivityOnDay(original, jstDay(DAY)), true);
  });

  it("失敗した決済・オーソリだけの日は「取引がない」とみなす", () => {
    const failed = order("9", 1000, [
      { id: "f1", kind: "SALE", status: "FAILURE", gateway: "credit_card", amountSet: money(1000), createdAt: AT_DAY },
      { id: "f2", kind: "AUTHORIZATION", status: "SUCCESS", gateway: "credit_card", amountSet: money(1000), createdAt: AT_DAY },
    ]);
    assert.equal(orderHasActivityOnDay(failed, jstDay(DAY)), false);
  });

  it("その日にほかのロケーションでした返金がある注文を見分ける", () => {
    const same = (a: string, b: string) => a === b;
    const atB = order("8", 1000, [
      sale("b1", "cash", 1000, AT_PREV),
      { ...refundTx("b2", "cash", 1000, AT_DAY), location: { id: STORE_B } },
    ]);
    assert.equal(orderHasOtherLocationActivityOnDay(atB, jstDay(DAY), same), true);
    assert.equal(orderHasOtherLocationActivityOnDay(atB, jstDay(DAY_PREV), same), false);
    const atA = order("7", 1000, [{ ...refundTx("a2", "cash", 1000, AT_DAY), location: { id: STORE_A } }]);
    assert.equal(orderHasOtherLocationActivityOnDay(atA, jstDay(DAY), same), false);
  });

  it("注文の記録（pos.settlement_date_shifts）は登録した順に、取り消しも残して書く", () => {
    const doc = buildDateShiftMetafieldDoc(
      [
        { id: "b", fromDate: DAY, toDate: DAY_PREV, locationId: STORE_A, status: "active", createdAt: new Date("2026-12-13T04:00:00Z"), voidedAt: null },
        { id: "a", fromDate: DAY, toDate: "2026-12-11", locationId: STORE_A, status: "voided", createdAt: new Date("2026-12-13T03:00:00Z"), voidedAt: new Date("2026-12-13T03:30:00Z") },
      ],
      new Date("2026-12-13T05:00:00Z"),
    );
    assert.equal(doc.version, 1);
    assert.equal(doc.updatedAt, "2026-12-13T05:00:00.000Z");
    assert.deepEqual(doc.entries.map((e) => [e.id, e.status, e.toDate]), [
      ["a", "voided", "2026-12-11"],
      ["b", "active", DAY_PREV],
    ]);
    assert.equal(doc.entries[0].voidedAt, "2026-12-13T03:30:00.000Z");
    assert.equal(doc.entries[1].voidedAt, null);
  });

  describe("その日の返金が販売ロケーションの精算で数えられるか（登録の確かめ）", () => {
    function refundedOrder(location: string | null) {
      const tx = { ...refundTx("q2", "cash", 1000, AT_DAY), location: location ? { id: location } : null };
      return order(
        "20",
        1000,
        [sale("q1", "cash", 1000, AT_PREV), tx],
        [
          {
            createdAt: AT_DAY,
            refundLineItems: [{ quantity: 1 }],
            transactions: [
              { id: "q2", kind: "REFUND", gateway: "cash", amountSet: money(1000), location: location ? { id: location } : null },
            ],
          },
        ],
      );
    }
    const ctx = (over: Record<string, unknown>) => ({
      mode: "order_transaction" as const,
      nonPosRefundFallbackMode: "order_retail_location" as const,
      nonPosRefundTargetLocationGid: null,
      ...over,
    });

    it("同じ店の POS でした返金（キャンセル）は数えられる", () => {
      assert.equal(refundsLostAtRetailLocation(refundedOrder(STORE_A), jstDay(DAY), ctx({}) as never, STORE_A), 0);
      assert.equal(
        refundsLostAtRetailLocation(
          refundedOrder(STORE_A),
          jstDay(DAY),
          ctx({ mode: "refund_transaction_pos_location" }) as never,
          STORE_A,
        ),
        0,
      );
    });

    it("返金した店で数える設定で、別の店でした返金は数えられない", () => {
      assert.equal(
        refundsLostAtRetailLocation(
          refundedOrder(STORE_B),
          jstDay(DAY),
          ctx({ mode: "refund_transaction_pos_location" }) as never,
          STORE_A,
        ),
        1000,
      );
    });

    it("店の付かない返金を数えない設定では、数えられない", () => {
      assert.equal(
        refundsLostAtRetailLocation(
          refundedOrder(null),
          jstDay(DAY),
          ctx({ mode: "refund_transaction_pos_location", nonPosRefundFallbackMode: "exclude" }) as never,
          STORE_A,
        ),
        1000,
      );
    });

    it("その日に返金が無ければ 0", () => {
      assert.equal(refundsLostAtRetailLocation(redo, jstDay(DAY), ctx({}) as never, STORE_A), 0);
    });
  });
});

describe("先の日と再確定の印", () => {
  it("今日より後の日は先の日として断る（今日と前の日は通す）", () => {
    assert.equal(isFutureYmd("2026-12-15", "2026-12-14"), true);
    assert.equal(isFutureYmd("2026-12-14", "2026-12-14"), false);
    assert.equal(isFutureYmd("2026-12-13", "2026-12-14"), false);
  });

  const row = {
    locationId: STORE_A,
    fromDate: DAY,
    toDate: DAY_PREV,
    status: "active",
    createdAt: new Date("2026-12-13T05:00:00Z"),
    voidedAt: null,
  };
  const match = (a: string, b: string) => locationGidMatches(a, b);

  it("登録より前に確定した日だけ「再確定がまだ」（数える日が先）", () => {
    const confirmed = [
      { locationId: STORE_A, targetDate: DAY_PREV, createdAt: new Date("2026-12-12T11:05:00Z") },
      { locationId: "100", targetDate: DAY, createdAt: new Date("2026-12-13T04:00:00Z") },
    ];
    assert.deepEqual(pendingReconfirmDates(row, confirmed, match), [DAY_PREV, DAY]);
  });

  it("登録のあとに再確定した日は印を消す・確定していない日は印を出さない", () => {
    const confirmed = [
      { locationId: STORE_A, targetDate: DAY_PREV, createdAt: new Date("2026-12-12T11:05:00Z") },
      { locationId: STORE_A, targetDate: DAY_PREV, createdAt: new Date("2026-12-13T06:00:00Z") },
    ];
    assert.deepEqual(pendingReconfirmDates(row, confirmed, match), []);
  });

  it("別のロケーションの確定は見ない", () => {
    const confirmed = [
      { locationId: STORE_B, targetDate: DAY_PREV, createdAt: new Date("2026-12-12T11:05:00Z") },
    ];
    assert.deepEqual(pendingReconfirmDates(row, confirmed, match), []);
  });

  it("取り消した行は、取り消しより前の確定で印を出す", () => {
    const voided = { ...row, status: "voided", voidedAt: new Date("2026-12-13T08:00:00Z") };
    const confirmed = [
      { locationId: STORE_A, targetDate: DAY_PREV, createdAt: new Date("2026-12-13T06:00:00Z") },
    ];
    assert.deepEqual(pendingReconfirmDates(voided, confirmed, match), [DAY_PREV]);
  });
});

describe("数が同じと確かめたら印を消す（#176 見直し P2-2）", () => {
  it("取り消しのあと「更新」で数が同じと確かめた時刻があれば、印を出さない", () => {
    const voided = {
      locationId: STORE_A,
      fromDate: DAY,
      toDate: DAY_PREV,
      status: "voided",
      createdAt: new Date("2026-12-13T05:00:00Z"),
      voidedAt: new Date("2026-12-13T05:01:00Z"),
    };
    const created = new Date("2026-12-12T11:05:00Z");
    const checked = new Date("2026-12-13T06:00:00Z");
    const match = (a: string, b: string) => locationGidMatches(a, b);
    assert.deepEqual(
      pendingReconfirmDates(voided, [{ locationId: STORE_A, targetDate: DAY_PREV, createdAt: effectiveConfirmedAt(created, null) }], match),
      [DAY_PREV],
    );
    assert.deepEqual(
      pendingReconfirmDates(voided, [{ locationId: STORE_A, targetDate: DAY_PREV, createdAt: effectiveConfirmedAt(created, checked) }], match),
      [],
    );
    assert.equal(effectiveConfirmedAt(checked, created), checked);
  });
});
