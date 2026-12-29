/**
 * 会員証の表を DB に残すときの形（T さんの決定 2026-12-29・案 B）。
 */
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

const rows: Array<{ id: string; shopId: string; fieldKey: string; entriesJson: string; entryCount: number }> = [];
mock.module("../db.server", {
  defaultExport: {
    shop: { findFirst: async ({ where }: { where: { shopDomain: string } }) => (where.shopDomain === "a.myshopify.com" ? { id: "shopA" } : null) },
    memberCardLineIndex: {
      findMany: async ({ where }: { where: { shopId: string } }) => rows.filter((r) => r.shopId === where.shopId),
      update: async ({ where, data }: { where: { id: string }; data: { entriesJson: string; entryCount: number } }) => {
        const row = rows.find((r) => r.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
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
