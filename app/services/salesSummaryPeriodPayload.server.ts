/**
 * 期間売上サマリーの JSON ペイロード（POS の /api/sales-summary/period と共用）
 */
import prisma from "../db.server";
import { computeAndCacheDailySummary } from "./salesSummaryEngine.server";
import { autoDiscoverChannels, computeAndCacheChannelDailySummary, getEnabledSalesChannels } from "./salesChannelEngine.server";
import {
  getAppSetting,
  SALES_SUMMARY_SETTINGS_KEY,
  mergeAndNormalizeSalesSummarySettings,
  type SalesSummarySettings,
} from "../utils/appSettings.server";
import {
  buildLocationDayCacheSet,
  clearSalesSummaryComputeFailed,
  computeFailureReason,
  getSalesSummaryPeriodMaxComputes,
  isSalesSummaryComputeRecentlyFailed,
  isSalesSummaryFillQueueUsable,
  markSalesSummaryComputeFailed,
  markSalesSummaryFillQueueUnavailable,
  needsLocationDayCompute,
} from "../utils/salesSummaryPeriodCache.server";
import {
  sumChannelBudgetsForPeriodBatch,
  sumLocationBudgetsForPeriodBatch,
} from "../utils/salesSummaryBudgetFromDb.server";
import { sumOptionalBudgetColumn } from "../utils/salesSummaryTotals";
import {
  getShopTimezoneForDaily,
  getCalendarDateStringInTimeZone,
  addCalendarDaysToIsoDate,
} from "../utils/shopTimezone.server";
import {
  tryLoadPeriodAggregatesFromRollup,
  syncRollupsMatchingPeriodRequest,
} from "./salesSummaryPeriodRollup.server";
import { getInFlight, shareSalesSummaryCompute } from "../utils/salesSummaryLoadShare.server";
import type { Shop } from "@prisma/client";

type SalesSummaryLocationRow = Awaited<ReturnType<typeof prisma.location.findMany>>[number];

function expandLocationIdsForCacheQuery(targetLocations: SalesSummaryLocationRow[]): string[] {
  const s = new Set<string>();
  for (const l of targetLocations) {
    const g = l.shopifyLocationGid;
    const raw = g.replace("gid://shopify/Location/", "");
    s.add(g);
    if (raw) s.add(raw);
  }
  return [...s];
}

function resolveCanonicalLocationGid(
  targetLocations: SalesSummaryLocationRow[],
  rowLocationId: string,
): string | null {
  for (const l of targetLocations) {
    const g = l.shopifyLocationGid;
    const raw = g.replace("gid://shopify/Location/", "");
    if (rowLocationId === g || rowLocationId === raw) return g;
  }
  return null;
}

type PeriodAdmin = Parameters<typeof computeAndCacheDailySummary>[0];

export type PendingLocation = { locationId: string; locationName: string; days: number };

export type PeriodSalesSummaryPayload = {
  rows: unknown[];
  channelRows: unknown[];
  totals: Record<string, unknown>;
  dateFrom: string | null;
  dateTo: string | null;
  displayOptions: ReturnType<typeof mergeAndNormalizeSalesSummarySettings>;
  periodCachePartial: boolean;
  pendingComputeEstimate: number;
  /** 数えきれず裏で数えている店と、その日数（POS の「取り込み中」の案内用） */
  pendingLocations?: PendingLocation[];
  /** そのうち数えるのに失敗した「店×日」の数 */
  pendingFailedCount?: number;
  /** 数えきれなかった販売チャネル×日（保存が無いもの）の数 */
  pendingChannelCount?: number;
  /** 今日の分で数え直せず保存の数字を使った店・チャネルがあるとき、そのいちばん古い保存の時刻（ISO） */
  staleTodayAsOf?: string;
  /** cachedOnly のときだけ付く。false = 保存済みが足りず rows は空（画面は数え直しを待つ） */
  cacheComplete?: boolean;
};

