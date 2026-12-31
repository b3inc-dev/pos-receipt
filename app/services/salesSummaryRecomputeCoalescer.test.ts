/**
 * orders/updated のキューで、同じ店・同じ日の売上サマリーの数え直しをまとめるテスト（2026-12-31 Ciara の詰まり）
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SalesSummaryRecomputeCoalescer } from "./salesSummaryRecomputeCoalescer";

const here = dirname(fileURLToPath(import.meta.url));
const at = (iso: string) => new Date(iso);

describe("SalesSummaryRecomputeCoalescer", () => {
  it("まだ数え直していない日はすべて数え直す", () => {
    const c = new SalesSummaryRecomputeCoalescer();
    assert.deepEqual(
      c.datesNeedingRecompute("s1", ["2026-12-30", "2026-12-31"], at("2026-12-31T09:00:00Z")),
      ["2026-12-30", "2026-12-31"],
    );
  });

  it("積まれたあとに始まって成功した数え直しがある日は飛ばす", () => {
    const c = new SalesSummaryRecomputeCoalescer();
    c.markRecomputed("s1", ["2026-12-31"], at("2026-12-31T09:10:00Z"));
    assert.deepEqual(
      c.datesNeedingRecompute("s1", ["2026-12-30", "2026-12-31"], at("2026-12-31T09:00:00Z")),
      ["2026-12-30"],
    );
  });

  it("数え直しより後に積まれたジョブは飛ばさない（同じ時刻も飛ばさない）", () => {
    const c = new SalesSummaryRecomputeCoalescer();
    c.markRecomputed("s1", ["2026-12-31"], at("2026-12-31T09:10:00Z"));
    assert.deepEqual(c.datesNeedingRecompute("s1", ["2026-12-31"], at("2026-12-31T09:10:00Z")), ["2026-12-31"]);
    assert.deepEqual(c.datesNeedingRecompute("s1", ["2026-12-31"], at("2026-12-31T09:11:00Z")), ["2026-12-31"]);
  });

  it("ほかの店の数え直しでは飛ばさない", () => {
    const c = new SalesSummaryRecomputeCoalescer();
    c.markRecomputed("s1", ["2026-12-31"], at("2026-12-31T09:10:00Z"));
    assert.deepEqual(c.datesNeedingRecompute("s2", ["2026-12-31"], at("2026-12-31T09:00:00Z")), ["2026-12-31"]);
  });

  it("積まれた時刻が分からないときは飛ばさない", () => {
    const c = new SalesSummaryRecomputeCoalescer();
    c.markRecomputed("s1", ["2026-12-31"], at("2026-12-31T09:10:00Z"));
    assert.deepEqual(c.datesNeedingRecompute("s1", ["2026-12-31"], null), ["2026-12-31"]);
  });

  it("古い開始時刻で上書きしない", () => {
    const c = new SalesSummaryRecomputeCoalescer();
    c.markRecomputed("s1", ["2026-12-31"], at("2026-12-31T09:10:00Z"));
    c.markRecomputed("s1", ["2026-12-31"], at("2026-12-31T09:05:00Z"));
    assert.deepEqual(c.datesNeedingRecompute("s1", ["2026-12-31"], at("2026-12-31T09:07:00Z")), []);
  });
});

describe("salesSummaryWebhookQueue のまとめ方", () => {
  const src = readFileSync(join(here, "salesSummaryWebhookQueue.server.ts"), "utf8");

  it("返金計上店の書き込みと自動の反映は、数え直しを飛ばすかどうかより前に毎回行う", () => {
    const adjustAt = src.indexOf("await runOrderAutoAdjustmentsFromWebhook(");
    const syncAt = src.indexOf("await syncRefundAggregationForQueuedWebhook(");
    const summaryAt = src.indexOf("await executeSalesSummaryOrderWebhookJob(");
    const skipAt = src.indexOf("if (skipped)");
    assert.ok(adjustAt > 0 && syncAt > adjustAt && summaryAt > syncAt && skipAt > summaryAt);
  });

  it("ジョブの積まれた時刻を読み、成功したときだけ覚える", () => {
    assert.match(src, /includeMetadata: true/);
    assert.match(src, /job\.createdOn/);
    const retryAt = src.indexOf("throw new Error(\"sales-summary background incomplete\")");
    const markAt = src.indexOf("recomputeCoalescer.markRecomputed(");
    assert.ok(retryAt > 0 && markAt > retryAt);
  });
});
