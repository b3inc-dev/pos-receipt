/**
 * 会員証の表を DB に残すときの形（T さんの決定 2026-12-29・案 B）。
 */
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

type Row = {
  id: string;
  shopId: string;
  fieldKey: string;
  entriesJson: string;
  entryCount: number;
  builtAt?: Date;
  refreshedAt?: Date;
  redactedJson?: string;
};
const rows: Row[] = [];
const locks: string[] = [];
const txOptions: unknown[] = [];
type Where = { id?: string; shopId_fieldKey?: { shopId: string; fieldKey: string } };
const find = (where: Where) =>
  rows.find((r) =>
    where.id ? r.id === where.id : r.shopId === where.shopId_fieldKey!.shopId && r.fieldKey === where.shopId_fieldKey!.fieldKey
  );
const table = {
  findMany: async ({ where }: { where: { shopId: string } }) => rows.filter((r) => r.shopId === where.shopId),
  findUnique: async ({ where }: { where: Where }) => {
    const r = find(where);
    return r ? { builtAt: new Date(0), refreshedAt: new Date(0), redactedJson: "{}", ...r } : null;
  },
  update: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
    const row = find(where)!;
    Object.assign(row, data);
    return row;
  },
  upsert: async ({ where, create, update }: { where: Where; create: Row; update: Partial<Row> }) => {
    const row = find(where);
    if (row) return Object.assign(row, update);
    const created = { ...create, id: `r${rows.length + 1}` };
    rows.push(created);
    return created;
  },
};
const tx = {
  memberCardLineIndex: table,
  $queryRaw: async (strings: TemplateStringsArray) => {
    locks.push(strings.join("?"));
    return [];
  },
};
mock.module("../db.server", {
  defaultExport: {
    shop: { findFirst: async ({ where }: { where: { shopDomain: string } }) => (where.shopDomain === "a.myshopify.com" ? { id: "shopA" } : null) },
    memberCardLineIndex: table,
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>, opts?: unknown) => {
      txOptions.push(opts);
      return fn(tx);
    },
  },
});

const { memberCardLineKey } = await import("../lib/customer.server");
const store = await import("../lib/memberCardLineIndexStore.server");

const KA = memberCardLineKey("Uaaa");
const KB = memberCardLineKey("Ubbb");

describe("表の中身の JSON", () => {
  it("書いて読むと同じ表に戻る", () => {
    const map = new Map([[KA, "gid://shopify/Customer/1"], [KB, "gid://shopify/Customer/2"]]);
    assert.deepEqual(store.parseLineIndexEntries(store.serializeLineIndexEntries(map)), map);
  });
  it("形が違う値・壊れた JSON は捨てる（LINE ID そのものや顧客以外の GID を入れない）", () => {
    const json = JSON.stringify({ [KA]: "gid://shopify/Customer/1", Uaaa: "gid://shopify/Customer/2", [KB]: "gid://shopify/Order/3" });
    assert.deepEqual([...store.parseLineIndexEntries(json)], [[KA, "gid://shopify/Customer/1"]]);
    assert.equal(store.parseLineIndexEntries("{").size, 0);
    assert.equal(store.parseLineIndexEntries("[1]").size, 0);
  });
  it("顧客 ID（数字・GID）でその人を外す", () => {
    const map = new Map([[KA, "gid://shopify/Customer/1"], [KB, "gid://shopify/Customer/12"]]);
    assert.equal(store.removeCustomerFromEntries(map, 1), 1);
    assert.deepEqual([...map.keys()], [KB], "12 は 1 と別の人");
    assert.equal(store.removeCustomerFromEntries(map, "gid://shopify/Customer/12"), 1);
    assert.equal(map.size, 0);
  });
});