export type BuildPeriodSalesSummaryOptions = {
  dateFrom: string | null;
  dateTo: string | null;
  budgetDateTo?: string | null;
  progressAsOfDate?: string | null;
  locationIdsParam?: string[];
  /** POS の 1 回の読み込みを表す ID（日次 API と「今日」の計算を共有する）。未指定なら共有しない */
  loadId?: string | null;
  /** true のときチャネル行を数えない（POS の個店表示はチャネル行も合計も出さない） */
  skipChannels?: boolean;
  /**
   * true のとき Shopify で数え直さず、保存済みの日次集計（今日の分も）だけで合計する。
   * POS の全店表示で「○時○分時点」の月実績を先に出すため。足りない日があれば cacheComplete=false。
   */
  cachedOnly?: boolean;
  /**
   * このリクエストの中で数えてよい時間（ミリ秒。0 や未指定は制限なし＝今まで通り）。
   * 超えた「店×日」は数えずに返し、backgroundShopDomain があれば裏のキューに積む。
   */
  computeTimeBudgetMs?: number;
  /** 画面が閉じられた（リクエストが切れた）ら、新しく数え始めない */
  signal?: AbortSignal;
  /** 数えきれなかった分を裏で数えるときのショップのドメイン */
  backgroundShopDomain?: string;
};

