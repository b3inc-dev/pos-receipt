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
import {
  adminGraphqlWithRetry,
  type AdminGraphqlClient,
} from "../lib/shopifyGraphqlThrottle.server";
import { getAppSetting, setAppSetting } from "../utils/appSettings.server";
import {
  buildDateShiftMetafieldDoc,
  DATE_SHIFT_METAFIELD_KEY,
  DATE_SHIFT_METAFIELD_NAMESPACE,
} from "./settlementDateShiftPure.server";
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

  // 精算・売上サマリーの数を先に直す（注文への記録は混むと時間がかかるので、そのあとに書く）
  const refreshed = await refreshAndFindConfirmed(
    admin,
    shopId,
    found.map((o) => o.retailLocation!.id),
    [fromDate, toDate],
  );
  const failedWrites: string[] = [];
  for (const o of found) {
    if ((await syncSettlementDateShiftMetafield(admin, shopId, o.id)) === false)
      failedWrites.push(o.name);
  }
  return {
    ok: true,
    message: `${found.map((o) => o.name).join("・")} の ${fromDate} の取引を ${toDate} に数えるよう登録しました。${metafieldWarning(failedWrites)}`,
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
    // 取り消しのあと注文に書き直すまでは「まだ書いていない」にする
    data: {
      status: "voided",
      voidedAt: new Date(),
      voidedBy: by,
      metafieldSyncedAt: null,
    },
  });
  const refreshed = await refreshAndFindConfirmed(
    admin,
    shopId,
    [row.locationId],
    [row.fromDate, row.toDate],
  );
  const written = await syncSettlementDateShiftMetafield(
    admin,
    shopId,
    row.orderId,
  );
  // オフのあいだの取り消し: 前に注文へ書いてあれば、注文には「有効」のまま残る
  const staleOnOrder =
    written === null && row.metafieldSyncedAt != null
      ? " 注文への記録がオフのため、注文には「有効」のまま残っています。オンに戻して「まだ書いていない注文を書く」を押すと直ります。"
      : "";
  return {
    ok: true,
    message: `${row.orderName ?? "注文"} の登録を取り消しました。${row.fromDate} の取引は ${row.fromDate} に数えます。${metafieldWarning(written === false ? [row.orderName ?? "注文"] : [])}${staleOnOrder}`,
    ...refreshed,
  };
}

const DATE_SHIFT_METAFIELDS_SET = `#graphql
  mutation SettlementDateShiftSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { key namespace }
      userErrors { field message code }
    }
  }
`;

const DATE_SHIFT_SYNC_MAX_ATTEMPTS = 3;

async function writeDateShiftDoc(
  admin: AdminClient,
  orderId: string,
  doc: ReturnType<typeof buildDateShiftMetafieldDoc>,
): Promise<void> {
  const json = await adminGraphqlWithRetry<{
    errors?: { message: string }[];
    data?: { metafieldsSet?: { userErrors?: { message: string }[] } };
  }>(
    admin as unknown as AdminGraphqlClient,
    DATE_SHIFT_METAFIELDS_SET,
    {
      variables: {
        metafields: [
          {
            ownerId: orderId,
            namespace: DATE_SHIFT_METAFIELD_NAMESPACE,
            key: DATE_SHIFT_METAFIELD_KEY,
            type: "json",
            value: JSON.stringify(doc),
          },
        ],
      },
    },
    "settlementDateShiftSet",
  );
  const errs = [
    ...(json.errors ?? []).map((e) => e.message),
    ...(json.data?.metafieldsSet?.userErrors ?? []).map((e) => e.message),
  ];
  if (errs.length > 0) throw new Error(errs.join("; "));
}

/**
 * 注文メタフィールド pos.settlement_date_shifts を、その注文の登録（有効・取り消し済みの全部）から書き直す。
 * ほかのシステム（ciara-system など）が同じ日に数えるため。仕様は docs/SETTLEMENT_DATE_SHIFT_METAFIELD.md。
 * 特殊返金設定「注文への記録」がオンの店だけ書く（オフは null）。失敗しても登録は取り消さず false を返す。
 */
export async function syncSettlementDateShiftMetafield(
  admin: AdminClient,
  shopId: string,
  orderId: string,
): Promise<boolean | null> {
  const orderWhere = { shopId, orderId };
  try {
    if (!(await isDateShiftMetafieldEnabled(shopId))) return null;
    const loadDoc = async () =>
      buildDateShiftMetafieldDoc(
        await prisma.settlementDateShift.findMany({
          where: { shopId, orderId },
          select: {
            id: true,
            fromDate: true,
            toDate: true,
            locationId: true,
            status: true,
            createdAt: true,
            voidedAt: true,
          },
        }),
      );
    // 同じ注文の登録と取り消しが同時に走ると、先に読んだ側の古い中身があとから書かれることがある。
    // 書いたあと DB から作り直して比べ、変わっていれば書き直す（pos.adjustments と同じやり方）
    let doc = await loadDoc();
    for (let attempt = 1; ; attempt++) {
      await writeDateShiftDoc(admin, orderId, doc);
      const after = await loadDoc();
      if (JSON.stringify(after.entries) === JSON.stringify(doc.entries)) break;
      if (attempt >= DATE_SHIFT_SYNC_MAX_ATTEMPTS)
        throw new Error(
          "同じ注文への登録が続いたため、注文の記録を最新にできませんでした",
        );
      doc = after;
    }
    await prisma.settlementDateShift.updateMany({
      where: orderWhere,
      data: { metafieldSyncedAt: new Date(), metafieldSyncError: null },
    });
    return true;
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(
      0,
      500,
    );
    console.warn(
      `[settlement-date-shift] metafield write failed shop=${shopId} order=${orderId}: ${message}`,
    );
    try {
      await prisma.settlementDateShift.updateMany({
        where: orderWhere,
        data: { metafieldSyncedAt: null, metafieldSyncError: message },
      });
    } catch {
      // 記録に失敗しても登録は取り消さない
    }
    return false;
  }
}

