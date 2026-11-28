import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  encodeReceiptPrintSnapshot,
  receiptIssueDateInTimeZone,
  parseReceiptPrintSnapshot,
  redactReceiptPrintSnapshot,
  renderReceiptHtmlByPaperWidth,
  storedReceiptIssueDate,
  REDACTED_RECIPIENT_NAME,
} from "./receiptPrintSnapshot.server";
import { redactReceiptIssuesForOrders, type ReceiptRedactDb } from "./receiptRedact.server";

const row = {
  recipientName: "山田太郎",
  proviso: "お品代として",
  amount: "12345",
  currency: "JPY",
  createdAt: new Date("2026-11-20T03:00:00Z"),
  orderName: "#1001",
};
const templateData = { companyName: "発行時会社", address: "発行時住所", phone: "00-0000-0000", showOrderNumber: true, showDate: true };

function issuedSnapshot() {
  return encodeReceiptPrintSnapshot({
    locationName: "発行時店舗",
    templateData,
    issueDate: "2026-11-20",
    renderedHtmlByPaperWidth: renderReceiptHtmlByPaperWidth(row, "発行時店舗", templateData, "2026-11-20"),
  });
}

describe("お客様の削除の依頼で領収書の宛名を消す", () => {
  it("発行時の紙面には宛名が入っている（前提）", () => {
    const snap = parseReceiptPrintSnapshot(issuedSnapshot());
    assert.ok(snap);
    assert.match(snap.renderedHtmlByPaperWidth[58], /山田太郎/);
    assert.match(snap.renderedHtmlByPaperWidth[80], /山田太郎/);
  });

  it("削除のあとの紙面（刷り直しで出るもの）に宛名が出ない。会社・店・金額・注文番号は発行時のまま", () => {
    const redacted = parseReceiptPrintSnapshot(redactReceiptPrintSnapshot(issuedSnapshot(), row, "Asia/Tokyo"));
    assert.ok(redacted, "読める紙面のまま残す");
    for (const width of [58, 80] as const) {
      const html = redacted.renderedHtmlByPaperWidth[width];
      assert.doesNotMatch(html, /山田太郎/);
      assert.doesNotMatch(html, /redacted/);
      assert.match(html, /発行時会社/);
      assert.match(html, /発行時店舗/);
      assert.match(html, /12,345/);
      assert.match(html, /#1001/);
    }
  });

  it("読めない紙面・無い紙面は残さない（null）", () => {
    assert.equal(redactReceiptPrintSnapshot("{broken", row, "Asia/Tokyo"), null);
    assert.equal(redactReceiptPrintSnapshot(null, row, "Asia/Tokyo"), null);
  });

  it("その注文の全部の発行（再発行も）で、宛名の列と紙面の両方を書き換える", async () => {
    const updates: Array<{ id: string; recipientName: string; printSnapshotJson: string | null }> = [];
    let findWhere: unknown = null;
    const db = {
      receiptIssue: {
        async findMany(args: { where: unknown }) {
          findWhere = args.where;
          return [
            { id: "r1", ...row, printSnapshotJson: issuedSnapshot() },
            { id: "r2", ...row, printSnapshotJson: null },
          ];
        },
        async update(args: { where: { id: string }; data: { recipientName: string; printSnapshotJson: string | null } }) {
          updates.push({ id: args.where.id, ...args.data });
          return {};
        },
      },
    } as unknown as ReceiptRedactDb;
    const n = await redactReceiptIssuesForOrders(db, "shop1", ["1001", "gid://shopify/Order/1001"], "Asia/Tokyo");
    assert.equal(n, 2);
    assert.deepEqual(findWhere, { shopId: "shop1", orderId: { in: ["1001", "gid://shopify/Order/1001"] } });
    assert.deepEqual(updates.map((u) => [u.id, u.recipientName]), [["r1", REDACTED_RECIPIENT_NAME], ["r2", REDACTED_RECIPIENT_NAME]]);
    assert.ok(updates[0].printSnapshotJson);
    assert.doesNotMatch(updates[0].printSnapshotJson, /山田太郎/);
    assert.equal(updates[1].printSnapshotJson, null);
  });

  it("注文が無ければ何もしない", async () => {
    const db = { receiptIssue: { findMany: async () => { throw new Error("呼ばない"); }, update: async () => { throw new Error("呼ばない"); } } } as unknown as ReceiptRedactDb;
    assert.equal(await redactReceiptIssuesForOrders(db, "shop1", [], "Asia/Tokyo"), 0);
  });

  it("削除で作り直すときも発行日は変えない（紙面に残った日を使う）", () => {
    const redacted = parseReceiptPrintSnapshot(redactReceiptPrintSnapshot(issuedSnapshot(), row, "UTC"));
    assert.ok(redacted);
    assert.equal(redacted.issueDate, "2026-11-20");
  });
});

describe("領収書の発行日は店のタイムゾーンの暦日", () => {
  it("日本時間 0:00〜8:59 に発行しても前の日にならない", () => {
    // 2026-11-24 08:30 JST = 2026-11-23 23:30 UTC
    const at = new Date("2026-11-23T23:30:00Z");
    assert.equal(at.toISOString().slice(0, 10), "2026-11-23", "前提: UTC の日付では前の日");
    assert.equal(receiptIssueDateInTimeZone(at, "Asia/Tokyo"), "2026-11-24");
  });
  it("日本時間 9:00 以降は UTC と同じ日", () => {
    assert.equal(receiptIssueDateInTimeZone(new Date("2026-11-24T00:30:00Z"), "Asia/Tokyo"), "2026-11-24");
  });
  it("紙面に印字する日付も店の暦日", () => {
    const at = new Date("2026-11-23T23:30:00Z");
    const html = renderReceiptHtmlByPaperWidth({ ...row, createdAt: at }, "店", templateData, receiptIssueDateInTimeZone(at, "Asia/Tokyo"))[80];
    assert.match(html, /2026.?11.?24|2026年11月24日/);
    assert.doesNotMatch(html, /2026.?11.?23|2026年11月23日/);
  });
  it("古い紙面（発行日なし）を作り直すときは店のタイムゾーンで出す", () => {
    const at = new Date("2026-11-23T23:30:00Z");
    const old = encodeReceiptPrintSnapshot({
      locationName: "店",
      templateData,
      renderedHtmlByPaperWidth: renderReceiptHtmlByPaperWidth({ ...row, createdAt: at }, "店", templateData, "2026-11-23"),
    });
    assert.equal(parseReceiptPrintSnapshot(old)?.issueDate, undefined);
    const redacted = parseReceiptPrintSnapshot(redactReceiptPrintSnapshot(old, { ...row, createdAt: at }, "Asia/Tokyo"));
    assert.equal(redacted?.issueDate, "2026-11-24");
  });
});

describe("発行済みの領収書の発行日は、紙面に残っている日を使う", () => {
  // 2026-11-24 08:30 JST に Asia/Tokyo で発行し、紙面に 2026-11-24 を保存した
  const at = new Date("2026-11-23T23:30:00Z");
  const saved = encodeReceiptPrintSnapshot({
    locationName: "店",
    templateData,
    issueDate: "2026-11-24",
    renderedHtmlByPaperWidth: renderReceiptHtmlByPaperWidth({ ...row, createdAt: at }, "店", templateData, "2026-11-24"),
  });
  it("保存した日付があれば、あとで店のタイムゾーンを変えても同じ日", () => {
    assert.equal(storedReceiptIssueDate(saved, at, "UTC"), "2026-11-24");
    assert.equal(storedReceiptIssueDate(saved, at, "Asia/Tokyo"), "2026-11-24");
    // 削除の作り直しとも同じ日
    assert.equal(parseReceiptPrintSnapshot(redactReceiptPrintSnapshot(saved, { ...row, createdAt: at }, "UTC"))?.issueDate, "2026-11-24");
  });
  it("古い紙面（日付なし）は店のタイムゾーンで出す", () => {
    const old = encodeReceiptPrintSnapshot({
      locationName: "店",
      templateData,
      renderedHtmlByPaperWidth: renderReceiptHtmlByPaperWidth({ ...row, createdAt: at }, "店", templateData, "2026-11-23"),
    });
    assert.equal(storedReceiptIssueDate(old, at, "Asia/Tokyo"), "2026-11-24");
    assert.equal(storedReceiptIssueDate(old, at, "UTC"), "2026-11-23");
  });
  it("紙面なし・読めない紙面は店のタイムゾーンで出す", () => {
    assert.equal(storedReceiptIssueDate(null, at, "Asia/Tokyo"), "2026-11-24");
    assert.equal(storedReceiptIssueDate("{broken", at, "Asia/Tokyo"), "2026-11-24");
  });
});
