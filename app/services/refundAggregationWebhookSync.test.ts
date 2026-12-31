/**
 * orders/updated のキュー経路でも返金計上店（pos.refund_aggregation_location_gid）を書くことのテスト
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { syncRefundAggregationForQueuedWebhook } from "./refundAggregationWebhookSync.server";

const here = dirname(fileURLToPath(import.meta.url));

describe("syncRefundAggregationForQueuedWebhook", () => {
  it("admin・shopId・payload をそのまま書き込み関数に渡し、true を返す", async () => {
    const calls: unknown[][] = [];
    const admin = { tag: "admin" };
    const payload = { id: 123, refunds: [{ id: 1 }] };
    const ok = await syncRefundAggregationForQueuedWebhook(
      async (a, s, p) => {
        calls.push([a, s, p]);
      },
      admin,
      "shop-db-id",
      "example.myshopify.com",
      payload,
    );
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], admin);
    assert.equal(calls[0][1], "shop-db-id");
    assert.equal(calls[0][2], payload);
  });

  it("書き込みが失敗しても投げず、店のドメイン付きでログを出して false を返す", async () => {
    const warns: { message: string; err: unknown }[] = [];
    const boom = new Error("metafieldsSet failed");
    const ok = await syncRefundAggregationForQueuedWebhook(
      async () => {
        throw boom;
      },
      {},
      "shop-db-id",
      "example.myshopify.com",
      {},
      { warn: (message, err) => warns.push({ message, err }) },
    );
    assert.equal(ok, false);
    assert.equal(warns.length, 1);
    assert.match(warns[0].message, /refund aggregation metafield sync failed/);
    assert.match(warns[0].message, /shop=example\.myshopify\.com/);
    assert.equal(warns[0].err, boom);
  });
});

describe("salesSummaryWebhookQueue のワーカー", () => {
  // ワーカー本体は pg-boss の中にあり単体で動かせないため、つなぎ込みをソースで確かめる。
  const src = readFileSync(join(here, "salesSummaryWebhookQueue.server.ts"), "utf8");

  it("同期経路と同じ syncRefundAggregationFromWebhookPayload を使う", () => {
    assert.match(
      src,
      /import \{ syncRefundAggregationFromWebhookPayload \} from "\.\/refundAggregation\.server";/,
    );
    assert.match(
      src,
      /syncRefundAggregationForQueuedWebhook\(\s*syncRefundAggregationFromWebhookPayload,\s*admin,\s*shopId,\s*shopDomain,\s*payload,\s*\)/,
    );
  });

  it("自動の反映 → gid の順に行い、再計算 OFF のときは gid を書かない", () => {
    const fn = src.slice(src.indexOf("async function runOrderFastSync("));
    const adjustAt = fn.indexOf("await runOrderAutoAdjustmentsFromWebhook(");
    const skipAt = fn.indexOf("if (opts.skipRefundAggregation) return;");
    const syncAt = fn.indexOf("await syncRefundAggregationForQueuedWebhook(");
    assert.ok(adjustAt > 0 && skipAt > adjustAt && syncAt > skipAt);
  });

  it("速いキューは、数え直しのキューとは別のワーカーで gid を書く", () => {
    const fastWorkAt = src.indexOf("ORDER_FAST_SYNC_QUEUE_NAME,\n    { pollingIntervalSeconds: 1");
    const slowWorkAt = src.indexOf("SALES_SUMMARY_WEBHOOK_QUEUE_NAME,\n    { pollingIntervalSeconds: 2");
    assert.ok(fastWorkAt > 0 && slowWorkAt > fastWorkAt);
    const fastBody = src.slice(fastWorkAt, slowWorkAt);
    assert.match(fastBody, /await runOrderFastSync\(/);
  });

  it("積むときは速いキューに先に積み、積めたかどうかを数え直しのジョブに残す", () => {
    const enq = src.slice(src.indexOf("export async function enqueueSalesSummaryOrdersUpdatedJob("));
    const fastAt = enq.indexOf("boss.send(ORDER_FAST_SYNC_QUEUE_NAME");
    const dataAt = enq.indexOf("const data: JobData = { shopDomain, payload, fastSyncQueued };");
    assert.ok(fastAt > 0 && dataAt > fastAt);
  });

  it("数え直しのキューでは、速いキューに積めなかったジョブだけ gid を書き、再計算より先に行う", () => {
    const slow = src.slice(src.indexOf("SALES_SUMMARY_WEBHOOK_QUEUE_NAME,\n    { pollingIntervalSeconds: 2"));
    const flagAt = slow.indexOf("if (!(job.data as JobData).fastSyncQueued) {");
    const runAt = slow.indexOf("await runOrderFastSync(");
    const summaryAt = slow.indexOf("await executeSalesSummaryOrderWebhookJob(");
    assert.ok(flagAt > 0 && runAt > flagAt && summaryAt > runAt);
  });
});
