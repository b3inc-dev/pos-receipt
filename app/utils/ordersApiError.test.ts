import { test } from "node:test";
import assert from "node:assert/strict";
import { ThrottledExhaustedError } from "../lib/shopifyGraphqlThrottle.server";
import { logGraphqlErrors, ordersApiError } from "./ordersApiError.server";

function quiet<T>(fn: () => T): { result: T; lines: string[] } {
  const lines: string[] = [];
  const w = console.warn, e = console.error;
  console.warn = (...a: unknown[]) => lines.push(a.join(" "));
  console.error = (...a: unknown[]) => lines.push(a.join(" "));
  try {
    return { result: fn(), lines };
  } finally {
    console.warn = w;
    console.error = e;
  }
}

test("Throttled を使い切ったら 503 と「混雑しています」", () => {
  const { result, lines } = quiet(() => ordersApiError(new ThrottledExhaustedError(), "orders/detail"));
  assert.equal(result.status, 503);
  const body = result.body;
  assert.equal(body.code, "THROTTLED");
  assert.match(body.error, /混雑しています/);
  assert.equal(lines.length, 1);
});

test("ほかの例外は 500 で、記録には種類だけ（エラーの文は出さない）", () => {
  const { result, lines } = quiet(() => ordersApiError(new TypeError("secret customer text"), "orders/detail"));
  assert.equal(result.status, 500);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /kind=TypeError/);
  assert.doesNotMatch(lines[0], /secret/);
});

test("GraphQL の errors は code だけを残す", () => {
  const { lines } = quiet(() =>
    logGraphqlErrors("orders/detail", [{ message: "secret", extensions: { code: "ACCESS_DENIED" } }, { message: "x" }, null]),
  );
  assert.match(lines[0], /codes=ACCESS_DENIED,OTHER,OTHER/);
  assert.doesNotMatch(lines[0], /secret/);
});

test("HTTP 429（shopify-api の HttpThrottlingError の形）も 503", () => {
  class HttpThrottlingError extends Error {
    response = { code: 429 };
  }
  const { result } = quiet(() => ordersApiError(new HttpThrottlingError("Shopify is throttling requests"), "orders/search"));
  assert.equal(result.status, 503);
  class HttpMaxRetriesError extends Error {}
  assert.equal(quiet(() => ordersApiError(new HttpMaxRetriesError("max"), "orders/search")).result.status, 503);
});
