/**
 * マイページの領収書の発行（issueCustomerReceipt）: 同時に押したときの二重発行・再発行の判定・回数の上限（見直し 3・4）
 * prisma は同じ形の偽物（注文ごとの鍵・一意の制約・数え方だけまねる）
 */
import assert from "node:assert/strict";
import { mock, test } from "node:test";

type Row = {
  id: string;
  shopId: string;
  orderId: string;
  idempotencyKey: string | null;
  isReissue: boolean;
  source: string;
  createdAt: Date;
  printSnapshotJson: string | null;
  recipientName: string | null;
  proviso: string | null;
  amount: number;
};

const rows: Row[] = [];
const lockKeys: string[] = [];
let failNextCreateWithP2002: Row | null = null;
let seq = 0;

// 注文ごとの鍵: 同じ鍵のトランザクションは 1 つずつ
let chain: Promise<unknown> = Promise.resolve();
function makeTx() {
  return {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      lockKeys.push(String(values[0]));
      return [{ ok: 1 }];
    },
    receiptIssue: {
      findUnique: async ({ where }: { where: { idempotencyKey: string } }) => rows.find((r) => r.idempotencyKey === where.idempotencyKey) ?? null,
      count: async ({ where }: { where: { shopId: string; orderId: string; source?: string; createdAt?: { gte: Date } } }) =>
        rows.filter((r) => r.shopId === where.shopId && r.orderId === where.orderId && (!where.source || r.source === where.source) && (!where.createdAt || r.createdAt >= where.createdAt.gte)).length,
      create: async ({ data }: { data: Omit<Row, "id" | "createdAt" | "printSnapshotJson"> }) => {
        if (failNextCreateWithP2002) {
          const winner = failNextCreateWithP2002;
          failNextCreateWithP2002 = null;
          rows.push(winner);
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        if (data.idempotencyKey && rows.some((r) => r.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        const row: Row = { ...data, id: `r${++seq}`, createdAt: new Date(), printSnapshotJson: null } as Row;
        rows.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: { printSnapshotJson: string } }) => {
        const row = rows.find((r) => r.id === where.id)!;
        row.printSnapshotJson = data.printSnapshotJson;
        return row;
      },
    },
  };
}

const fakePrisma = {
  $transaction: (fn: (tx: ReturnType<typeof makeTx>) => Promise<unknown>) => {
    const run = chain.then(() => fn(makeTx()));
    chain = run.catch(() => undefined);
    return run;
  },
  receiptIssue: makeTx().receiptIssue,
};

mock.module("../db.server", { defaultExport: fakePrisma });
mock.module("../utils/appSettings.server", { namedExports: { getAppSetting: async () => null } });
mock.module("../utils/shopTimezone.server", { namedExports: { getShopTimezoneForDaily: async () => "Asia/Tokyo" } });

const { issueCustomerReceipt, customerReceiptLockKey } = await import("./customerReceipt.server");

function ctx(orderId = "1001") {
  return {
    timezone: "Asia/Tokyo",
    shopName: "S",
    order: { id: `gid://shopify/Order/${orderId}`, name: `#${orderId}`, createdAt: "2026-12-01T00:00:00Z", retailLocation: { id: "gid://shopify/Location/9", name: "梅田店" } },
    amount: 1100,
    currency: "JPY",
    orderDate: "2026-12-01",
    prior: [],
  };
}

const base = { shopId: "shop1", templateData: {}, templateId: null, templateVersion: 1, recipientName: "テスト", proviso: "お買上品代として" };

test("2 つのタブから同時に出しても、1 枚目だけが新規で 2 枚目は再発行。注文ごとの鍵を取る", async () => {
  rows.length = 0;
  lockKeys.length = 0;
  const [a, b] = await Promise.all([
    issueCustomerReceipt({ ...base, ctx: ctx(), idempotencyKey: "00000000-0000-0000-0000-00000000000a" }),
    issueCustomerReceipt({ ...base, ctx: ctx(), idempotencyKey: "00000000-0000-0000-0000-00000000000b" }),
  ]);
  assert.ok(a.ok && b.ok);
  assert.deepEqual([a.ok && a.issue.isReissue, b.ok && b.issue.isReissue].sort(), [false, true]);
  assert.deepEqual(lockKeys, [customerReceiptLockKey("shop1", "1001"), customerReceiptLockKey("shop1", "1001")]);
  assert.match(rows[1].printSnapshotJson ?? "", /再発行/);
});

test("同じ送信が 2 回届いても 1 枚だけ。先に入った 1 枚を返す", async () => {
  rows.length = 0;
  const key = "00000000-0000-0000-0000-0000000000cc";
  const [a, b] = await Promise.all([
    issueCustomerReceipt({ ...base, ctx: ctx(), idempotencyKey: key }),
    issueCustomerReceipt({ ...base, ctx: ctx(), idempotencyKey: key }),
  ]);
  assert.ok(a.ok && b.ok);
  assert.equal(rows.length, 1);
  assert.equal(a.ok && a.issue.id, b.ok && b.issue.id);
});

test("一意の制約（P2002）で失敗したら、500 にせず同じキーの 1 枚を返す", async () => {
  rows.length = 0;
  const key = "00000000-0000-0000-0000-0000000000dd";
  failNextCreateWithP2002 = { id: "winner", shopId: "shop1", orderId: "1001", idempotencyKey: key, isReissue: false, source: "customer_account", createdAt: new Date(), printSnapshotJson: null, recipientName: "テスト", proviso: "お買上品代として", amount: 1100 };
  const r = await issueCustomerReceipt({ ...base, ctx: ctx(), idempotencyKey: key });
  assert.ok(r.ok);
  assert.equal(r.ok && r.issue.id, "winner");
});

test("同じ注文でマイページから 24 時間に 10 回まで（店の発行は数えない）", async () => {
  rows.length = 0;
  rows.push({ id: "pos1", shopId: "shop1", orderId: "1001", idempotencyKey: null, isReissue: false, source: "pos", createdAt: new Date(), printSnapshotJson: null, recipientName: null, proviso: null, amount: 1100 });
  for (let i = 0; i < 10; i++) {
    const r = await issueCustomerReceipt({ ...base, ctx: ctx(), idempotencyKey: null });
    assert.ok(r.ok);
    assert.equal(r.ok && r.issue.isReissue, true);
  }
  const over = await issueCustomerReceipt({ ...base, ctx: ctx(), idempotencyKey: null });
  assert.deepEqual(over, { ok: false, reason: "limit" });
});