export async function buildPeriodSalesSummaryPayload(
  admin: PeriodAdmin,
  shop: Pick<Shop, "id">,
  options: BuildPeriodSalesSummaryOptions,
): Promise<PeriodSalesSummaryPayload> {
  const dateFrom = options.dateFrom;
  const dateTo = options.dateTo;
  const budgetDateToParam = options.budgetDateTo ?? null;
  const progressAsOfParam = options.progressAsOfDate ?? null;
  const locationIdsParam = options.locationIdsParam ?? [];
  const loadId = options.loadId ?? null;
  const skipChannels = options.skipChannels === true;
  const cachedOnly = options.cachedOnly === true;

  const settings = await getAppSetting<Partial<SalesSummarySettings>>(shop.id, SALES_SUMMARY_SETTINGS_KEY);
  const merged = mergeAndNormalizeSalesSummarySettings(settings ?? undefined);

  const empty = (): PeriodSalesSummaryPayload => ({
    rows: [],
    channelRows: [],
    totals: {},
    dateFrom,
    dateTo,
    displayOptions: merged,
    periodCachePartial: false,
    pendingComputeEstimate: 0,
  });

  if (!merged.salesSummaryEnabled) {
    return empty();
  }

  let allLocations: SalesSummaryLocationRow[] = await prisma.location.findMany({
    where: { shopId: shop.id, salesSummaryEnabled: true },
    // 管理画面の店舗一覧で決めた表示順（小さいほど上）で POS にも並べる
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
  });

  if (allLocations.length === 0) {
    const locRes = await admin.graphql(`#graphql
        query { locations(first: 50, includeLegacy: false) { nodes { id name isActive } } }
      `);
    const locJson = (await locRes.json()) as {
      data?: { locations?: { nodes?: { id: string; name: string; isActive: boolean }[] } };
    };
    const shopifyLocs = (locJson.data?.locations?.nodes ?? []).filter((l) => l.isActive);
    for (const loc of shopifyLocs) {
      await prisma.location.upsert({
        where: { shopId_shopifyLocationGid: { shopId: shop.id, shopifyLocationGid: loc.id } },
        update: { name: loc.name, salesSummaryEnabled: true },
        create: { shopId: shop.id, shopifyLocationGid: loc.id, name: loc.name, salesSummaryEnabled: true },
      });
    }
    allLocations = await prisma.location.findMany({
      where: { shopId: shop.id, salesSummaryEnabled: true },
      // 管理画面の店舗一覧で決めた表示順（小さいほど上）で POS にも並べる
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    });
  }

  const targetLocations: SalesSummaryLocationRow[] =
    locationIdsParam.length > 0
      ? allLocations.filter((l: SalesSummaryLocationRow) => {
          const lNum = l.shopifyLocationGid.replace("gid://shopify/Location/", "");
          if (!lNum) return false;
          return locationIdsParam.some((id) => {
            const idNum = id.replace("gid://shopify/Location/", "");
            return lNum === idNum;
          });
        })
      : allLocations;

  // 出す店は店舗設定（Location.salesSummaryEnabled）だけで決める。
  // 売上サマリー設定の「出す店」（visibleLocationIds）は読まない（T さん 2026-11-24 のカード）。

  const locationGids = targetLocations.map((l) => l.shopifyLocationGid);
  const locationIdsForQuery = expandLocationIdsForCacheQuery(targetLocations);

  if (locationGids.length === 0) {
    return empty();
  }

  if (!skipChannels && !cachedOnly) await autoDiscoverChannels(admin, shop.id);
  const enabledChannels = skipChannels ? [] : await getEnabledSalesChannels(shop.id);
  const shopIanaTz = await getShopTimezoneForDaily(admin, shop.id);
  const shopCalendarToday = getCalendarDateStringInTimeZone(new Date(), shopIanaTz);

  const useDbBudgetForPeriod = Boolean(dateFrom && dateTo);
  const budgetRangeTo =
    useDbBudgetForPeriod && budgetDateToParam && dateFrom && budgetDateToParam >= dateFrom
      ? budgetDateToParam
      : dateTo ?? "";
  let progressCutoff = shopCalendarToday;
  let progressPrevCutoff = addCalendarDaysToIsoDate(shopCalendarToday, -1);
  if (progressAsOfParam && /^\d{4}-\d{2}-\d{2}$/.test(progressAsOfParam)) {
    const capped = progressAsOfParam > shopCalendarToday ? shopCalendarToday : progressAsOfParam;
    progressCutoff = capped;
    progressPrevCutoff = addCalendarDaysToIsoDate(capped, -1);
  }

  let periodCachePartial = false;
  let pendingComputeEstimate = 0;
  let pendingLocations: PendingLocation[] = [];
  let pendingFailedCount = 0;
  let pendingChannelCount = 0;
  let staleTodayAsOf: string | null = null;

  if (dateFrom && dateTo) {
    const start = new Date(dateFrom + "T00:00:00Z").getTime();
    const end = new Date(dateTo + "T23:59:59Z").getTime();
    const days: string[] = [];
    for (let t = start; t <= end; t += 86400000) {
      days.push(new Date(t).toISOString().slice(0, 10));
    }
    const today = shopCalendarToday;

    const prefetchLocationCaches = await prisma.salesSummaryCacheDaily.findMany({
      where: {
        shopId: shop.id,
        locationId: { in: locationIdsForQuery },
        targetDate: { gte: dateFrom, lte: dateTo },
      },
      select: { locationId: true, targetDate: true, updatedAt: true },
    });
    const locationCacheSet = buildLocationDayCacheSet(
      prefetchLocationCaches,
      targetLocations,
      resolveCanonicalLocationGid,
    );

    const locationWork: Array<{ day: string; loc: SalesSummaryLocationRow }> = [];
    for (const day of days) {
      for (const loc of targetLocations) {
        if (cachedOnly) {
          // 保存済みだけで返すときは、今日の分も保存済みがあれば使う
          if (locationCacheSet.has(`${loc.shopifyLocationGid}|${day}`)) continue;
        } else if (!needsLocationDayCompute(day, loc.shopifyLocationGid, today, locationCacheSet)) continue;
        locationWork.push({ day, loc });
      }
    }
    // 裏で数えられるとき（POS）は、今日の分（日次と同じ読み込みで共有する）を先に、そのあと古い日から。
    // 時間を超えた残りは裏で数える。裏で数えられないときは今まで通り古い日から（過去の日を必ず進める）
    const canDefer =
      !cachedOnly && Boolean(options.backgroundShopDomain) && isSalesSummaryFillQueueUsable();
    locationWork.sort(
      (a, b) =>
        (canDefer ? Number(b.day >= today) - Number(a.day >= today) : 0) ||
        a.day.localeCompare(b.day) ||
        a.loc.name.localeCompare(b.loc.name),
    );

    const prefetchChannelCaches =
      enabledChannels.length === 0
        ? []
        : await prisma.salesChannelCacheDaily.findMany({
            where: {
              shopId: shop.id,
              channelId: { in: enabledChannels.map((c) => c.id) },
              targetDate: { gte: dateFrom, lte: dateTo },
            },
            select: { channelId: true, targetDate: true, updatedAt: true },
          });
    const channelCachePresence = new Set(
      prefetchChannelCaches.map((r) => `${r.channelId}|${r.targetDate}`),
    );

    type EnabledCh = (typeof enabledChannels)[number];
    const channelWork: Array<{ day: string; ch: EnabledCh }> = [];
    for (const day of days) {
      const shouldRecompute = day >= today && !cachedOnly;
      for (const ch of enabledChannels) {
        const hasCache = channelCachePresence.has(`${ch.id}|${day}`);
        if (!shouldRecompute && hasCache) continue;
        channelWork.push({ day, ch });
      }
    }
    channelWork.sort(
      (a, b) => a.day.localeCompare(b.day) || a.ch.displayName.localeCompare(b.ch.displayName),
    );

    if (cachedOnly && (locationWork.length > 0 || channelWork.length > 0)) {
      return { ...empty(), cacheComplete: false };
    }

    if (
      !cachedOnly &&
      locationWork.length === 0 &&
      channelWork.length === 0 &&
      useDbBudgetForPeriod &&
      budgetRangeTo
    ) {
      const fromRollup = await tryLoadPeriodAggregatesFromRollup({
        shopId: shop.id,
        dateFrom: dateFrom!,
        dateTo: dateTo!,
        budgetRangeTo,
        progressCutoff,
        progressPrevCutoff,
        locationGids: targetLocations.map((l) => l.shopifyLocationGid),
        locationNames: new Map(targetLocations.map((l) => [l.shopifyLocationGid, l.name])),
        channels: enabledChannels.map((c) => ({ id: c.id, displayName: c.displayName })),
      });
      if (fromRollup) {
        return {
          rows: fromRollup.rows,
          channelRows: fromRollup.channelRows,
          totals: fromRollup.totals,
          dateFrom,
          dateTo,
          displayOptions: merged,
          periodCachePartial: false,
          pendingComputeEstimate: 0,
        };
      }
    }

    const maxPeriod = getSalesSummaryPeriodMaxComputes();
    let budget = maxPeriod === 0 ? Number.MAX_SAFE_INTEGER : maxPeriod;
    // 時間で区切るのは、残りを裏で数えられるときだけ
    const timeBudgetMs = canDefer ? options.computeTimeBudgetMs ?? 0 : 0;
    const startedAt = Date.now();
    /** POS の待ち時間・中断・上限を超えたら、残りはこのリクエストでは新しく数え始めない */
    const outOfTime = () =>
      budget <= 0 ||
      options.signal?.aborted === true ||
      (timeBudgetMs > 0 && Date.now() - startedAt >= timeBudgetMs);

    /** 数えずに裏へ回した「店×日」（今日の分で保存があるものも、数え直しのために積む） */
    const deferred: Array<{ day: string; loc: SalesSummaryLocationRow }> = [];
    /** そのうち保存がまったく無い（数字が欠けている）もの。POS の「数え終わっていない」はこれだけ */
    const missing: Array<{ day: string; loc: SalesSummaryLocationRow; failed: boolean }> = [];
    /** 保存がある分を数え直せなかったときの、その保存の時刻（POS に「◯時◯分時点」と出す） */
    let staleOldest: Date | null = null;
    let staleFailedCount = 0;
    const locCacheAt = new Map<string, Date>();
    for (const r of prefetchLocationCaches as Array<{ locationId: string; targetDate: string; updatedAt?: Date }>) {
      const canon = resolveCanonicalLocationGid(targetLocations, r.locationId);
      if (canon && r.updatedAt) locCacheAt.set(`${canon}|${r.targetDate}`, new Date(r.updatedAt));
    }
    const chCacheAt = new Map<string, Date>();
    for (const r of prefetchChannelCaches as Array<{ channelId: string; targetDate: string; updatedAt?: Date }>) {
      if (r.updatedAt) chCacheAt.set(`${r.channelId}|${r.targetDate}`, new Date(r.updatedAt));
    }
    const noteStale = (at: Date | undefined, failed: boolean) => {
      if (failed) staleFailedCount += 1;
      if (at && (!staleOldest || at < staleOldest)) staleOldest = at;
    };

    type Task =
      | { kind: "loc"; day: string; loc: SalesSummaryLocationRow; hasCache: boolean }
      | { kind: "ch"; day: string; ch: EnabledCh; hasCache: boolean };
    const locTasks: Task[] = locationWork.map(({ day, loc }) => ({
      kind: "loc",
      day,
      loc,
      hasCache: locationCacheSet.has(`${loc.shopifyLocationGid}|${day}`),
    }));
    const chTasks: Task[] = channelWork.map(({ day, ch }) => ({
      kind: "ch",
      day,
      ch,
      hasCache: channelCachePresence.has(`${ch.id}|${day}`),
    }));
    // 裏で数えられるとき（POS）は、保存の無い分（店→チャネル）を先に、保存がある今日の分をあとに数える。
    // 忙しい時間に今日の数え直しだけで時間を使い切り、欠けた日がいつまでも埋まらないのを防ぐ。
    // そうでないときは今まで通り（店の分を古い日から、そのあとチャネル）
    const tasks: Task[] = canDefer
      ? [
          ...locTasks.filter((t) => !t.hasCache),
          ...chTasks.filter((t) => !t.hasCache),
          ...locTasks.filter((t) => t.hasCache),
          ...chTasks.filter((t) => t.hasCache),
        ]
      : [...locTasks, ...chTasks];

    let skippedCh = 0;
    for (const t of tasks) {
      if (t.kind === "loc") {
        const { day, loc } = t;
        const item = { day, loc };
        const key = `loc|${shop.id}|${loc.shopifyLocationGid}|${day}`;
        const defer = (failed: boolean) => {
          deferred.push(item);
          if (!t.hasCache) missing.push({ ...item, failed });
          else noteStale(locCacheAt.get(`${loc.shopifyLocationGid}|${day}`), failed);
        };
        // 少し前に失敗した「店×日」は、開くたびに数え直さない（裏で数え直す）
        if (isSalesSummaryComputeRecentlyFailed(key)) {
          defer(true);
          continue;
        }
        if (outOfTime()) {
          // 時間切れでも、ほかの読み込みが数えている途中の分は待って使う（もう走っているので増えない）
          const running = getInFlight(key);
          if (running && options.signal?.aborted !== true) {
            try {
              await running;
              continue;
            } catch {
              /* 下で裏に回す */
            }
          }
          defer(false);
          continue;
        }
        try {
          await shareSalesSummaryCompute(loadId, key, () =>
            computeAndCacheDailySummary(admin, shop.id, loc.shopifyLocationGid, loc.name, day),
          );
          clearSalesSummaryComputeFailed(key);
        } catch (e) {
          markSalesSummaryComputeFailed(key);
          defer(true);
          console.warn(
            `[sales-summary period] compute failed shop=${shop.id} location=${loc.shopifyLocationGid.replace("gid://shopify/Location/", "")} day=${day} reason=${computeFailureReason(e)}`,
          );
        }
        budget -= 1;
        continue;
      }

      const { day, ch, hasCache } = t;
      if (outOfTime()) {
        // 保存がある今日の分は保存の数字を使う。保存が無い分だけ「数え終わっていない」に数える
        if (!hasCache || !canDefer) skippedCh += 1;
        else noteStale(chCacheAt.get(`${ch.id}|${day}`), false);
        continue;
      }
      const key = `ch|${shop.id}|${ch.id}|${day}`;
      try {
        await shareSalesSummaryCompute(loadId, key, () =>
          computeAndCacheChannelDailySummary(
            admin,
            shop.id,
            ch.id,
            ch.displayName,
            ch.sourceNames,
            day,
          ),
        );
      } catch (e) {
        if (!hasCache) skippedCh += 1;
        else noteStale(chCacheAt.get(`${ch.id}|${day}`), true);
        console.warn(
          `[sales-summary period] channel compute failed shop=${shop.id} channel=${ch.id} day=${day} reason=${computeFailureReason(e)}`,
        );
      }
      budget -= 1;
    }
    // 裏で数えるとき（POS）は、保存が無い分だけを「数え終わっていない」に数える（今日の分は保存の数字で出す）。
    // そうでないとき（管理画面・公開リンク）は今まで通り、数えなかった分をすべて数える
    const skippedLoc = canDefer ? missing.length : deferred.length;

    // 数えきれなかった「店×日」は裏で数える（積めなければ、しばらくは古い日から数える形に戻す）
    if (deferred.length > 0 && canDefer && options.backgroundShopDomain) {
      const items = deferred.map(({ day, loc }) => ({
        locationGid: loc.shopifyLocationGid,
        locationName: loc.name,
        day,
      }));
      const shopDomain = options.backgroundShopDomain;
      void import("./salesSummaryFillQueue.server")
        .then(({ enqueueSalesSummaryFill }) => enqueueSalesSummaryFill(shopDomain, shop.id, items, { today }))
        .then((result) => {
          // 「もう待っているので積まなかった」は使えるまま。キューが起きない・送れないときだけ戻す
          if (!result.usable) markSalesSummaryFillQueueUnavailable();
        })
        .catch((e) => {
          markSalesSummaryFillQueueUnavailable();
          console.warn("[sales-summary period] background fill:", computeFailureReason(e));
        });
    }

    const byLoc = new Map<string, PendingLocation>();
    for (const { loc } of missing) {
      const cur = byLoc.get(loc.shopifyLocationGid) ?? {
        locationId: loc.shopifyLocationGid,
        locationName: loc.name,
        days: 0,
      };
      cur.days += 1;
      byLoc.set(loc.shopifyLocationGid, cur);
    }
    pendingLocations = [...byLoc.values()];
    pendingFailedCount = missing.filter((m) => m.failed).length;
    pendingChannelCount = skippedCh;
    pendingFailedCount += staleFailedCount;
    staleTodayAsOf = canDefer && staleOldest ? (staleOldest as Date).toISOString() : null;

    pendingComputeEstimate = skippedLoc + skippedCh;
    periodCachePartial = pendingComputeEstimate > 0;
  }

  const whereTargetDate: Record<string, string> = {};
  if (dateFrom) whereTargetDate.gte = dateFrom;
  if (dateTo) whereTargetDate.lte = dateTo;

  const dailyRows = await prisma.salesSummaryCacheDaily.findMany({
    where: {
      shopId: shop.id,
      locationId: { in: locationIdsForQuery },
      ...(Object.keys(whereTargetDate).length > 0 ? { targetDate: whereTargetDate } : {}),
    },
  });

  const today = shopCalendarToday;
  const yesterday = addCalendarDaysToIsoDate(shopCalendarToday, -1);

  const locNameMap = new Map(targetLocations.map((l) => [l.shopifyLocationGid, l.name]));

  const locationMap = new Map<
    string,
    {
      locationId: string;
      locationName: string;
      actualTotal: number;
      budgetTotal: number | null;
      orders: number;
      items: number;
      visitors: number | null;
      progressBudgetToday: number;
      progressBudgetPrev: number;
    }
  >();

  for (const row of dailyRows) {
    const canon = resolveCanonicalLocationGid(targetLocations, row.locationId);
    if (!canon) continue;
    if (!locationMap.has(canon)) {
      locationMap.set(canon, {
        locationId: canon,
        locationName: locNameMap.get(canon) ?? canon,
        actualTotal: 0,
        budgetTotal: null,
        orders: 0,
        items: 0,
        visitors: null,
        progressBudgetToday: 0,
        progressBudgetPrev: 0,
      });
    }
    const entry = locationMap.get(canon)!;
    entry.actualTotal += Number(row.actual);
    entry.orders += row.orders;
    entry.items += row.items;
    if (row.visitors !== null) {
      entry.visitors = (entry.visitors ?? 0) + row.visitors;
    }
    if (!useDbBudgetForPeriod && row.budget !== null) {
      entry.budgetTotal = (entry.budgetTotal ?? 0) + Number(row.budget);
      if (row.targetDate <= today) entry.progressBudgetToday += Number(row.budget);
      if (row.targetDate <= yesterday) entry.progressBudgetPrev += Number(row.budget);
    }
  }

  if (useDbBudgetForPeriod && dateFrom) {
    const periodBudgetByLoc = await sumLocationBudgetsForPeriodBatch(
      shop.id,
      targetLocations.map((l) => l.shopifyLocationGid),
      dateFrom,
      budgetRangeTo,
      progressCutoff,
      progressPrevCutoff,
    );
    for (const loc of targetLocations) {
      const entry = locationMap.get(loc.shopifyLocationGid);
      if (!entry) continue;
      const pb = periodBudgetByLoc.get(loc.shopifyLocationGid);
      if (!pb) continue;
      entry.budgetTotal = pb.budgetTotal;
      entry.progressBudgetToday = pb.progressBudgetToday;
      entry.progressBudgetPrev = pb.progressBudgetPrev;
    }
  }

  // 保存済みの日別行の順ではなく、店舗の表示順（targetLocations）で並べる
  const rows = targetLocations
    .map((loc) => locationMap.get(loc.shopifyLocationGid))
    .filter((entry): entry is NonNullable<typeof entry> => entry != null)
    .map((entry) => ({
    ...entry,
    achievementRate:
      entry.budgetTotal && entry.budgetTotal > 0 ? entry.actualTotal / entry.budgetTotal : null,
    progressRateToday:
      entry.progressBudgetToday > 0 ? entry.actualTotal / entry.progressBudgetToday : null,
    progressRatePrev:
      entry.progressBudgetPrev > 0 ? entry.actualTotal / entry.progressBudgetPrev : null,
    conv: entry.visitors !== null && entry.visitors > 0 ? entry.orders / entry.visitors : null,
    atv: entry.orders > 0 ? entry.actualTotal / entry.orders : null,
    setRate: entry.orders > 0 ? entry.items / entry.orders : null,
    unit: entry.items > 0 ? entry.actualTotal / entry.items : null,
  }));

  const channelRows = await (async () => {
    if (enabledChannels.length === 0 || !dateFrom || !dateTo) return [];

    const channelCaches = await prisma.salesChannelCacheDaily.findMany({
      where: {
        shopId: shop.id,
        channelId: { in: enabledChannels.map((c) => c.id) },
        targetDate: {
          ...(dateFrom ? { gte: dateFrom } : {}),
          ...(dateTo ? { lte: dateTo } : {}),
        },
      },
    });

    const channelMap = new Map<
      string,
      {
        channelId: string;
        channelName: string;
        actualTotal: number;
        budgetTotal: number | null;
        orders: number;
        items: number;
        progressBudgetToday: number;
        progressBudgetPrev: number;
      }
    >();
    for (const ch of enabledChannels) {
      channelMap.set(ch.id, {
        channelId: ch.id,
        channelName: ch.displayName,
        actualTotal: 0,
        budgetTotal: null,
        orders: 0,
        items: 0,
        progressBudgetToday: 0,
        progressBudgetPrev: 0,
      });
    }
    for (const c of channelCaches) {
      const entry = channelMap.get(c.channelId);
      if (!entry) continue;
      entry.actualTotal += Number(c.actual);
      entry.orders += c.orders;
      entry.items += c.items;
      if (!useDbBudgetForPeriod && c.budget !== null) {
        entry.budgetTotal = (entry.budgetTotal ?? 0) + Number(c.budget);
        if (c.targetDate <= today) entry.progressBudgetToday += Number(c.budget);
        if (c.targetDate <= yesterday) entry.progressBudgetPrev += Number(c.budget);
      }
    }

    if (useDbBudgetForPeriod && enabledChannels.length > 0) {
      const periodBudgetByChannel = await sumChannelBudgetsForPeriodBatch(
        shop.id,
        enabledChannels.map((c) => c.id),
        dateFrom!,
        budgetRangeTo,
        progressCutoff,
        progressPrevCutoff,
      );
      for (const ch of enabledChannels) {
        const entry = channelMap.get(ch.id);
        if (!entry) continue;
        const pb = periodBudgetByChannel.get(ch.id);
        if (!pb) continue;
        entry.budgetTotal = pb.budgetTotal;
        entry.progressBudgetToday = pb.progressBudgetToday;
        entry.progressBudgetPrev = pb.progressBudgetPrev;
      }
    }

    return Array.from(channelMap.values()).map((entry) => ({
      ...entry,
      achievementRate:
        entry.budgetTotal && entry.budgetTotal > 0 ? entry.actualTotal / entry.budgetTotal : null,
      progressRateToday:
        entry.progressBudgetToday > 0 ? entry.actualTotal / entry.progressBudgetToday : null,
      progressRatePrev:
        entry.progressBudgetPrev > 0 ? entry.actualTotal / entry.progressBudgetPrev : null,
    }));
  })();

  const storeOrders = rows.reduce((s, r) => s + r.orders, 0);
  const storeVisitors = rows.some((r) => r.visitors !== null)
    ? rows.reduce((s, r) => s + (r.visitors ?? 0), 0)
    : null;
  const totalActual =
    rows.reduce((s, r) => s + r.actualTotal, 0) + channelRows.reduce((s, r) => s + r.actualTotal, 0);
  const totalOrders =
    rows.reduce((s, r) => s + r.orders, 0) + channelRows.reduce((s, r) => s + r.orders, 0);
  const totalItems =
    rows.reduce((s, r) => s + r.items, 0) + channelRows.reduce((s, r) => s + r.items, 0);

  const grandForBudget = [...rows, ...channelRows];
  const budgetTotal = sumOptionalBudgetColumn(grandForBudget, "budgetTotal");

  const progressBudgetToday =
    rows.reduce((s, r) => s + Number(r.progressBudgetToday ?? 0), 0) +
    channelRows.reduce((s, r) => s + Number(r.progressBudgetToday ?? 0), 0);
  const progressBudgetPrev =
    rows.reduce((s, r) => s + Number(r.progressBudgetPrev ?? 0), 0) +
    channelRows.reduce((s, r) => s + Number(r.progressBudgetPrev ?? 0), 0);

  const totals = {
    actualTotal: totalActual,
    budgetTotal,
    progressBudgetToday,
    progressBudgetPrev,
    orders: totalOrders,
    items: totalItems,
    visitors: storeVisitors,
    conv: storeVisitors !== null && storeVisitors > 0 ? storeOrders / storeVisitors : null,
    atv: totalOrders > 0 ? totalActual / totalOrders : null,
    setRate: totalOrders > 0 ? totalItems / totalOrders : null,
    unit: totalItems > 0 ? totalActual / totalItems : null,
  };

  if (!cachedOnly && useDbBudgetForPeriod && dateFrom && dateTo && budgetRangeTo && !periodCachePartial) {
    void syncRollupsMatchingPeriodRequest(
      shop.id,
      dateFrom,
      dateTo,
      budgetRangeTo,
      progressCutoff,
      progressPrevCutoff,
      targetLocations.map((l) => ({ shopifyLocationGid: l.shopifyLocationGid, name: l.name })),
      enabledChannels.map((c) => ({ id: c.id, displayName: c.displayName })),
    ).catch((e) => console.warn("[sales-summary] rollup after period:", e));
  }

  return {
    rows,
    channelRows,
    totals,
    dateFrom,
    dateTo,
    displayOptions: merged,
    periodCachePartial,
    pendingComputeEstimate,
    ...(pendingLocations.length > 0 || pendingChannelCount > 0 || pendingFailedCount > 0
      ? { pendingLocations, pendingFailedCount, pendingChannelCount }
      : {}),
    ...(staleTodayAsOf ? { staleTodayAsOf } : {}),
    ...(cachedOnly ? { cacheComplete: true } : {}),
  };
}
