/**
 * 打ち直しを元の日に数える登録（管理画面「打ち直しの日付」）。
 * 集計での動きは settlementDateShiftPure.server.ts（精算・売上サマリーは同じ集計を通る）。
 */
import prisma from "../db.server";
import {
  getCalendarDateStringInTimeZone,
  getDayRangeInUtc,
  getShopTimezoneForDaily,
} from "../utils/shopTimezone.server";
import {
  isSettlementConfirmedFor,
  refreshDailySummaryForAdjustment,
} from "./orderAdjustmentEdit.server";
import {
  daysBetweenYmd,
  isFutureYmd,
  isYmd,
  MAX_SHIFT_DAYS,
  orderHasActivityOnDay,
  orderHasOtherLocationActivityOnDay,
} from "./settlementDateShiftPure.server";
import { locationGidMatches } from "./refundAggregationPure.server";
import { loadRefundAggregationContext } from "./refundAggregation.server";
import { fetchSettlementOrdersByIds } from "./settlementEngine.server";
import {
  effectiveConfirmedAt,
  pendingReconfirmDates,
  refundsLostAtRetailLocation,
} from "./settlementDateShiftPure.server";
import { extractLocationNumericId } from "../utils/locationGid";

type AdminClient = Parameters<typeof getShopTimezoneForDaily>[0];

const ORDER_BY_NAME_QUERY = `#graphql
  query SettlementDateShiftOrder($query: String!) {
    orders(first: 5, query: $query) {
      nodes {
        id
        name
        retailLocation { id }
        transactions(first: 100) { createdAt kind status location { id } }
      }
    }
  }
`;

type FoundOrder = {
  id: string;
  name: string;
  retailLocation?: { id: string } | null;
  transactions?:
    | {
        createdAt?: string | null;
        kind?: string | null;
        status?: string | null;
        location?: { id?: string | null } | null;
      }[]
    | null;
};

/** 「#1001 1002、#1003」のような入力を注文番号の一覧にする（# は付けてそろえる） */
export function parseOrderNames(input: string): string[] {
  const names = String(input ?? "")
    .split(/[\s,、，]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.startsWith("#") ? s : `#${s}`));
  return [...new Set(names)];
}

