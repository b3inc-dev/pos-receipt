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

type JobData = { shopDomain: string; payload: unknown };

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

  await boss.work(
    SALES_SUMMARY_WEBHOOK_QUEUE_NAME,
    { teamSize: 2, pollingIntervalSeconds: 2, includeMetadata: true },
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
          // 会計前の商品券・返金の予約の自動の調整（失敗はログだけ。docs/VOUCHER_CART_ENTRY.md）
          try {
            const { runOrderAutoAdjustmentsFromWebhook } = await import("./orderAutoAdjustments.server");
            await runOrderAutoAdjustmentsFromWebhook(admin, dbShop.id, shopDomain, payload);
          } catch (e) {
            console.warn(`[pg-boss] order auto adjustments failed shop=${shopDomain}`, e);
          }

          const disabled = process.env.SALES_SUMMARY_WEBHOOK_REFRESH_DISABLED;
          if (disabled === "1" || disabled === "true") continue;

          // 同期経路と同じく返金計上店（pos.refund_aggregation_location_gid）を書く。
          // 売上サマリーの再計算より先に行い、再計算が失敗・再試行になっても書かれるようにする。
          // 失敗はログのみ（ジョブは失敗にしない）。
          await syncRefundAggregationForQueuedWebhook(
            syncRefundAggregationFromWebhookPayload,
            admin,
            dbShop.id,
            shopDomain,
            payload,
          );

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

  const data: JobData = { shopDomain, payload };
  const opts = { retryLimit: 5, retryBackoff: true };

  const debounceSec = Number(process.env.SALES_SUMMARY_WEBHOOK_DEBOUNCE_SECONDS);
  if (Number.isFinite(debounceSec) && debounceSec > 0) {
    await boss.sendDebounced(SALES_SUMMARY_WEBHOOK_QUEUE_NAME, data, opts, debounceSec, shopDomain);
  } else {
    await boss.send(SALES_SUMMARY_WEBHOOK_QUEUE_NAME, data, opts);
  }
  return true;
}
