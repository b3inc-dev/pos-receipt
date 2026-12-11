import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  BACKGROUND_PAGE_SIZE,
  MIN_PAGE_GAP_MS,
  NOT_FOUND_TTL_MS,
  clearMemberCardLookupMemory,
  processMemberCardLookupJob,
  rememberedCustomerId,
  rememberedNotFound,
  waitMsForThrottle,
} from "./memberCardLookupQueue.server";
import { getMemberByCustomerId, type CustomersJson, type GetMemberIdResponse } from "../lib/customer.server";

// 合成データだけを使う。本物の Shopify にはつながない。
const SHOP = "lookup.myshopify.com";
const SUB = "U" + "c".repeat(32);
const admin = {} as Parameters<typeof processMemberCardLookupJob>[1] extends { getAdmin: () => Promise<infer A> } ? A : never;

function fakeFind(result: GetMemberIdResponse, pages: CustomersJson[] = []) {
  const calls: Array<Record<string, unknown>> = [];
  const find = (async (_admin: unknown, _sub: string, opts: Record<string, unknown> = {}) => {
    calls.push(opts);
    const onPage = opts.onPage as ((j: CustomersJson) => Promise<void>) | undefined;
    for (const p of pages) if (onPage) await onPage(p);
    return result;
  }) as unknown as NonNullable<Parameters<typeof processMemberCardLookupJob>[1]["find"]>;
  return { find, calls };
}

beforeEach(() => clearMemberCardLookupMemory());

describe("会員証の裏の探し直し", () => {
  it("読み取りの枠が半分より多ければ短い間、少なければ戻るまで待つ", () => {
    assert.equal(waitMsForThrottle({ currentlyAvailable: 1500, maximumAvailable: 2000, restoreRate: 100 }), MIN_PAGE_GAP_MS);
    // 半分（1000）まで 600 足りない ÷ 100/秒 = 6 秒
    assert.equal(waitMsForThrottle({ currentlyAvailable: 400, maximumAvailable: 2000, restoreRate: 100 }), 6000);
    assert.equal(waitMsForThrottle(undefined), 1000, "分からないときは控えめに 1 秒");
  });

  it("見つけたら顧客 ID を覚え、小さいページで読み、ページごとに枠を見て待つ", async () => {
    const waits: number[] = [];
    const { find, calls } = fakeFind(
      { ok: true, memberId: "M-9", customerId: "gid://shopify/Customer/9" },
      [
        { extensions: { cost: { throttleStatus: { currentlyAvailable: 1800, maximumAvailable: 2000, restoreRate: 100 } } } },
        { extensions: { cost: { throttleStatus: { currentlyAvailable: 200, maximumAvailable: 2000, restoreRate: 100 } } } },
      ],
    );
    const r = await processMemberCardLookupJob({ shopDomain: SHOP, lineUserId: SUB }, {
      getAdmin: async () => admin,
      find,
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    assert.equal(r, "found");
    assert.equal(calls[0].pageSize, BACKGROUND_PAGE_SIZE);
    assert.deepEqual(waits, [MIN_PAGE_GAP_MS, 8000]);
    assert.equal(rememberedCustomerId(SHOP, SUB), "gid://shopify/Customer/9");
    assert.equal(rememberedCustomerId(SHOP, SUB.toLowerCase()), "gid://shopify/Customer/9", "大文字・小文字は同じ人");
  });

  it("最後まで見つからなければ 1 時間は「見つからない」を覚える", async () => {
    const { find } = fakeFind({ ok: false, error: "CUSTOMER_NOT_FOUND" });
    let t = 1_000;
    const r = await processMemberCardLookupJob({ shopDomain: SHOP, lineUserId: SUB }, {
      getAdmin: async () => admin,
      find,
      wait: async () => {},
      now: () => t,
    });
    assert.equal(r, "not_found");
    assert.equal(rememberedNotFound(SHOP, SUB, t + 1), true);
    assert.equal(rememberedNotFound(SHOP, SUB, t + NOT_FOUND_TTL_MS + 1), false);
    assert.equal(rememberedNotFound("other.myshopify.com", SUB, t + 1), false, "店ごと");
  });

  it("読めなかった（THROTTLED・API_ERROR）ときは投げて、pg-boss にやり直させる。何も覚えない", async () => {
    for (const error of ["THROTTLED", "API_ERROR"] as const) {
      const { find } = fakeFind({ ok: false, error });
      await assert.rejects(
        processMemberCardLookupJob({ shopDomain: SHOP, lineUserId: SUB }, { getAdmin: async () => admin, find, wait: async () => {} }),
      );
      assert.equal(rememberedNotFound(SHOP, SUB), false);
      assert.equal(rememberedCustomerId(SHOP, SUB), null);
    }
  });

  it("覚えた顧客 ID で 1 人読み、LINE の ID が違えば出さない", async () => {
    const node = { id: "gid://shopify/Customer/9", metafield: { value: "M-9" }, lineField0: null, lineField1: { value: SUB } };
    const one = { graphql: async () => new Response(JSON.stringify({ data: { customer: node } })) } as unknown as Parameters<typeof getMemberByCustomerId>[0];
    const ok = await getMemberByCustomerId(one, node.id, SUB);
    assert.ok(ok && ok.ok && ok.memberId === "M-9");
    assert.equal(await getMemberByCustomerId(one, node.id, "U" + "d".repeat(32)), null);
    const none = { graphql: async () => new Response(JSON.stringify({ data: { customer: null } })) } as unknown as Parameters<typeof getMemberByCustomerId>[0];
    assert.equal(await getMemberByCustomerId(none, node.id, SUB), null);
  });
});
