/**
 * 打ち直しの日付を注文メタフィールド pos.settlement_date_shifts に書く処理（syncSettlementDateShiftMetafield）。
 * スイッチがオフなら書かない・書けなかったら記録する・書いたあと比べ直す、を合成データで確かめる。
 * （Prisma と Shopify GraphQL だけ差し替える。node --experimental-test-module-mocks が要る: npm test が付ける）
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";

const SHOP_ID = "shop1";
const ORDER = "gid://shopify/Order/9001";

type Row = {
  id: string;
  shopId: string;
  orderId: string;
  fromDate: string;
  toDate: string;
  locationId: string;
  status: string;
  createdAt: Date;
  voidedAt: Date | null;
  metafieldSyncedAt: Date | null;
  metafieldSyncError: string | null;
};
const rows: Row[] = [];
let switchOn = false;
/** setAppSetting で保存した中身（スイッチの切りかえの試験） */
let savedSetting: string | null = null;
let findManyCalls = 0;
/** findMany のたびに呼ぶ（同時の取り消しの場面） */
let onFindMany: ((n: number) => void) | null = null;

const prismaMock = {
  appSetting: {
    async findUnique() {
      return { valueJson: savedSetting ?? JSON.stringify({ writeOrderMetafield: switchOn }) };
    },
    async upsert(args: { update: { valueJson: string } }) {
      savedSetting = args.update.valueJson;
      return {};
    },
  },
  settlementDateShift: {
    async findMany(args: { where: { shopId: string; orderId: string } }) {
      findManyCalls++;
      onFindMany?.(findManyCalls);
      return rows
        .filter((r) => r.shopId === args.where.shopId && r.orderId === args.where.orderId)
        .map((r) => ({ ...r }));
    },
    async updateMany(args: { where: { shopId: string; orderId: string }; data: Partial<Row> }) {
      for (const r of rows)
        if (r.shopId === args.where.shopId && r.orderId === args.where.orderId) Object.assign(r, args.data);
      return { count: 1 };
    },
  },
};
mock.module(new URL("../db.server.ts", import.meta.url).href, { defaultExport: prismaMock });

const writes: { status: string }[][] = [];
let failWrite = false;
const admin = {
  async graphql(_q: string, opts?: { variables?: { metafields?: { value: string }[] } }) {
    if (failWrite)
      return Response.json({ data: { metafieldsSet: { userErrors: [{ message: "Access denied" }] } } });
    const doc = JSON.parse(opts!.variables!.metafields![0].value);
    writes.push(doc.entries.map((e: { status: string }) => ({ status: e.status })));
    return Response.json({ data: { metafieldsSet: { metafields: [], userErrors: [] } } });
  },
};

const { syncSettlementDateShiftMetafield, setDateShiftMetafieldEnabled, getDateShiftMetafieldSetting } = await import(
  "./settlementDateShift.server.ts"
);

function reset() {
  rows.length = 0;
  rows.push({
    id: "r1",
    shopId: SHOP_ID,
    orderId: ORDER,
    fromDate: "2026-12-13",
    toDate: "2026-12-12",
    locationId: "gid://shopify/Location/100",
    status: "active",
    createdAt: new Date("2026-12-13T05:00:00Z"),
    voidedAt: null,
    metafieldSyncedAt: null,
    metafieldSyncError: null,
  });
  writes.length = 0;
  failWrite = false;
  findManyCalls = 0;
  onFindMany = null;
}

test("スイッチがオフなら注文に書かない（Shopify に送らない）", async () => {
  reset();
  switchOn = false;
  const r = await syncSettlementDateShiftMetafield(admin as never, SHOP_ID, ORDER);
  assert.equal(r, null);
  assert.equal(writes.length, 0);
  assert.equal(rows[0].metafieldSyncedAt, null);
});

test("オンなら書いて、書けた時刻を残す", async () => {
  reset();
  switchOn = true;
  const r = await syncSettlementDateShiftMetafield(admin as never, SHOP_ID, ORDER);
  assert.equal(r, true);
  assert.deepEqual(writes, [[{ status: "active" }]]);
  assert.ok(rows[0].metafieldSyncedAt instanceof Date);
  assert.equal(rows[0].metafieldSyncError, null);
});

test("書けなかったら false を返し、わけを行に残す（登録はそのまま）", async () => {
  reset();
  switchOn = true;
  failWrite = true;
  const r = await syncSettlementDateShiftMetafield(admin as never, SHOP_ID, ORDER);
  assert.equal(r, false);
  assert.equal(rows[0].status, "active");
  assert.equal(rows[0].metafieldSyncedAt, null);
  assert.match(rows[0].metafieldSyncError ?? "", /Access denied/);
});

test("書いたあと中身が変わっていたら（同時の取り消し）書き直す", async () => {
  reset();
  switchOn = true;
  // 1 回目に読んだあと、書くまでのあいだに取り消された
  onFindMany = (n) => {
    if (n === 1) {
      rows[0].status = "voided";
      rows[0].voidedAt = new Date("2026-12-13T06:00:00Z");
    }
  };
  // 1 回目に読んだ中身は active のまま（読んだあとで変わる）
  const realFindMany = prismaMock.settlementDateShift.findMany;
  let first = true;
  prismaMock.settlementDateShift.findMany = async (args) => {
    const out = await realFindMany(args);
    if (first) {
      first = false;
      return out.map((r) => ({ ...r, status: "active", voidedAt: null }));
    }
    return out;
  };
  try {
    const r = await syncSettlementDateShiftMetafield(admin as never, SHOP_ID, ORDER);
    assert.equal(r, true);
    assert.deepEqual(writes, [[{ status: "active" }], [{ status: "voided" }]]);
  } finally {
    prismaMock.settlementDateShift.findMany = realFindMany;
  }
});

test("スイッチを切りかえると、いつ切りかえたかを一緒に残す（T さんの決定 2026-12-15）", async () => {
  savedSetting = null;
  assert.deepEqual(await getDateShiftMetafieldSetting(SHOP_ID), { on: switchOn, changedAt: null });
  await setDateShiftMetafieldEnabled(SHOP_ID, true, new Date("2026-12-15T06:40:00Z"));
  assert.deepEqual(await getDateShiftMetafieldSetting(SHOP_ID), {
    on: true,
    changedAt: "2026-12-15T06:40:00.000Z",
  });
  await setDateShiftMetafieldEnabled(SHOP_ID, false, new Date("2026-12-15T07:00:00Z"));
  const after = await getDateShiftMetafieldSetting(SHOP_ID);
  assert.equal(after.on, false);
  assert.equal(after.changedAt, "2026-12-15T07:00:00.000Z");
  assert.equal(Object.hasOwn(JSON.parse(savedSetting!), "changedBy"), false);
  savedSetting = null;
});
