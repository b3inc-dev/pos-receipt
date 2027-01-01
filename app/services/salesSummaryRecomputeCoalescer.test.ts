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
  const fastStart = src.indexOf("ORDER_FAST_SYNC_QUEUE_NAME,\n    { pollingIntervalSeconds: 1");
  const slowStart = src.indexOf("SALES_SUMMARY_WEBHOOK_QUEUE_NAME,\n    { pollingIntervalSeconds: 2");
  const fast = src.slice(fastStart, slowStart);
  const slow = src.slice(slowStart);

  it("速いキューは、自動の反映と gid を書き終えてから、その時刻を付けて数え直しを積む（#204 見直し P1）", () => {
    assert.ok(fastStart > 0 && slowStart > fastStart);
    const runAt = fast.indexOf("await runOrderFastSync(");
    const finallyAt = fast.indexOf("} finally {");
    const sendAt = fast.indexOf("await sendRecountJob(boss, { shopDomain, payload, syncedAt: new Date().toISOString() });");
    assert.ok(runAt > 0 && finallyAt > runAt && sendAt > finallyAt);
  });

  it("数え直しは、gid を書き終えた時刻（syncedAt）と比べる。積まれた時刻（createdOn）では比べない", () => {
    assert.doesNotMatch(src, /job\.createdOn/);
    assert.match(slow, /recomputeCoalescer\.datesNeedingRecompute\(dbShop\.id, dates, comparedAt\)/);
    assert.match(slow, /data\.syncedAt \? Date\.parse\(data\.syncedAt\)/);
  });

  it("速いキューを通っていない古いジョブは、速いキューへ回して数え直さない", () => {
    const convertAt = slow.indexOf("if (await sendFastSyncJob(boss, { shopDomain, payload })) {");
    const summaryAt = slow.indexOf("await executeSalesSummaryOrderWebhookJob(");
    assert.ok(convertAt > 0 && summaryAt > convertAt);
    assert.match(slow.slice(convertAt, convertAt + 120), /continue;/);
  });

  it("回せずにここで書いたときは、書き終えた時刻で比べる", () => {
    const runAt = slow.indexOf("await runOrderFastSync(");
    const nowAt = slow.indexOf("comparedAt = new Date();");
    const summaryAt = slow.indexOf("await executeSalesSummaryOrderWebhookJob(");
    assert.ok(runAt > 0 && nowAt > runAt && summaryAt > nowAt);
  });

  it("成功したときだけ覚える", () => {
    const retryAt = slow.indexOf('throw new Error("sales-summary background incomplete")');
    const markAt = slow.indexOf("recomputeCoalescer.markRecomputed(");
    assert.ok(retryAt > 0 && markAt > retryAt);
  });

  it("Webhook を受けたら速いキューに積み、積めなければ数え直しのキューで全部行う", () => {
    const enq = src.slice(src.indexOf("export async function enqueueSalesSummaryOrdersUpdatedJob("));
    const fastAt = enq.indexOf("if (await sendFastSyncJob(boss, { shopDomain, payload })) return true;");
    const slowAt = enq.indexOf("await sendRecountJob(boss, { shopDomain, payload });");
    assert.ok(fastAt > 0 && slowAt > fastAt);
  });
});
