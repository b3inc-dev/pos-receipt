/**
 * 売上サマリー orders/updated 用キュー（pg-boss / PostgreSQL のみ・Redis 不要）
 *
 * - SALES_SUMMARY_WEBHOOK_QUEUE=0 または false で無効 → Webhook は従来どおり同期処理
 * - SALES_SUMMARY_WEBHOOK_DEBOUNCE_SECONDS=8 で同一ショップの連続 Webhook をまとめられる
 */
import prisma from "../db.server";
import { syncRefundAggregationFromWebhookPayload } from "./refundAggregation.server";
import { syncRefundAggregationForQueuedWebhook } from "./refundAggregationWebhookSync.server";
import PgBoss from "pg-boss";
import { executeSalesSummaryOrderWebhookJob } from "./salesSummaryWebhookRefresh.server";
import { backgroundRefreshNeedsRetry } from "./salesSummaryBackgroundSlice.server";
import { SalesSummaryRecomputeCoalescer } from "./salesSummaryRecomputeCoalescer";

/** 同じ店・同じ日の数え直しをまとめる（プロセスに 1 つ） */
const recomputeCoalescer = new SalesSummaryRecomputeCoalescer();

export const SALES_SUMMARY_WEBHOOK_QUEUE_NAME = "pos-receipt-sales-summary-orders-updated";

/**
 * 注文ごとにすぐ要る処理（会計前・返金前の自動の反映と、返金計上店 gid の書き込み）だけのキュー。
 * 売上サマリーの数え直し（重い・1 件ずつ）とは別に動かし、数え直しが詰まっても待たせない（2026-12-31）。
 */
export const ORDER_FAST_SYNC_QUEUE_NAME = "pos-receipt-order-fast-sync";

/**
 * fastSyncQueued: true のジョブは、自動の反映と gid を速いキューで済ませている。
 * 無いジョブ（この直しより前に積まれたもの・速いキューに積めなかったもの）は、今までどおり数え直しのキューで行う。
 */
type JobData = { shopDomain: string; payload: unknown; fastSyncQueued?: boolean };
type FastJobData = { shopDomain: string; payload: unknown };

/** 会計前・返金前の自動の反映 → 返金計上店 gid の書き込み。どちらも失敗はログだけ */
async function runOrderFastSync(
  admin: Parameters<typeof syncRefundAggregationFromWebhookPayload>[0],
  shopId: string,
  shopDomain: string,
  payload: unknown,
  opts: { skipRefundAggregation?: boolean } = {},
): Promise<void> {
  try {
    const { runOrderAutoAdjustmentsFromWebhook } = await import("./orderAutoAdjustments.server");
    await runOrderAutoAdjustmentsFromWebhook(admin, shopId, shopDomain, payload);
  } catch (e) {
    console.warn(`[pg-boss] order auto adjustments failed shop=${shopDomain}`, e);
  }
  if (opts.skipRefundAggregation) return;
  await syncRefundAggregationForQueuedWebhook(
    syncRefundAggregationFromWebhookPayload,
    admin,
    shopId,
    shopDomain,
    payload,
  );
}

let bossStartPromise: Promise<PgBoss | null> | null = null;

function queueDisabledByEnv(): boolean {
  return process.env.SALES_SUMMARY_WEBHOOK_QUEUE === "0" || process.env.SALES_SUMMARY_WEBHOOK_QUEUE === "false";
}