// ── 注文への記録のスイッチ（打ち直しの日付だけの専用。初めはオフ） ─────────────────
export const DATE_SHIFT_SETTINGS_KEY = "settlement_date_shift_settings_v1";

type DateShiftSettings = {
  writeOrderMetafield?: boolean;
  /** 最後に切りかえた時刻（ISO）と人（T さんの決定 2026-12-15「だれがいつ切りかえたかを残す」） */
  changedAt?: string;
  changedBy?: string;
};

export async function isDateShiftMetafieldEnabled(
  shopId: string,
): Promise<boolean> {
  return (await getDateShiftMetafieldSetting(shopId)).on;
}

/** スイッチの今の値と、最後に切りかえた人・時刻 */
export async function getDateShiftMetafieldSetting(shopId: string): Promise<{
  on: boolean;
  changedAt: string | null;
  changedBy: string | null;
}> {
  const raw = await getAppSetting<DateShiftSettings>(
    shopId,
    DATE_SHIFT_SETTINGS_KEY,
  );
  return {
    on: raw?.writeOrderMetafield === true,
    changedAt: typeof raw?.changedAt === "string" ? raw.changedAt : null,
    changedBy: typeof raw?.changedBy === "string" ? raw.changedBy : null,
  };
}

export async function setDateShiftMetafieldEnabled(
  shopId: string,
  on: boolean,
  by: string,
  now: Date = new Date(),
): Promise<void> {
  const value: DateShiftSettings = {
    writeOrderMetafield: on,
    changedAt: now.toISOString(),
    changedBy: by.slice(0, 100),
  };
  await setAppSetting(shopId, DATE_SHIFT_SETTINGS_KEY, value);
  // 前の切りかえも追えるよう、サーバーの記録にも残す（設定に残るのは最後の 1 回）
  console.info(
    `[settlement-date-shift] order record switch ${on ? "on" : "off"} shop=${shopId} at=${value.changedAt}`,
  );
}

/** まだ注文に書いていない（書けなかった・取り消しのあと書き直していない）登録がある注文の数 */
export async function countDateShiftOrdersNotWritten(
  shopId: string,
): Promise<number> {
  const rows = await prisma.settlementDateShift.findMany({
    where: {
      shopId,
      OR: [{ metafieldSyncedAt: null }, { metafieldSyncError: { not: null } }],
    },
    select: { orderId: true },
    distinct: ["orderId"],
  });
  return rows.length;
}

/** 1 回に書く注文の数（Shopify の混雑を避ける） */
const BACKFILL_BATCH = 20;

/**
 * まだ注文に書いていない登録を書く（スイッチをオンにする前の登録・書けなかった登録）。1 回に 20 件まで。
 */
export async function backfillDateShiftMetafields(
  admin: AdminClient,
  shopId: string,
): Promise<RegisterResult> {
  if (!(await isDateShiftMetafieldEnabled(shopId))) {
    return {
      ok: false,
      message: "注文への記録がオフです。先に「オンにする」を押してください。",
    };
  }
  const rows = await prisma.settlementDateShift.findMany({
    where: {
      shopId,
      OR: [{ metafieldSyncedAt: null }, { metafieldSyncError: { not: null } }],
    },
    select: { orderId: true, orderName: true },
    distinct: ["orderId"],
    orderBy: { orderId: "asc" },
    take: BACKFILL_BATCH,
  });
  if (rows.length === 0)
    return {
      ok: true,
      message: "まだ書いていない注文はありません。",
      confirmedDays: [],
      summaryFailedDays: [],
    };
  const failed: string[] = [];
  for (const r of rows) {
    if (
      (await syncSettlementDateShiftMetafield(admin, shopId, r.orderId)) !==
      true
    )
      failed.push(r.orderName ?? "注文");
  }
  const left = await countDateShiftOrdersNotWritten(shopId);
  const done = rows.length - failed.length;
  return {
    ok: true,
    message:
      `${done} 件の注文に書きました。` +
      (failed.length > 0
        ? ` ${failed.join("・")} は書けませんでした（もう一度押すと書き直します）。`
        : "") +
      (left > 0 ? ` 残り ${left} 件です。もう一度押してください。` : ""),
    confirmedDays: [],
    summaryFailedDays: [],
  };
}

/** 注文の記録に書けなかった注文があれば、成功の文に足す一文 */
function metafieldWarning(failedNames: string[]): string {
  return failedNames.length > 0
    ? ` ただし ${failedNames.join("・")} は注文の記録に書けませんでした（この画面と精算の数は直っています）。この画面の「まだ書いていない注文を書く」で書き直せます。`
    : "";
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
