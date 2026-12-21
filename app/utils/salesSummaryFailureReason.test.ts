import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { salesSummaryFailureReason } from "./salesSummaryFailureReason";

describe("salesSummaryFailureReason（売上サマリーの失敗の理由）", () => {
  it("ロケーション ID の数字の中の 5xx には当たらない", () => {
    const r = salesSummaryFailureReason(new Error("Location gid://shopify/Location/84233519350 not found"));
    assert.equal(r, "読み込めませんでした。しばらくしてから再読み込みしてください");
  });
  it("Throttled は混雑", () => {
    assert.match(salesSummaryFailureReason(new Error("Throttled: max retries exhausted")), /混雑/);
    class ThrottledExhaustedError extends Error {}
    assert.match(salesSummaryFailureReason(new ThrottledExhaustedError("x")), /混雑/);
    assert.match(salesSummaryFailureReason({ response: { code: 429 } }), /混雑/);
  });
  it("401・403 は権限", () => {
    assert.match(salesSummaryFailureReason(new Error("Received an error response (401 ) from Shopify:")), /権限/);
  });
  it("時間切れ・5xx は時間内に読めない", () => {
    assert.match(salesSummaryFailureReason(new Error("Received an error response (502 Bad Gateway)")), /時間内/);
    assert.match(salesSummaryFailureReason(new Error("socket hang up ECONNRESET")), /時間内/);
    assert.match(salesSummaryFailureReason(new Error("Received an error response (503 Service Unavailable)")), /時間内/);
    assert.match(salesSummaryFailureReason(new Error("request timeout after 30000ms")), /時間内/);
  });
  it("ほかは英語を出さずに読み込めなかったと書く", () => {
    const r = salesSummaryFailureReason(new Error("Cannot read properties of undefined (reading 'x')"));
    assert.equal(r, "読み込めませんでした。しばらくしてから再読み込みしてください");
    assert.doesNotMatch(r, /[A-Za-z]/);
  });
});