function hasDatabaseUrl(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

async function startBossAndWorker(): Promise<PgBoss | null> {
  if (queueDisabledByEnv() || !hasDatabaseUrl()) return null;

  const boss = new PgBoss({
    connectionString: process.env.DATABASE_URL,
    application_name: "pos-receipt-pgboss",
  });

  boss.on("error", (err: Error) => {
    console.error("[pg-boss]", err);
  });

  await boss.start();

  await boss.createQueue(SALES_SUMMARY_WEBHOOK_QUEUE_NAME, {
    retryLimit: 5,
    retryDelay: 45,
    retryBackoff: true,
  }).catch(() => {
    /* キューが既にある */
  });

  await boss.createQueue(ORDER_FAST_SYNC_QUEUE_NAME, {
    retryLimit: 3,
    retryDelay: 30,
    retryBackoff: true,
  }).catch(() => {
    /* キューが既にある */
  });

  // 速いキュー: 数え直しのキューとは別のワーカーで、1 件ずつ処理する。
  // 同じ注文の知らせが続けて来ても、商品券・返金の予約の自動の反映が重ならないよう並べない
  // （1 件数秒なので、1 時間に千件以上進む見込み）。
  await boss.work(
    ORDER_FAST_SYNC_QUEUE_NAME,
    { pollingIntervalSeconds: 1, batchSize: 1 },
    async (jobs) => {
      const { unauthenticated } = await import("../shopify.server");
      for (const job of jobs) {
        const { shopDomain, payload } = job.data as FastJobData;
        const { admin } = await unauthenticated.admin(shopDomain);
        const dbShop = await prisma.shop.findFirst({ where: { shopDomain } });
        if (!dbShop) {
          console.warn(`[pg-boss] order fast sync: unknown shop ${shopDomain}`);
          continue;
        }
        const disabled = process.env.SALES_SUMMARY_WEBHOOK_REFRESH_DISABLED;
        // 売上サマリーを止めているときは、今までどおり gid は書かない（自動の反映だけ）
        await runOrderFastSync(admin, dbShop.id, shopDomain, payload, {
          skipRefundAggregation: disabled === "1" || disabled === "true",
        });
      }
    },
  );

  await boss.work(
    SALES_SUMMARY_WEBHOOK_QUEUE_NAME,
    { pollingIntervalSeconds: 2, includeMetadata: true },
    async (jobs) => {
      const { unauthenticated } = await import("../shopify.server");
      for (const job of jobs) {
        const { shopDomain, payload } = job.data as JobData;
        try {
          const { admin } = await unauthenticated.admin(shopDomain);
          const dbShop = await prisma.shop.findFirst({ where: { shopDomain } });
          if (!dbShop) {
            console.warn(`[pg-boss] sales-summary: unknown shop ${shopDomain}`);
            continue;
          }
          const disabled = process.env.SALES_SUMMARY_WEBHOOK_REFRESH_DISABLED;
          const summaryDisabled = disabled === "1" || disabled === "true";

          // 速いキューに積めなかったジョブ（この直しより前に積まれたものを含む）だけ、ここで
          // 会計前の商品券・返金の予約の自動の調整と、返金計上店（pos.refund_aggregation_location_gid）の書き込みを行う。
          // 売上サマリーの再計算より先に行い、再計算が失敗・再試行になっても書かれるようにする。失敗はログのみ。
          if (!(job.data as JobData).fastSyncQueued) {
            await runOrderFastSync(admin, dbShop.id, shopDomain, payload, {
              skipRefundAggregation: summaryDisabled,
            });
          }

          if (summaryDisabled) continue;

          // 積まれたあとに同じ日の数え直しが始まって成功していれば、その日は飛ばす
          const enqueuedAt = job.createdOn instanceof Date ? job.createdOn : null;
          const startedAt = new Date();
          const { targetDates, errors, skipped } = await executeSalesSummaryOrderWebhookJob(
            admin,
            dbShop.id,
            payload,
            {
              filterDates: (dates) =>
                recomputeCoalescer.datesNeedingRecompute(dbShop.id, dates, enqueuedAt),
            },
          );
          if (skipped) {
            console.log(
              `[pg-boss] sales-summary skipped (already recounted) shop=${shopDomain}`,
            );
            continue;
          }
          if (backgroundRefreshNeedsRetry(errors)) {
            console.warn(
              `[pg-boss] sales-summary partial shop=${shopDomain} dates=${targetDates.join(",")}`,
              errors.slice(0, 6),
            );
            throw new Error("sales-summary background incomplete");
          } else {
            recomputeCoalescer.markRecomputed(dbShop.id, targetDates, startedAt);
            console.log(
              `[pg-boss] sales-summary ok shop=${shopDomain} dates=${targetDates.join(",")}`,
            );
          }
        } catch (e) {
          console.error(`[pg-boss] sales-summary job failed shop=${shopDomain}`, e);
          throw e;
        }
      }
    },
  );

  // 返金処理中のまま数分たった特殊返金の見回り（5 分ごと）。失敗しても売上サマリーのキューは動かす
  try {
    const { registerSpecialRefundAutoResolveSweep } = await import(
      "./specialRefundAutoResolveQueue.server"
    );
    await registerSpecialRefundAutoResolveSweep(boss);
  } catch (e) {
    console.error("[pg-boss] special-refund auto-resolve schedule failed:", e);
  }

  const stop = () => {
    void boss.stop({ timeout: 20000 }).catch(() => {});
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);

  return boss;
}

/**
 * ワーカー起動（1 プロセス 1 回）。DATABASE_URL が無い・キューOFFのときは null。
 */
export async function ensureSalesSummaryWebhookWorker(): Promise<PgBoss | null> {
  if (queueDisabledByEnv() || !hasDatabaseUrl()) return null;

  if (!bossStartPromise) {
    bossStartPromise = startBossAndWorker().catch((e) => {
      console.error("[pg-boss] start failed:", e);
      return null;
    });
  }
  return bossStartPromise;
}

/**
 * ジョブを積む。キューが使えなければ false（呼び出し側で同期フォールバック）。
 */
export async function enqueueSalesSummaryOrdersUpdatedJob(
  shopDomain: string,
  payload: unknown,
): Promise<boolean> {
  const boss = await ensureSalesSummaryWebhookWorker();
  if (!boss) return false;

  // 先に速いキューへ積む（会計前・返金前の自動の反映と gid は、数え直しの順番待ちに並ばせない）
  let fastSyncQueued = false;
  try {
    const fastData: FastJobData = { shopDomain, payload };
    const id = await boss.send(ORDER_FAST_SYNC_QUEUE_NAME, fastData, { retryLimit: 3, retryBackoff: true });
    fastSyncQueued = Boolean(id);
  } catch (e) {
    console.warn(`[pg-boss] order fast sync enqueue failed shop=${shopDomain}`, e);
  }

  const data: JobData = { shopDomain, payload, fastSyncQueued };
  const opts = { retryLimit: 5, retryBackoff: true };

  const debounceSec = Number(process.env.SALES_SUMMARY_WEBHOOK_DEBOUNCE_SECONDS);
  if (Number.isFinite(debounceSec) && debounceSec > 0) {
    await boss.sendDebounced(SALES_SUMMARY_WEBHOOK_QUEUE_NAME, data, opts, debounceSec, shopDomain);
  } else {
    await boss.send(SALES_SUMMARY_WEBHOOK_QUEUE_NAME, data, opts);
  }
  return true;
}
