/**
 * #199 見直し P2①: 後ろに項目がある項目（line_crm.line_user_id）の表を初めて作る間は、
 * 作り終わるまで待たずに後の項目（socialplus.line）の表で答える（1/7 の LINE CRM の切り替え）。
 * 合成データだけを使う。本物の Shopify にはつながない。
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { getMemberIdByLineId, resetMemberCardLineIndex } from "../lib/customer.server";
import { clearFieldFilterCache } from "../lib/memberCardFieldFilter.server";
import { DEFAULT_LINE_ID_FIELDS } from "./memberCardLineFields";

const LINE_A = "U" + "a".repeat(32);
const LINE_B = "U" + "b".repeat(32);
let shopSeq = 0;

type Person = { id: string; fields: Record<string, string>; memberId: string };

function fakeAdmin(people: Person[], opts: { crmGate?: Promise<void>; crmError?: Error } = {}) {
  const searches: string[] = [];
  const admin = {
    async graphql(query: string, options?: { variables?: Record<string, unknown> }) {
      const v = options?.variables ?? {};
      if (query.includes("metafieldDefinitions(")) {
        const nodes =
          `${v.namespace}.${v.key}` === "line_crm.line_user_id"
            ? [{ namespace: v.namespace, key: v.key, capabilities: { adminFilterable: { enabled: true, status: "FILTERABLE" } } }]
            : [];
        return new Response(JSON.stringify({ data: { metafieldDefinitions: { nodes } } }));
      }
      if (query.includes("tagsAdd")) return new Response(JSON.stringify({ data: { tagsAdd: { userErrors: [] } } }));
      const search = String(v.query);
      searches.push(search);
      if (search === "metafields.line_crm.line_user_id:*") {
        if (opts.crmGate) await opts.crmGate;
        if (opts.crmError) throw opts.crmError;
      }
      const meta = /^metafields\.([^.]+)\.([^:]+):\*$/.exec(search);
      const byId = /^id:(\d+)$/.exec(search)?.[1];
      const hits = people.filter((p) =>
        byId ? p.id.endsWith(`/${byId}`) : meta ? Boolean(p.fields[`${meta[1]}.${meta[2]}`]) : false
      );
      const nodes = hits.map((p) => {
        const node: Record<string, unknown> = { id: p.id, metafield: { value: p.memberId } };
        for (let i = 0; `lineNs${i}` in v; i += 1) {
          const value = p.fields[`${v[`lineNs${i}`]}.${v[`lineKey${i}`]}`];
          node[`lineField${i}`] = value ? { value } : null;
        }
        return node;
      });
      return new Response(JSON.stringify({ data: { customers: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } }));
    },
  };
  return { admin: admin as unknown as Parameters<typeof getMemberIdByLineId>[0], searches };
}

const people: Person[] = [
  { id: "gid://shopify/Customer/1", fields: { "line_crm.line_user_id": LINE_A }, memberId: "M1" },
  { id: "gid://shopify/Customer/2", fields: { "socialplus.line": LINE_B }, memberId: "M2" },
];
// 試験ごとに店を変える（前の試験の作りかけが後から終わっても混ざらない）
let opts = { shop: "first-build-0.myshopify.com", fields: DEFAULT_LINE_ID_FIELDS, sleep: async () => {}, pagePauseMs: 0, firstBuildGraceMs: 10 };

beforeEach(() => {
  clearFieldFilterCache();
  resetMemberCardLineIndex();
  shopSeq += 1;
  opts = { ...opts, shop: `first-build-${shopSeq}.myshopify.com` };
});

describe("line_crm の表を初めて作る間は socialplus.line の表で答える（#199 見直し P2①）", () => {
  it("socialplus.line にいる人は、line_crm の全件読みが終わる前に見つかる", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const shop = fakeAdmin(people, { crmGate: gate });
    const started = Date.now();
    const r = await getMemberIdByLineId(shop.admin, LINE_B, opts);
    assert.deepEqual(r.ok && r.memberId, "M2");
    assert.ok(Date.now() - started < 5000, "25 秒待たない");
    release();
  });

  it("line_crm にしかいない人は、作っている間は「見つからない」と言わずに混雑。作り終われば見つかる", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const shop = fakeAdmin(people, { crmGate: gate });
    assert.deepEqual(await getMemberIdByLineId(shop.admin, LINE_A, opts), { ok: false, error: "THROTTLED" });
    release();
    await new Promise((r) => setTimeout(r, 0));
    const again = await getMemberIdByLineId(shop.admin, LINE_A, opts);
    assert.equal(again.ok && again.memberId, "M1");
    // line_crm の全件読みは 1 回だけ（作りかけに相乗り・作った表を使う）
    assert.equal(shop.searches.filter((s) => s === "metafields.line_crm.line_user_id:*").length, 1);
  });

  it("line_crm の全件読みがすぐ失敗したら、今までどおり後の項目は見ずに API_ERROR（レビュー #36 の P2-1）", async () => {
    const shop = fakeAdmin(people, { crmError: new Error("Received an error response (502 Bad Gateway) from Shopify") });
    assert.deepEqual(await getMemberIdByLineId(shop.admin, LINE_B, opts), { ok: false, error: "API_ERROR" });
    assert.ok(!shop.searches.includes("metafields.socialplus.line:*"));
  });

  it("line_crm の表ができていれば、今までどおり line_crm から先に見る", async () => {
    const shop = fakeAdmin(people);
    const a = await getMemberIdByLineId(shop.admin, LINE_A, opts);
    assert.equal(a.ok && a.memberId, "M1");
    assert.ok(!shop.searches.includes("metafields.socialplus.line:*"), "line_crm で見つかれば socialplus.line は読まない");
  });
});