describe("customers/redact", () => {
  it("DB の表からその顧客を外し、件数も直す", async () => {
    rows.push({
      id: "r1",
      shopId: "shopA",
      fieldKey: "socialplus.line",
      entriesJson: JSON.stringify({ [KA]: "gid://shopify/Customer/1", [KB]: "gid://shopify/Customer/2" }),
      entryCount: 2,
    });
    assert.equal(await store.redactMemberCardCustomer("a.myshopify.com", 2), 1);
    assert.deepEqual(JSON.parse(rows[0].entriesJson), { [KA]: "gid://shopify/Customer/1" });
    assert.equal(rows[0].entryCount, 1);
    assert.equal(await store.redactMemberCardCustomer("unknown.myshopify.com", 1), 0, "知らない店は何もしない");
  });
});

describe("DB の行より古い表で上書きしない（#199 見直し P3）", () => {
  it("全件を作った時刻 → 読み足した時刻の順で比べる", () => {
    const saved = { builtAt: new Date(1000), refreshedAt: new Date(2000) };
    assert.equal(store.isOlderThanSaved({ builtAt: 900, refreshedAt: 5000, map: new Map() }, saved), true);
    assert.equal(store.isOlderThanSaved({ builtAt: 1100, refreshedAt: 1100, map: new Map() }, saved), false);
    assert.equal(store.isOlderThanSaved({ builtAt: 1000, refreshedAt: 1500, map: new Map() }, saved), true);
    assert.equal(store.isOlderThanSaved({ builtAt: 1000, refreshedAt: 2000, map: new Map() }, saved), false);
  });
});

describe("redact の前に始まった表づくりが残しに来ても書き戻さない（#199 見直し P3）", () => {
  it("redact の記録を DB に残し、残すときに外す（再起動してメモリの記録が消えても）", async () => {
    rows.length = 0;
    locks.length = 0;
    rows.push({
      id: "r1",
      shopId: "shopA",
      fieldKey: "socialplus.line",
      entriesJson: JSON.stringify({ [KA]: "gid://shopify/Customer/1" }),
      entryCount: 1,
      builtAt: new Date(1000),
      refreshedAt: new Date(1000),
      redactedJson: "{}",
    });
    await store.redactMemberCardCustomer("a.myshopify.com", 2);
    assert.deepEqual(Object.keys(JSON.parse(rows[0].redactedJson!)), ["2"]);
    // redact の前に始まった全件の表（顧客 2 を含む）が、あとから残しに来る
    await store.prismaLineIndexStore.save("a.myshopify.com", "socialplus.line", {
      builtAt: 2000,
      refreshedAt: 2000,
      map: new Map([[KA, "gid://shopify/Customer/1"], [KB, "gid://shopify/Customer/2"]]),
    });
    assert.deepEqual(JSON.parse(rows[0].entriesJson), { [KA]: "gid://shopify/Customer/1" });
    assert.equal(rows[0].entryCount, 1);
    assert.deepEqual(Object.keys(JSON.parse(rows[0].redactedJson!)), ["2"], "記録は残したまま");
    assert.ok(locks.length >= 2 && locks.every((q) => q.includes("FOR UPDATE")), "読む・比べる・書くは行に鍵をかけて 1 回の操作で");
    assert.ok(txOptions.length >= 2 && txOptions.every((o) => o === store.MEMBER_CARD_TX_OPTIONS), "大きい表でも切れないよう時間を決める");
  });

  it("DB の行のほうが新しければ上書きしない", async () => {
    await store.prismaLineIndexStore.save("a.myshopify.com", "socialplus.line", { builtAt: 1500, refreshedAt: 9000, map: new Map() });
    assert.equal(rows[0].entryCount, 1);
  });

  it("30 日より古い記録・形が違う記録は捨てる", () => {
    const now = Date.parse("2027-02-01T00:00:00Z");
    const json = JSON.stringify({ "1": now - 1000, "2": now - store.MEMBER_CARD_REDACTED_KEEP_MS - 1, x: now, "3": "a" });
    assert.deepEqual([...store.parseRedactedCustomers(json, now).keys()], ["1"]);
    assert.equal(store.parseRedactedCustomers("{", now).size, 0);
  });
});