async function findOrderByName(
  admin: AdminClient,
  name: string,
): Promise<FoundOrder | null> {
  const res = await admin.graphql(ORDER_BY_NAME_QUERY, {
    variables: { query: `name:"${name.replace(/["\\]/g, "")}"` },
  });
  const json = (await res.json()) as {
    data?: { orders?: { nodes?: FoundOrder[] } };
    errors?: unknown;
  };
  // 混雑・権限などで読めなかったときは「見つからない」にしない（呼び出し側が「読めませんでした」を出す）
  if (json.errors && !json.data?.orders)
    throw new Error("orders query returned errors");
  const nodes = json.data?.orders?.nodes ?? [];
  const norm = (s: string) => s.replace(/^#/, "").trim();
  return nodes.find((n) => norm(n.name) === norm(name)) ?? null;
}

export type RegisterResult =
  | { ok: false; message: string }
  | {
      ok: true;
      message: string;
      /** 精算をもう確定していて、POS で再確定が要る日（「ロケーション名 日付」） */
      confirmedDays: { locationId: string; date: string }[];
      /** 売上サマリーの日次の数を直せなかった日（売上サマリーで再読み込みすれば直る） */
      summaryFailedDays: { locationId: string; date: string }[];
    };

export async function registerSettlementDateShifts(
  admin: AdminClient,
  shopId: string,
  input: {
    orderNames: string;
    fromDate: string;
    toDate: string;
    note: string;
    by: string;
  },
): Promise<RegisterResult> {
  const names = parseOrderNames(input.orderNames);
  const { fromDate, toDate } = input;
  if (names.length === 0)
    return { ok: false, message: "注文番号を入れてください。" };
  if (names.length > 10)
    return { ok: false, message: "1 回に登録できる注文は 10 件までです。" };
  if (!isYmd(fromDate))
    return { ok: false, message: "「取引があった日」を選んでください。" };
  if (!isYmd(toDate))
    return { ok: false, message: "「数える日」を選んでください。" };
  if (fromDate === toDate)
    return {
      ok: false,
      message: "「取引があった日」と「数える日」は別の日にしてください。",
    };
  if (daysBetweenYmd(fromDate, toDate) > MAX_SHIFT_DAYS) {
    return {
      ok: false,
      message: `「取引があった日」と「数える日」は ${MAX_SHIFT_DAYS} 日以内にしてください。`,
    };
  }

  const timezone = await getShopTimezoneForDaily(admin, shopId);
  const today = getCalendarDateStringInTimeZone(new Date(), timezone);
  if (isFutureYmd(fromDate, today))
    return {
      ok: false,
      message: "「取引があった日」は今日までの日にしてください。",
    };
  if (isFutureYmd(toDate, today))
    return {
      ok: false,
      message:
        "「数える日」は今日までの日にしてください。先の日には数えられません。",
    };
  const fromRange = getDayRangeInUtc(fromDate, timezone);
  const inFromDay = (iso?: string) => {
    if (!iso) return false;
    const t = new Date(iso).getTime();
    return t >= fromRange.startUtc.getTime() && t <= fromRange.endUtc.getTime();
  };

  const attributionCtx = await loadRefundAggregationContext(shopId);

  // 全部の注文を確かめてから、まとめて登録する（1 件でもだめなら何も登録しない）
  const found: FoundOrder[] = [];
  for (const name of names) {
    let order: FoundOrder | null;
    try {
      order = await findOrderByName(admin, name);
    } catch (err) {
      console.warn(
        `[settlement-date-shift] order lookup failed shop=${shopId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {
        ok: false,
        message: `${name} を Shopify から読めませんでした。少し待ってからもう一度登録してください。`,
      };
    }
    if (!order)
      return {
        ok: false,
        message: `${name} の注文が見つかりません。注文番号を確かめてください。`,
      };
    if (!order.retailLocation?.id) {
      return {
        ok: false,
        message: `${order.name} は POS の注文ではないため（ロケーションがありません）、登録できません。`,
      };
    }
    if (!orderHasActivityOnDay(order, inFromDay)) {
      return {
        ok: false,
        message: `${order.name} には ${fromDate} の決済・返金がありません。「取引があった日」を確かめてください。`,
      };
    }
    if (
      orderHasOtherLocationActivityOnDay(order, inFromDay, (a, b) =>
        locationGidMatches(a, b),
      )
    ) {
      return {
        ok: false,
        message: `${order.name} には ${fromDate} に売ったロケーションとは別のロケーションでの決済・返金があるため、登録できません。同じロケーションでの打ち直しだけ登録できます。`,
      };
    }
    // その日の返金が、数える日に販売ロケーションの精算で数えられるか（精算と同じ集計で確かめる）。
    // 店の付かない返金を別の店に載せる設定・注文の計上先が別の店のときなどは、取引があった日から外れるのに
    // 数える日のどこにも入らなくなるので断る
    let fullOrder;
    try {
      [fullOrder] = await fetchSettlementOrdersByIds(admin, [order.id]);
    } catch (err) {
      console.warn(
        `[settlement-date-shift] order read failed shop=${shopId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {
        ok: false,
        message: `${order.name} を Shopify から読めませんでした。少し待ってからもう一度登録してください。`,
      };
    }
    if (!fullOrder) {
      return {
        ok: false,
        message: `${order.name} を Shopify から読めませんでした。少し待ってからもう一度登録してください。`,
      };
    }
    if (
      refundsLostAtRetailLocation(
        fullOrder,
        inFromDay,
        attributionCtx,
        order.retailLocation.id,
      ) > 0
    ) {
      return {
        ok: false,
        message: `${order.name} の ${fromDate} の返金は、精算の設定で売ったロケーションとは別の所に数えるため、登録できません。`,
      };
    }
    // アプリの調整（返金方法変更・商品券釣銭登録など）は自分の数える日で数えるので、日を移すと 2 日で合わなくなる。
    // 注文の番号は数字だけの行と GID の行があるので両方で探す
    const digits = order.id.replace(/\D/g, "");
    const adjustments = await prisma.specialRefundEvent.count({
      where: {
        shopId,
        sourceOrderId: { in: [order.id, digits] },
        status: "active",
      },
    });
    if (adjustments > 0) {
      return {
        ok: false,
        message: `${order.name} には返金方法変更や商品券釣銭登録などの登録があるため、登録できません。調整履歴で確かめてください。`,
      };
    }
    found.push(order);
  }

  const note = input.note.trim().slice(0, 200) || null;
  // 重なりの確かめと登録を 1 つの取引で行う（二度押し・2 つの画面からの同時の登録で 2 行できないように）
  let duplicate: string | null;
  try {
    duplicate = await prisma.$transaction(
      async (tx) => {
        for (const o of found) {
          const dup = await tx.settlementDateShift.findFirst({
            where: { shopId, orderId: o.id, fromDate, status: "active" },
            select: { toDate: true },
          });
          if (dup)
            return `${o.name} の ${fromDate} の取引は、もう ${dup.toDate} に数える登録があります。`;
        }
        for (const o of found) {
          await tx.settlementDateShift.create({
            data: {
              shopId,
              orderId: o.id,
              orderName: o.name,
              locationId: o.retailLocation!.id,
              fromDate,
              toDate,
              note,
              createdBy: input.by,
            },
          });
        }
        return null;
      },
      { isolationLevel: "Serializable" },
    );
  } catch (err) {
    // 同じ注文・同じ日の有効な登録は DB でも 1 つだけ（部分一意インデックス）。ぶつかったら P2002
    if ((err as { code?: string } | null)?.code === "P2002")
      return {
        ok: false,
        message: `${found.map((o) => o.name).join("・")} の ${fromDate} の取引は、もう登録があります。画面を再読み込みして、一覧を確かめてください。`,
      };
    // 同時の登録とぶつかった（P2034）など。何も登録していない
    console.warn(
      `[settlement-date-shift] register failed shop=${shopId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return {
      ok: false,
      message:
        "ほかの登録と重なったため、登録できませんでした。画面を再読み込みして、一覧を確かめてからもう一度登録してください。",
    };
  }
  if (duplicate) return { ok: false, message: duplicate };

  const refreshed = await refreshAndFindConfirmed(
    admin,
    shopId,
    found.map((o) => o.retailLocation!.id),
    [fromDate, toDate],
  );
  return {
    ok: true,
    message: `${found.map((o) => o.name).join("・")} の ${fromDate} の取引を ${toDate} に数えるよう登録しました。`,
    ...refreshed,
  };
}

export async function voidSettlementDateShift(
  admin: AdminClient,
  shopId: string,
  id: string,
  by: string,
): Promise<RegisterResult> {
  const row = await prisma.settlementDateShift.findFirst({
    where: { id, shopId },
  });
  if (!row)
    return {
      ok: false,
      message: "登録が見つかりません。画面を再読み込みしてください。",
    };
  if (row.status !== "active")
    return { ok: false, message: "この登録はもう取り消してあります。" };
  await prisma.settlementDateShift.update({
    where: { id: row.id },
    data: { status: "voided", voidedAt: new Date(), voidedBy: by },
  });
  const refreshed = await refreshAndFindConfirmed(
    admin,
    shopId,
    [row.locationId],
    [row.fromDate, row.toDate],
  );
  return {
    ok: true,
    message: `${row.orderName ?? "注文"} の登録を取り消しました。${row.fromDate} の取引は ${row.fromDate} に数えます。`,
    ...refreshed,
  };
}

/** 売上サマリーの日次の数を直し、精算をもう確定している日と、直せなかった日を返す */
async function refreshAndFindConfirmed(
  admin: AdminClient,
  shopId: string,
  locationIds: string[],
  dates: string[],
): Promise<{
  confirmedDays: { locationId: string; date: string }[];
  summaryFailedDays: { locationId: string; date: string }[];
}> {
  const confirmedDays: { locationId: string; date: string }[] = [];
  const summaryFailedDays: { locationId: string; date: string }[] = [];
  for (const locationId of new Set(locationIds)) {
    for (const date of new Set(dates)) {
      if (!(await refreshDailySummaryForAdjustment(admin, shopId, locationId, date)))
        summaryFailedDays.push({ locationId, date });
      if (await isSettlementConfirmedFor(shopId, locationId, date))
        confirmedDays.push({ locationId, date });
    }
  }
  return { confirmedDays, summaryFailedDays };
}

/**
 * 一覧の各登録について、まだ再確定していない日（確定済みの精算が登録・取り消しより前の日）。
 * 点検と置き換え済み（superseded）は数えない。
 */
export async function loadPendingReconfirm(
  shopId: string,
  rows: {
    id: string;
    locationId: string;
    fromDate: string;
    toDate: string;
    status: string;
    createdAt: Date;
    voidedAt: Date | null;
  }[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (rows.length === 0) return out;
  const locIds = new Set<string>();
  for (const r of rows) {
    locIds.add(r.locationId);
    const raw = extractLocationNumericId(r.locationId);
    if (raw) locIds.add(raw);
  }
  const dates = [...new Set(rows.flatMap((r) => [r.fromDate, r.toDate]))];
  const settlements = await prisma.settlement.findMany({
    where: {
      shopId,
      locationId: { in: [...locIds] },
      targetDate: { in: dates },
      status: { in: ["completed", "printed"] },
    },
    select: {
      locationId: true,
      targetDate: true,
      createdAt: true,
      reconfirmCheckedAt: true,
      periodLabel: true,
    },
  });
  // 「更新」・再確定で数が変わっていないと確かめた時刻も、確定し直したのと同じに扱う
  // （数が同じだと再確定で行が新しくならないため。#176 見直し P2-2）
  const confirmed = settlements
    .filter((s) => !s.periodLabel?.startsWith("点検_"))
    .map((s) => ({
      locationId: s.locationId,
      targetDate: s.targetDate,
      createdAt: effectiveConfirmedAt(s.createdAt, s.reconfirmCheckedAt),
    }));
  for (const r of rows) {
    const pending = pendingReconfirmDates(r, confirmed, (a, b) => locationGidMatches(a, b));
    if (pending.length > 0) out.set(r.id, pending);
  }
  return out;
}
