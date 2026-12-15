import {
  aggregateGasStyleForOrders,
  type GasStyleOrder,
} from "./settlementAggregatePure.server";
import type { RefundAggregationContext } from "./refundAggregationPure.server";

/**
 * 打ち直しを元の日に数える（管理画面「打ち直しの日付」で登録した SettlementDateShift）。
 *
 * 登録 1 件 = 「注文 X の、取引があった日（fromDate）の決済・返金を、数える日（toDate）の精算に数える」。
 * - 取引があった日の精算: その注文のその日の決済・返金を数えない（どのロケーションの精算でも）。
 * - 数える日の精算: 注文を売ったロケーション（locationId）の精算にだけ、その注文の取引があった日の決済・返金を足す。
 * 集計そのもの（支払方法の分け方・現金の上限・商品券の釣銭・点数・割引・税）は、注文ごとの「その日か」の判定を
 * 差し替えるだけで今の集計（aggregateGasStyleForOrders）がそのまま行う。
 */

export type SettlementDateShiftRow = {
  orderId: string;
  locationId: string;
  fromDate: string;
  toDate: string;
};

export type DayPredicate = (iso?: string) => boolean;

export type SettlementDateShiftPlan = {
  /** 数える日がこの日で、この精算のロケーションの注文（今日の取得に入っていなければ足して読む） */
  shiftedInOrderIds: string[];
  /** この日の取引を別の日に数える注文 */
  shiftedOutOrderIds: string[];
  /** 注文ごとの「その日か」。登録の無い注文は undefined（ふつうの判定） */
  inRangeForOrder: (orderId: string) => DayPredicate | undefined;
};

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isYmd(v: unknown): v is string {
  if (typeof v !== "string" || !YMD_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** 2 つの日付の差（日数、絶対値） */
export function daysBetweenYmd(a: string, b: string): number {
  const ta = new Date(`${a}T00:00:00Z`).getTime();
  const tb = new Date(`${b}T00:00:00Z`).getTime();
  return Math.round(Math.abs(ta - tb) / 86_400_000);
}

/** 取引があった日と数える日を、どれだけ離してよいか（日数） */
export const MAX_SHIFT_DAYS = 31;

export function buildSettlementDateShiftPlan(input: {
  targetDate: string;
  rows: readonly SettlementDateShiftRow[];
  inDay: DayPredicate;
  /** 店のタイムゾーンでのその日の判定 */
  rangeOf: (ymd: string) => DayPredicate;
  /** 登録のロケーションがこの精算のロケーションか */
  locationMatches: (locationId: string) => boolean;
}): SettlementDateShiftPlan {
  const { targetDate, rows, inDay, rangeOf, locationMatches } = input;
  const outIds = new Set<string>();
  const inRanges = new Map<string, DayPredicate[]>();
  const rangeCache = new Map<string, DayPredicate>();
  const range = (ymd: string) => {
    let r = rangeCache.get(ymd);
    if (!r) {
      r = rangeOf(ymd);
      rangeCache.set(ymd, r);
    }
    return r;
  };

  for (const row of rows) {
    if (!row.orderId || row.fromDate === row.toDate) continue;
    if (row.fromDate === targetDate) outIds.add(row.orderId);
    if (row.toDate === targetDate && locationMatches(row.locationId)) {
      const list = inRanges.get(row.orderId) ?? [];
      list.push(range(row.fromDate));
      inRanges.set(row.orderId, list);
    }
  }

  const memo = new Map<string, DayPredicate>();
  return {
    shiftedInOrderIds: [...inRanges.keys()],
    shiftedOutOrderIds: [...outIds],
    inRangeForOrder(orderId: string) {
      const isOut = outIds.has(orderId);
      const extra = inRanges.get(orderId);
      if (!isOut && !extra) return undefined;
      let p = memo.get(orderId);
      if (!p) {
        p = (iso?: string) =>
          (!isOut && inDay(iso)) || (extra ? extra.some((r) => r(iso)) : false);
        memo.set(orderId, p);
      }
      return p;
    },
  };
}

type ActivityTx = {
  createdAt?: string | null;
  kind?: string | null;
  status?: string | null;
  location?: { id?: string | null } | null;
};

/** 集計に入る決済・返金（成功した SALE / CAPTURE / REFUND） */
function isCountedTx(t: ActivityTx): boolean {
  const kind = String(t.kind ?? "").toUpperCase();
  const status = String(t.status ?? "").toUpperCase();
  return (
    (kind === "SALE" || kind === "CAPTURE" || kind === "REFUND") &&
    status === "SUCCESS"
  );
}

/** 注文の決済・返金のうち、その日の（集計に入る）ものがあるか（登録のときの確かめ） */
export function orderHasActivityOnDay(
  order: { transactions?: readonly ActivityTx[] | null },
  inDay: DayPredicate,
): boolean {
  return (order.transactions ?? []).some(
    (t) => isCountedTx(t) && inDay(t.createdAt ?? undefined),
  );
}

/**
 * その日の決済・返金に、注文を売ったロケーションとは別のロケーションのものがあるか。
 * あると、取引があった日からは外れるのに数える日の精算（販売ロケーション）では数えられず、どこにも入らないことがある。
 */
export function orderHasOtherLocationActivityOnDay(
  order: {
    transactions?: readonly ActivityTx[] | null;
    retailLocation?: { id?: string | null } | null;
  },
  inDay: DayPredicate,
  sameLocation: (a: string, b: string) => boolean,
): boolean {
  const retail = order.retailLocation?.id;
  if (!retail) return true;
  return (order.transactions ?? []).some(
    (t) =>
      isCountedTx(t) &&
      inDay(t.createdAt ?? undefined) &&
      !!t.location?.id &&
      !sameLocation(String(t.location.id), retail),
  );
}

// ── 注文メタフィールド pos.settlement_date_shifts（ほかのシステムが同じ日に数えるため） ──────────
// 仕様は docs/SETTLEMENT_DATE_SHIFT_METAFIELD.md

export const DATE_SHIFT_METAFIELD_NAMESPACE = "pos";
export const DATE_SHIFT_METAFIELD_KEY = "settlement_date_shifts";

export type DateShiftMetafieldEntry = {
  id: string;
  fromDate: string;
  toDate: string;
  locationId: string;
  status: "active" | "voided";
  createdAt: string;
  voidedAt: string | null;
};

export type DateShiftMetafieldDoc = {
  version: 1;
  updatedAt: string;
  entries: DateShiftMetafieldEntry[];
};

/** その注文の登録（有効・取り消し済みの全部、登録した順）から値を作る */
export function buildDateShiftMetafieldDoc(
  rows: readonly {
    id: string;
    fromDate: string;
    toDate: string;
    locationId: string;
    status: string;
    createdAt: Date;
    voidedAt: Date | null;
  }[],
  now: Date = new Date(),
): DateShiftMetafieldDoc {
  return {
    version: 1,
    updatedAt: now.toISOString(),
    entries: [...rows]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((r) => ({
        id: r.id,
        fromDate: r.fromDate,
        toDate: r.toDate,
        locationId: r.locationId,
        status: r.status === "active" ? "active" : "voided",
        createdAt: r.createdAt.toISOString(),
        voidedAt: r.voidedAt ? r.voidedAt.toISOString() : null,
      })),
  };
}

/**
 * その日の返金のうち、販売ロケーションの精算では数えられない額（円）。0 なら全部数えられる。
 * 精算と同じ集計（aggregateGasStyleForOrders・返金の計上ロケーションの設定）で、販売ロケーションの精算に
 * 載る返金と、その日に実際にあった返金（成功した REFUND の取引）を比べる。
 */
export function refundsLostAtRetailLocation(
  order: GasStyleOrder,
  inDay: DayPredicate,
  attributionCtx: RefundAggregationContext,
  retailLocationId: string,
): number {
  const actual = (order.transactions ?? [])
    .filter(
      (t) =>
        String(t.kind ?? "").toUpperCase() === "REFUND" &&
        String((t as { status?: string | null }).status ?? "").toUpperCase() ===
          "SUCCESS" &&
        inDay(t.createdAt ?? undefined),
    )
    .reduce(
      (acc, t) => acc + Math.abs(Number(t.amountSet?.shopMoney?.amount ?? 0)),
      0,
    );
  if (actual <= 0) return 0;
  const counted = aggregateGasStyleForOrders([order], inDay, {
    attributionCtx,
    settlementLocationId: retailLocationId,
    locIdRaw: retailLocationId.replace(/^.*\//, ""),
  }).refundsGross;
  return Math.max(0, Math.round(actual - counted));
}

/** 「数える日」「取引があった日」に先の日（店の今日より後）が入っていないか。YYYY-MM-DD は文字で比べられる */
export function isFutureYmd(ymd: string, todayYmd: string): boolean {
  return ymd > todayYmd;
}

/** 確定値を確かめた時刻: 行ができた時刻と、「更新」・再確定で数が同じと確かめた時刻の新しいほう */
export function effectiveConfirmedAt(createdAt: Date, reconfirmCheckedAt?: Date | null): Date {
  return reconfirmCheckedAt && reconfirmCheckedAt.getTime() > createdAt.getTime()
    ? reconfirmCheckedAt
    : createdAt;
}

export type ConfirmedSettlementStamp = {
  /** 精算の行のロケーション（GID でも数字だけでもよい） */
  locationId: string;
  targetDate: string;
  /** 確定（再確定）した時刻 = 精算の行ができた時刻。「更新」で数が同じと確かめた時刻のほうが新しければその時刻 */
  createdAt: Date;
};

/**
 * 登録（または取り消し）のあとにまだ再確定していない日。
 * その日・その店で確定済みの精算がいちばん新しくても登録・取り消しより前なら、確定値は古い数のまま。
 * 確定済みの精算が無い日は、ふつうに精算すれば今の数になるので入れない。
 * 再確定で数が変わらなかったときは行が新しくならないので、「更新」・再確定で数が同じと確かめた時刻（reconfirmCheckedAt）を渡す。
 */
export function pendingReconfirmDates(
  row: {
    locationId: string;
    fromDate: string;
    toDate: string;
    status: string;
    createdAt: Date;
    voidedAt?: Date | null;
  },
  confirmed: ConfirmedSettlementStamp[],
  locationMatches: (a: string, b: string) => boolean,
): string[] {
  const changedAt =
    row.status === "active" ? row.createdAt : (row.voidedAt ?? row.createdAt);
  const out: string[] = [];
  for (const date of [row.toDate, row.fromDate]) {
    let latest: number | null = null;
    for (const s of confirmed) {
      if (s.targetDate !== date || !locationMatches(s.locationId, row.locationId))
        continue;
      const t = s.createdAt.getTime();
      if (latest === null || t > latest) latest = t;
    }
    if (latest !== null && latest < changedAt.getTime()) out.push(date);
  }
  return out;
}
