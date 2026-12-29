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
  opts: {
    tagNodes?: Node[];
    scanGate?: Promise<void>;
    scanError?: Error;
    /** 変わった人だけの検索（updated_at:>）に返す人。 */
    updated?: Node[];
    /** 全件のページに付ける枠の残り。 */
    throttleStatus?: { maximumAvailable: number; currentlyAvailable: number; restoreRate: number };
  } = {}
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
        const pool = [...(opts.updated ?? []), ...all];
        body = { data: { customers: { nodes: pool.filter((n) => n.id === id).slice(0, 1), pageInfo: { hasNextPage: false } } } };
      } else if (search.includes(" AND updated_at:>")) {
        if (opts.scanError) throw opts.scanError;
        body = { data: { customers: { nodes: opts.updated ?? [], pageInfo: { hasNextPage: false, endCursor: null } } } };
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
          ...(opts.throttleStatus ? { extensions: { cost: { throttleStatus: opts.throttleStatus } } } : {}),
        };
      } else {
        throw new Error(`unexpected query ${search} ${query.slice(0, 20)}`);
      }
      return { json: async () => body };
    },
  };
  const scans = () => calls.filter((c) => c.startsWith("metafields.") && !c.includes("updated_at")).length;
  const refreshes = () => calls.filter((c) => c.includes("updated_at:>")).length;
  return { admin, calls, scans, refreshes };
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

  it("15 分過ぎた表は、全件を見ずに変わった人だけ読み足す（前の人も残る）", async () => {
    let clock = Date.parse("2026-12-20T03:00:00Z");
    const now = () => clock;
    const updated = [customer(5, "Unew")];
    const { admin, scans, refreshes, calls } = fakeAdmin([[customer(1, "Uaaa")]], { updated });
    await getMemberIdByLineId(admin, "Uaaa", { ...base, now });
    clock += 15 * 60 * 1000 + 1;
    const r = await getMemberIdByLineId(admin, "Unew", { ...base, now });
    assert.equal(r.ok && r.memberId, "M5");
    const old = await getMemberIdByLineId(admin, "Uaaa", { ...base, now });
    assert.equal(old.ok && old.memberId, "M1");
    assert.equal(scans(), 1, "全件は 1 回だけ");
    assert.equal(refreshes(), 1);
    // 前に読んだ時刻から 10 分さかのぼって読む
    assert.ok(calls.includes("metafields.socialplus.line:* AND updated_at:>'2026-12-20T02:50:00.000Z'"));
  });

  it("6 時間過ぎた表は全件を見直す", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const { admin, scans, refreshes } = fakeAdmin([[customer(1, "Uaaa")]]);
    await getMemberIdByLineId(admin, "Uzzz", { ...base, now });
    clock += 6 * 60 * 60 * 1000 + 1;
    await getMemberIdByLineId(admin, "Uzzz", { ...base, now });
    assert.equal(scans(), 2);
    assert.equal(refreshes(), 0);
  });

  it("表にいない人: 表が 2 分より古ければ変わった人だけ読み足して見つける。2 分以内なら読まずに「見つからない」", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const updated: Node[] = [];
    const { admin, refreshes } = fakeAdmin([[customer(1, "Uaaa")]], { updated });
    await getMemberIdByLineId(admin, "Uaaa", { ...base, now });
    clock += 60 * 1000;
    assert.deepEqual(await getMemberIdByLineId(admin, "Unew", { ...base, now }), { ok: false, error: "CUSTOMER_NOT_FOUND" });
    assert.equal(refreshes(), 0);
    updated.push(customer(7, "Unew"));
    clock += 60 * 1000 + 1;
    const r = await getMemberIdByLineId(admin, "Unew", { ...base, now });
    assert.equal(r.ok && r.memberId, "M7");
    assert.equal(refreshes(), 1);
  });

  it("15 分後の読み足しが失敗しても、表にいる人は手元の表で答える。表にいない人は「見つからない」と言わずに混雑。読み足しは 1 回だけ", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const ok = fakeAdmin([[customer(1, "Uaaa")]]);
    await getMemberIdByLineId(ok.admin, "Uaaa", { ...base, now });
    clock += 15 * 60 * 1000 + 1;
    const broken = fakeAdmin([[customer(1, "Uaaa")]], { scanError: new Error("Received an error response (502 Bad Gateway)") });
    const r = await getMemberIdByLineId(broken.admin, "Uaaa", { ...base, now });
    assert.equal(r.ok && r.memberId, "M1");
    const before = broken.refreshes();
    const miss = await getMemberIdByLineId(broken.admin, "Uzzz", { ...base, now });
    assert.deepEqual(miss, { ok: false, error: "THROTTLED" });
    assert.equal(broken.refreshes() - before, 1);
  });

  it("表にいない人: 2 分後の読み足しが失敗したら「見つからない」と言わずに混雑。直れば見つかる", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const ok = fakeAdmin([[customer(1, "Uaaa")]]);
    await getMemberIdByLineId(ok.admin, "Uaaa", { ...base, now });
    clock += 2 * 60 * 1000 + 1;
    const broken = fakeAdmin([[customer(1, "Uaaa")]], { scanError: new Error("Received an error response (502 Bad Gateway)") });
    assert.deepEqual(await getMemberIdByLineId(broken.admin, "Unew", { ...base, now }), { ok: false, error: "THROTTLED" });
    const fixed = fakeAdmin([[customer(1, "Uaaa")]], { updated: [customer(7, "Unew")] });
    const r = await getMemberIdByLineId(fixed.admin, "Unew", { ...base, now });
    assert.equal(r.ok && r.memberId, "M7");
  });

  it("長い表づくりは途中で鍵を取り直し、取り直した後のページは新しい鍵で読む", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const pages = [[customer(1, "Ua")], [customer(2, "Ub")], [customer(3, "Uc")], [customer(4, "Ud")]];
    const oldAdmin = fakeAdmin(pages);
    const newAdmin = fakeAdmin(pages);
    let fresh = 0;
    const r = await getMemberIdByLineId(oldAdmin.admin, "Ud", {
      ...base,
      now,
      waitMs: 60 * 60 * 1000,
      sleep: async () => {
        clock += 2 * 60 * 1000;
      },
      pagePauseMs: 1,
      adminRefreshMs: 3 * 60 * 1000,
      freshAdmin: async () => {
        fresh += 1;
        return newAdmin.admin;
      },
    });
    assert.equal(r.ok && r.memberId, "M4");
    assert.ok(fresh >= 1);
    assert.equal(oldAdmin.scans() + newAdmin.scans(), 4);
    assert.ok(newAdmin.scans() >= 2);
  });

  it("鍵の取り直しに失敗しても、今の鍵で表づくりを続ける", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const pages = [[customer(1, "Ua")], [customer(2, "Ub")], [customer(3, "Uc")]];
    const { admin, scans } = fakeAdmin(pages);
    const r = await getMemberIdByLineId(admin, "Uc", {
      ...base,
      now,
      waitMs: 60 * 60 * 1000,
      sleep: async () => {
        clock += 4 * 60 * 1000;
      },
      pagePauseMs: 1,
      freshAdmin: async () => {
        throw new Error("session not found");
      },
    });
    assert.equal(r.ok && r.memberId, "M3");
    assert.equal(scans(), 3);
  });

  it("表づくりは枠が 8 割を切ったら、戻るまで待つ（精算・売上の分を残す）", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => { waits.push(ms); };
    const pages = [[customer(1, "Uaaa")], [customer(2, "Ubbb")]];
    const { admin } = fakeAdmin(pages, {
      throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 400, restoreRate: 100 },
    });
    await getMemberIdByLineId(admin, "Ubbb", { ...base, sleep, pagePauseMs: 300 });
    // 床 1600（8 割）まで 1200 足りない → 100/秒で 12 秒待つ
    assert.deepEqual(waits, [12000]);
  });

  it("精算・売上の読み込みが動いている間は、次のページを読まずに待つ", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => { waits.push(ms); };
    let busy = 3;
    const { admin } = fakeAdmin([[customer(1, "Uaaa")], [customer(2, "Ubbb")]]);
    const r = await getMemberIdByLineId(admin, "Ubbb", {
      ...base, sleep, pagePauseMs: 300, moneyWorkActive: () => busy-- > 0,
    });
    assert.equal(r.ok, true);
    assert.deepEqual(waits, [300, 1000, 1000, 1000]);
  });

  it("精算・売上の読み込みが長くても、1 ページで 2 分待ったら次を読む", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => { waits.push(ms); };
    const { admin } = fakeAdmin([[customer(1, "Uaaa")], [customer(2, "Ubbb")]]);
    const r = await getMemberIdByLineId(admin, "Ubbb", { ...base, sleep, pagePauseMs: 0, moneyWorkActive: () => true });
    assert.equal(r.ok, true);
    assert.equal(waits.filter((w) => w === 1000).length, 120);
  });

  it("枠に余裕があればページの間は最小の間だけ", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => { waits.push(ms); };
    const { admin } = fakeAdmin([[customer(1, "Uaaa")], [customer(2, "Ubbb")]], {
      throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1900, restoreRate: 100 },
    });
    await getMemberIdByLineId(admin, "Ubbb", { ...base, sleep, pagePauseMs: 300 });
    assert.deepEqual(waits, [300]);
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
