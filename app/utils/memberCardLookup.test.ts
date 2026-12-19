/**
 * 会員証の検索（getMemberIdByLineId）の試験。
 * 2026-12-19 本番の止血: 全件を見るのは店・項目ごとに同時に 1 回、表は 15 分使い回す、待ちは 25 秒まで。
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { getMemberIdByLineId, resetMemberCardLineIndex } from "../lib/customer.server";
import type { LineIdField } from "./memberCardLineFields";

const LEGACY: LineIdField[] = [{ namespace: "socialplus", key: "line" }];
const SHOP = "test-shop.myshopify.com";

type Node = { id: string; metafield: { value: string } | null; lineField0: { value: string } | null };

function customer(n: number, lineId: string | null, memberId: string | null = `M${n}`): Node {
  return {
    id: `gid://shopify/Customer/${n}`,
    metafield: memberId ? { value: memberId } : null,
    lineField0: lineId ? { value: lineId } : null,
  };
}

/** 偽の admin。全件のページ・id 検索・タグ検索に答え、呼ばれた検索を数える。 */
function fakeAdmin(
  pages: Node[][],
  opts: { tagNodes?: Node[]; scanGate?: Promise<void>; scanError?: Error } = {}
) {
  const calls: string[] = [];
  const all = pages.flat();
  const admin = {
    graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => {
      const v = options?.variables ?? {};
      const search = String(v.query ?? (v.id ? "tagsAdd" : ""));
      calls.push(search);
      let body: unknown;
      if (search === "tagsAdd") {
        body = { data: { tagsAdd: { userErrors: [] } } };
      } else if (search.startsWith("tag:")) {
        body = { data: { customers: { nodes: opts.tagNodes ?? [], pageInfo: { hasNextPage: false, endCursor: null } } } };
      } else if (search.startsWith("id:")) {
        const id = `gid://shopify/Customer/${search.slice(3)}`;
        body = { data: { customers: { nodes: all.filter((n) => n.id === id), pageInfo: { hasNextPage: false } } } };
      } else if (search.startsWith("metafields.")) {
        if (opts.scanGate) await opts.scanGate;
        if (opts.scanError) throw opts.scanError;
        const page = v.after ? Number(v.after) : 0;
        body = {
          data: {
            customers: {
              nodes: pages[page] ?? [],
              pageInfo: { hasNextPage: page + 1 < pages.length, endCursor: page + 1 < pages.length ? String(page + 1) : null },
            },
          },
        };
      } else {
        throw new Error(`unexpected query ${search} ${query.slice(0, 20)}`);
      }
      return { json: async () => body };
    },
  };
  const scans = () => calls.filter((c) => c.startsWith("metafields.")).length;
  return { admin, calls, scans };
}

const noSleep = async () => {};
const base = { fields: LEGACY, shop: SHOP, sleep: noSleep, pagePauseMs: 0 };

afterEach(() => resetMemberCardLineIndex());

describe("getMemberIdByLineId（表を使い回す全件検索）", () => {
  it("タグで見つかれば全件を見ない", async () => {
    const { admin, scans } = fakeAdmin([[customer(1, "Uaaa")]], { tagNodes: [customer(1, "Uaaa")] });
    const r = await getMemberIdByLineId(admin, "Uaaa", base);
    assert.deepEqual(r.ok && r.memberId, "M1");
    assert.equal(scans(), 0);
  });

  it("同時に来た 2 人は 1 回の全件で両方見つかる（ページは 1 回ずつ）", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const pages = [[customer(1, "Uaaa"), customer(2, "Ubbb")], [customer(3, "Uccc")]];
    const { admin, scans } = fakeAdmin(pages, { scanGate: gate });
    const p1 = getMemberIdByLineId(admin, "Uaaa", base);
    const p2 = getMemberIdByLineId(admin, "Uccc", base);
    open();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok && r1.memberId, "M1");
    assert.equal(r2.ok && r2.memberId, "M3");
    assert.equal(scans(), 2, "2 ページを 1 回ずつ");
  });

  it("表ができた後は全件を見ずに答える（いない人はすぐ「見つからない」）", async () => {
    const { admin, scans } = fakeAdmin([[customer(1, "Uaaa")]]);
    await getMemberIdByLineId(admin, "Uaaa", base);
    assert.equal(scans(), 1);
    const again = await getMemberIdByLineId(admin, "UAAA", base);
    assert.equal(again.ok && again.memberId, "M1", "大文字小文字は区別しない");
    const missing = await getMemberIdByLineId(admin, "Uzzz", base);
    assert.deepEqual(missing, { ok: false, error: "CUSTOMER_NOT_FOUND" });
    assert.equal(scans(), 1, "使い回すので増えない");
  });

  it("15 分過ぎた表は作り直す", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const { admin, scans } = fakeAdmin([[customer(1, "Uaaa")]]);
    await getMemberIdByLineId(admin, "Uzzz", { ...base, now });
    clock += 15 * 60 * 1000 + 1;
    await getMemberIdByLineId(admin, "Uzzz", { ...base, now });
    assert.equal(scans(), 2);
  });

  it("表が待ち時間に間に合わなければ「混雑」。表づくりは裏で続き、次は見つかる", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const { admin, scans } = fakeAdmin([[customer(1, "Uaaa")]], { scanGate: gate });
    const r = await getMemberIdByLineId(admin, "Uaaa", { ...base, waitMs: 10 });
    assert.deepEqual(r, { ok: false, error: "THROTTLED" });
    open();
    await new Promise((res) => setTimeout(res, 10));
    const next = await getMemberIdByLineId(admin, "Uaaa", { ...base, waitMs: 10 });
    assert.equal(next.ok && next.memberId, "M1");
    assert.equal(scans(), 1);
  });

  it("全件で失敗（401 など）したら API_ERROR。表は残さず、次の問い合わせで作り直す", async () => {
    const err = new Error("Received an error response (401 ) from Shopify:");
    const first = fakeAdmin([[customer(1, "Uaaa")]], { scanError: err });
    const r = await getMemberIdByLineId(first.admin, "Uaaa", base);
    assert.deepEqual(r, { ok: false, error: "API_ERROR" });
    const second = fakeAdmin([[customer(1, "Uaaa")]]);
    const r2 = await getMemberIdByLineId(second.admin, "Uaaa", base);
    assert.equal(r2.ok && r2.memberId, "M1");
    assert.equal(second.scans(), 1);
  });

  it("表を作った後に連携が変わった人は見つからない扱い", async () => {
    const pages = [[customer(1, "Uaaa")]];
    const { admin } = fakeAdmin(pages);
    await getMemberIdByLineId(admin, "Uzzz", base);
    pages[0][0].lineField0 = { value: "Uother" };
    const r = await getMemberIdByLineId(admin, "Uaaa", base);
    assert.deepEqual(r, { ok: false, error: "CUSTOMER_NOT_FOUND" });
  });

  it("見つかった人にタグを付ける", async () => {
    const { admin, calls } = fakeAdmin([[customer(1, "Uaaa")]]);
    await getMemberIdByLineId(admin, "Uaaa", base);
    await new Promise((res) => setTimeout(res, 0));
    assert.ok(calls.includes("tagsAdd"));
  });

  it("会員番号の無い人は MEMBER_ID_NOT_SET", async () => {
    const { admin } = fakeAdmin([[customer(1, "Uaaa", null)]]);
    const r = await getMemberIdByLineId(admin, "Uaaa", base);
    assert.deepEqual(r, { ok: false, error: "MEMBER_ID_NOT_SET" });
  });
});
