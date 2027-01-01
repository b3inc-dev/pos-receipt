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
 * 数え直しのジョブ。
 * - syncedAt があるジョブは、速いキューが自動の反映と gid を書き終えてから積んだもの（ISO 時刻・アプリの時計）。
 *   この時刻より後に始まって成功した同じ日の数え直しがあれば、その日は飛ばす。
 * - 無いジョブ（この直しより前に積まれたもの・速いキューに積めなかったもの）は、先に速いキューへ回す。
 *   回せなければ、ここで自動の反映と gid を書き、書き終えた時刻で比べる。
 */
type JobData = { shopDomain: string; payload: unknown; syncedAt?: string };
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

function isSummaryRefreshDisabled(): boolean {
  const disabled = process.env.SALES_SUMMARY_WEBHOOK_REFRESH_DISABLED;
  return disabled === "1" || disabled === "true";
}

const RECOUNT_JOB_OPTS = { retryLimit: 5, retryBackoff: true };

/** 数え直しのジョブを積む（SALES_SUMMARY_WEBHOOK_DEBOUNCE_SECONDS があれば店ごとにまとめる） */
async function sendRecountJob(boss: PgBoss, data: JobData): Promise<void> {
  const debounceSec = Number(process.env.SALES_SUMMARY_WEBHOOK_DEBOUNCE_SECONDS);
  if (Number.isFinite(debounceSec) && debounceSec > 0) {
    await boss.sendDebounced(SALES_SUMMARY_WEBHOOK_QUEUE_NAME, data, RECOUNT_JOB_OPTS, debounceSec, data.shopDomain);
  } else {
    await boss.send(SALES_SUMMARY_WEBHOOK_QUEUE_NAME, data, RECOUNT_JOB_OPTS);
  }
}

/** 速いキューに積む。積めたら true */
async function sendFastSyncJob(boss: PgBoss, data: FastJobData): Promise<boolean> {
  try {
    const id = await boss.send(ORDER_FAST_SYNC_QUEUE_NAME, data, { retryLimit: 3, retryBackoff: true });
    return Boolean(id);
  } catch (e) {
    console.warn(`[pg-boss] order fast sync enqueue failed shop=${data.shopDomain}`, e);
    return false;
  }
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
  // 書き終えてから数え直しのジョブを積む。数え直しは必ず gid・自動の反映のあとの注文を読む（#204 見直し P1）。
  await boss.work(
    ORDER_FAST_SYNC_QUEUE_NAME,
    { pollingIntervalSeconds: 1, batchSize: 1 },
    async (jobs) => {
      const { unauthenticated } = await import("../shopify.server");
      for (const job of jobs) {
        const { shopDomain, payload } = job.data as FastJobData;
        const summaryDisabled = isSummaryRefreshDisabled();
        try {
          const { admin } = await unauthenticated.admin(shopDomain);
          const dbShop = await prisma.shop.findFirst({ where: { shopDomain } });
          if (!dbShop) {
            console.warn(`[pg-boss] order fast sync: unknown shop ${shopDomain}`);
            continue;
          }
          // 売上サマリーを止めているときは、今までどおり gid は書かない（自動の反映だけ）
          await runOrderFastSync(admin, dbShop.id, shopDomain, payload, {
            skipRefundAggregation: summaryDisabled,
          });
        } finally {
          // 自動の反映や gid が失敗しても、数え直しは積む（積めなければ投げて、このジョブごとやり直す）
          if (!summaryDisabled) {
            await sendRecountJob(boss, { shopDomain, payload, syncedAt: new Date().toISOString() });
          }
        }
      }
    },
  );

  await boss.work(
    SALES_SUMMARY_WEBHOOK_QUEUE_NAME,
    { pollingIntervalSeconds: 2 },
    async (jobs) => {
      const { unauthenticated } = await import("../shopify.server");
      for (const job of jobs) {
        const data = job.data as JobData;
        const { shopDomain, payload } = data;
        try {
          const summaryDisabled = isSummaryRefreshDisabled();
          const syncedAtMs = data.syncedAt ? Date.parse(data.syncedAt) : NaN;
          let comparedAt: Date | null = Number.isFinite(syncedAtMs) ? new Date(syncedAtMs) : null;

          if (!comparedAt && !summaryDisabled) {
            // 速いキューを通っていないジョブ（この直しより前に積まれたもの）: 速いキューへ回す。
            // 速いキューが自動の反映と gid を書いてから、数え直しを積み直す。
            if (await sendFastSyncJob(boss, { shopDomain, payload })) {
              continue;
            }
          }

          const { admin } = await unauthenticated.admin(shopDomain);
          const dbShop = await prisma.shop.findFirst({ where: { shopDomain } });
          if (!dbShop) {
            console.warn(`[pg-boss] sales-summary: unknown shop ${shopDomain}`);
            continue;
          }

          if (!comparedAt) {
            // 速いキューに回せなかった（または売上サマリーを止めている）: ここで自動の反映と gid を書く。
            // 売上サマリーの再計算より先に行い、再計算が失敗・再試行になっても書かれるようにする。失敗はログのみ。
            await runOrderFastSync(admin, dbShop.id, shopDomain, payload, {
              skipRefundAggregation: summaryDisabled,
            });
            // 書き終えた時刻で比べる（それより前に始まった数え直しは、書いた gid を読んでいない）
            comparedAt = new Date();
          }

          if (summaryDisabled) continue;

          // 自動の反映と gid を書き終えたあとに同じ日の数え直しが始まって成功していれば、その日は飛ばす
          const startedAt = new Date();
          const { targetDates, errors, skipped } = await executeSalesSummaryOrderWebhookJob(
            admin,
            dbShop.id,
            payload,
            {
              filterDates: (dates) =>
                recomputeCoalescer.datesNeedingRecompute(dbShop.id, dates, comparedAt),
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

  // 速いキューへ積む。速いキューが自動の反映と gid を書いてから数え直しを積む
  // （会計前・返金前の自動の反映と gid は、数え直しの順番待ちに並ばせない）。
  if (await sendFastSyncJob(boss, { shopDomain, payload })) return true;

  // 速いキューに積めなければ、今までどおり数え直しのキューで全部行う
  await sendRecountJob(boss, { shopDomain, payload });
  return true;
}
