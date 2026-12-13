/**
 * 打ち直しを元の日に数える登録（管理画面「打ち直しの日付」）。
 * 集計での動きは settlementDateShiftPure.server.ts（精算・売上サマリーは同じ集計を通る）。
 */
import prisma from "../db.server";
import { getDayRangeInUtc, getShopTimezoneForDaily } from "../utils/shopTimezone.server";
import {
  isSettlementConfirmedFor,
  refreshDailySummaryForAdjustment,
} from "./orderAdjustmentEdit.server";
import {
  daysBetweenYmd,
  isYmd,
  MAX_SHIFT_DAYS,
  orderHasActivityOnDay,
} from "./settlementDateShiftPure.server";

type AdminClient = Parameters<typeof getShopTimezoneForDaily>[0];

const ORDER_BY_NAME_QUERY = `#graphql
  query SettlementDateShiftOrder($query: String!) {
    orders(first: 5, query: $query) {
      nodes {
        id
        name
        retailLocation { id }
        transactions(first: 100) { createdAt }
        refunds { createdAt }
      }
    }
  }
`;

type FoundOrder = {
  id: string;
  name: string;
  retailLocation?: { id: string } | null;
  transactions?: { createdAt?: string | null }[] | null;
  refunds?: { createdAt?: string | null }[] | null;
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

async function findOrderByName(admin: AdminClient, name: string): Promise<FoundOrder | null> {
  const res = await admin.graphql(ORDER_BY_NAME_QUERY, {
    variables: { query: `name:"${name.replace(/"/g, "")}"` },
  });
  const json = (await res.json()) as {
    data?: { orders?: { nodes?: FoundOrder[] } };
    errors?: unknown;
  };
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
    };

export async function registerSettlementDateShifts(
  admin: AdminClient,
  shopId: string,
  input: { orderNames: string; fromDate: string; toDate: string; note: string; by: string },
): Promise<RegisterResult> {
  const names = parseOrderNames(input.orderNames);
  const { fromDate, toDate } = input;
  if (names.length === 0) return { ok: false, message: "注文番号を入れてください。" };
  if (names.length > 10) return { ok: false, message: "1 回に登録できる注文は 10 件までです。" };
  if (!isYmd(fromDate)) return { ok: false, message: "「取引があった日」を選んでください。" };
  if (!isYmd(toDate)) return { ok: false, message: "「数える日」を選んでください。" };
  if (fromDate === toDate) return { ok: false, message: "「取引があった日」と「数える日」は別の日にしてください。" };
  if (daysBetweenYmd(fromDate, toDate) > MAX_SHIFT_DAYS) {
    return { ok: false, message: `「取引があった日」と「数える日」は ${MAX_SHIFT_DAYS} 日以内にしてください。` };
  }

  const timezone = await getShopTimezoneForDaily(admin, shopId);
  const fromRange = getDayRangeInUtc(fromDate, timezone);
  const inFromDay = (iso?: string) => {
    if (!iso) return false;
    const t = new Date(iso).getTime();
    return t >= fromRange.startUtc.getTime() && t <= fromRange.endUtc.getTime();
  };

  // 全部の注文を確かめてから、まとめて登録する（1 件でもだめなら何も登録しない）
  const found: FoundOrder[] = [];
  for (const name of names) {
    let order: FoundOrder | null;
    try {
      order = await findOrderByName(admin, name);
    } catch (err) {
      console.warn(`[settlement-date-shift] order lookup failed shop=${shopId}: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, message: `${name} を Shopify から読めませんでした。少し待ってからもう一度登録してください。` };
    }
    if (!order) return { ok: false, message: `${name} の注文が見つかりません。注文番号を確かめてください。` };
    if (!order.retailLocation?.id) {
      return { ok: false, message: `${order.name} は POS の注文ではないため（ロケーションがありません）、登録できません。` };
    }
    if (!orderHasActivityOnDay(order, inFromDay)) {
      return { ok: false, message: `${order.name} には ${fromDate} の決済・返金がありません。「取引があった日」を確かめてください。` };
    }
    const dup = await prisma.settlementDateShift.findFirst({
      where: { shopId, orderId: order.id, fromDate, status: "active" },
      select: { toDate: true },
    });
    if (dup) {
      return { ok: false, message: `${order.name} の ${fromDate} の取引は、もう ${dup.toDate} に数える登録があります。` };
    }
    found.push(order);
  }

  const note = input.note.trim().slice(0, 200) || null;
  await prisma.$transaction(
    found.map((o) =>
      prisma.settlementDateShift.create({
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
      }),
    ),
  );

  const confirmedDays = await refreshAndFindConfirmed(admin, shopId, found.map((o) => o.retailLocation!.id), [fromDate, toDate]);
  return {
    ok: true,
    message: `${found.map((o) => o.name).join("・")} の ${fromDate} の取引を ${toDate} に数えるよう登録しました。`,
    confirmedDays,
  };
}

export async function voidSettlementDateShift(
  admin: AdminClient,
  shopId: string,
  id: string,
  by: string,
): Promise<RegisterResult> {
  const row = await prisma.settlementDateShift.findFirst({ where: { id, shopId } });
  if (!row) return { ok: false, message: "登録が見つかりません。画面を再読み込みしてください。" };
  if (row.status !== "active") return { ok: false, message: "この登録はもう取り消してあります。" };
  await prisma.settlementDateShift.update({
    where: { id: row.id },
    data: { status: "voided", voidedAt: new Date(), voidedBy: by },
  });
  const confirmedDays = await refreshAndFindConfirmed(admin, shopId, [row.locationId], [row.fromDate, row.toDate]);
  return {
    ok: true,
    message: `${row.orderName ?? "注文"} の登録を取り消しました。${row.fromDate} の取引は ${row.fromDate} に数えます。`,
    confirmedDays,
  };
}

/** 売上サマリーの日次の数を直し、精算をもう確定している日を返す */
async function refreshAndFindConfirmed(
  admin: AdminClient,
  shopId: string,
  locationIds: string[],
  dates: string[],
): Promise<{ locationId: string; date: string }[]> {
  const out: { locationId: string; date: string }[] = [];
  for (const locationId of new Set(locationIds)) {
    for (const date of new Set(dates)) {
      await refreshDailySummaryForAdjustment(admin, shopId, locationId, date);
      if (await isSettlementConfirmedFor(shopId, locationId, date)) out.push({ locationId, date });
    }
  }
  return out;
}
