import { test } from "node:test";
import assert from "node:assert/strict";
import { graphqlWithCustomerFallback, isProtectedCustomerDataError } from "./protectedCustomerData";

const DENIED = "This app is not approved to use the displayName field. See https://shopify.dev/docs/apps/launch/protected-customer-data for more details.";

function fakeAdmin(behaviour: (q: string) => unknown) {
  const calls: string[] = [];
  return {
    calls,
    graphql: async (q: string) => {
      calls.push(q);
      const r = behaviour(q);
      if (r instanceof Error) throw r;
      return new Response(JSON.stringify(r));
    },
  };
}

test("保護された顧客データのエラーを見分ける", () => {
  assert.equal(isProtectedCustomerDataError([{ message: DENIED }]), true);
  assert.equal(isProtectedCustomerDataError([{ message: "Throttled" }]), false);
  assert.equal(isProtectedCustomerDataError(undefined), false);
});

test("errors で断られたら名前なしで読み直す", async () => {
  const admin = fakeAdmin((q) => (q === "FULL" ? { errors: [{ message: DENIED }] } : { data: { ok: 1 } }));
  const json = await graphqlWithCustomerFallback(admin, "FULL", "LITE", {});
  assert.deepEqual(json, { data: { ok: 1 } });
  assert.deepEqual(admin.calls, ["FULL", "LITE"]);
});

test("例外で断られても名前なしで読み直す", async () => {
  const admin = fakeAdmin((q) => (q === "FULL" ? new Error(DENIED) : { data: { ok: 2 } }));
  const json = await graphqlWithCustomerFallback(admin, "FULL", "LITE", {});
  assert.deepEqual(json, { data: { ok: 2 } });
});

test("ほかのエラーは読み直さない", async () => {
  const admin = fakeAdmin(() => new Error("boom"));
  await assert.rejects(graphqlWithCustomerFallback(admin, "FULL", "LITE", {}), /boom/);
  assert.deepEqual(admin.calls, ["FULL"]);
});

test("許可があればそのまま 1 回で読む", async () => {
  const admin = fakeAdmin(() => ({ data: { ok: 3 } }));
  await graphqlWithCustomerFallback(admin, "FULL", "LITE", {});
  assert.deepEqual(admin.calls, ["FULL"]);
});

test("Throttled は待って読み直す（errors で返る形）", async () => {
  let n = 0;
  const admin = fakeAdmin(() => (++n < 3 ? { errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] } : { data: { ok: 4 } }));
  const waits: number[] = [];
  const json = await graphqlWithCustomerFallback(admin, "FULL", "LITE", {}, "x", { sleep: async (ms) => { waits.push(ms); } });
  assert.deepEqual(json, { data: { ok: 4 } });
  assert.deepEqual(admin.calls, ["FULL", "FULL", "FULL"]);
  assert.equal(waits.length, 2);
});

test("Throttled を使い切ったら ThrottledExhaustedError を投げる（読み直しの問い合わせには行かない）", async () => {
  const admin = fakeAdmin(() => new Error("Throttled"));
  await assert.rejects(
    graphqlWithCustomerFallback(admin, "FULL", "LITE", {}, "x", { sleep: async () => {} }),
    (e: unknown) => (e as Error).name === "ThrottledExhaustedError",
  );
  assert.equal(admin.calls.filter((q) => q === "LITE").length, 0);
});

test("見切る時刻を過ぎる待ちはしない（POS の画面）", async () => {
  let t = 0;
  const admin = fakeAdmin(() => new Error("Throttled"));
  const waits: number[] = [];
  await assert.rejects(
    graphqlWithCustomerFallback(admin, "FULL", "LITE", {}, "x", {
      now: () => t,
      deadlineAt: 12_000,
      sleep: async (ms) => { waits.push(ms); t += ms; },
    }),
    (e: unknown) => (e as Error).name === "ThrottledExhaustedError",
  );
  // 2 秒台 + 4 秒台 = 約 6.4 秒は待てるが、次の 8 秒台は 12 秒を過ぎるので待たない
  assert.equal(waits.length, 2);
  assert.ok(t <= 12_000);
});

test("Throttled のあとに許可なしが来たら、名前なしで読み直す", async () => {
  let n = 0;
  const admin = fakeAdmin((q) => {
    if (q === "LITE") return { data: { ok: 5 } };
    return ++n === 1 ? { errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] } : { errors: [{ message: DENIED }] };
  });
  const json = await graphqlWithCustomerFallback(admin, "FULL", "LITE", {}, "x", { sleep: async () => {} });
  assert.deepEqual(json, { data: { ok: 5 } });
  assert.deepEqual(admin.calls, ["FULL", "FULL", "LITE"]);
});
