import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  collectStaffNames,
  computeReceiptExtras,
  DEFAULT_STANDARD_RECEIPT_EXTRAS,
  factsFromWebhookPayload,
  footerLiquidSnippet,
  isPosOrderPayload,
  normalizeHolidays,
  normalizeStandardReceiptExtras,
  ymdInZone,
  type ReceiptExtrasOrderFacts,
} from "./standardReceiptExtras";

const on = normalizeStandardReceiptExtras({ enabled: true });

function facts(patch: Partial<ReceiptExtrasOrderFacts> = {}): ReceiptExtrasOrderFacts {
  return {
    createdYmd: "2027-01-06",
    hasShipping: true,
    hasRefund: false,
    lineProperties: [],
    posStaffName: null,
    ...patch,
  };
}

describe("標準のレシートに足す文: 設定", () => {
  it("既定はオフ。オフなら何も出さない", () => {
    assert.equal(DEFAULT_STANDARD_RECEIPT_EXTRAS.enabled, false);
    assert.equal(normalizeStandardReceiptExtras(null).enabled, false);
    const r = computeReceiptExtras(normalizeStandardReceiptExtras({}), facts({ lineProperties: [[{ key: "スタッフ", value: "山田" }]] }));
    assert.deepEqual(r, { shipEstimate: "", staffList: "" });
  });

  it("既定の営業日は 4〜7、祝日は 2026・2027 年が入っている", () => {
    assert.equal(on.startDays, 4);
    assert.equal(on.endDays, 7);
    assert.ok(on.holidays.includes("2026-05-06"));
    assert.ok(on.holidays.includes("2027-03-22"));
    assert.ok(on.holidays.includes("2027-11-23"));
  });

  it("営業日は 1〜30 に収め、あとまでがあとからより小さければそろえる", () => {
    const s = normalizeStandardReceiptExtras({ enabled: true, startDays: 9, endDays: 3 });
    assert.equal(s.startDays, 9);
    assert.equal(s.endDays, 9);
    assert.equal(normalizeStandardReceiptExtras({ startDays: 0 }).startDays, 1);
    assert.equal(normalizeStandardReceiptExtras({ endDays: 99 }).endDays, 30);
  });

  it("休みの日は YYYY-MM-DD にそろえ、重ねず並べる", () => {
    assert.deepEqual(normalizeHolidays(["2027/1/8", "2027-01-08", " 2026-12-31 ", "あした", "2027-13-01"]), ["2026-12-31", "2027-01-08"]);
    assert.deepEqual(normalizeStandardReceiptExtras({ holidays: [] }).holidays, []);
  });

  it("文言の改行は 1 行にする", () => {
    assert.equal(normalizeStandardReceiptExtras({ staffPrefix: "担当\n：" }).staffPrefix, "担当 ：");
  });
});

describe("標準のレシートに足す文: 発送予定日", () => {
  it("次の日から数え、土日と祝日を除いて 4〜7 営業日", () => {
    // 2027-01-06（水）→ 7 木①・8 金②・(9 土・10 日・11 成人の日)・12 火③・13 水④ … 14⑤・15⑥・(16・17)・18 月⑦
    const r = computeReceiptExtras(on, facts());
    assert.equal(r.shipEstimate, "発送予定日：2027年01月13日〜2027年01月18日頃");
  });

  it("配送先が無い注文・返金がある注文には出さない", () => {
    assert.equal(computeReceiptExtras(on, facts({ hasShipping: false })).shipEstimate, "");
    assert.equal(computeReceiptExtras(on, facts({ hasRefund: true })).shipEstimate, "");
  });

  it("店の休みを足すと、その日も数えない", () => {
    const s = normalizeStandardReceiptExtras({ enabled: true, holidays: [...on.holidays, "2027-01-07"] });
    assert.equal(computeReceiptExtras(s, facts()).shipEstimate, "発送予定日：2027年01月14日〜2027年01月19日頃");
  });

  it("文言と営業日を変えられる。出さない設定なら出さない", () => {
    const s = normalizeStandardReceiptExtras({ enabled: true, startDays: 1, endDays: 2, shipTemplate: "{from}から{to}までに発送" });
    assert.equal(computeReceiptExtras(s, facts()).shipEstimate, "2027年01月07日から2027年01月08日までに発送");
    const off = normalizeStandardReceiptExtras({ enabled: true, showShipEstimate: false });
    assert.equal(computeReceiptExtras(off, facts()).shipEstimate, "");
  });
});

describe("標準のレシートに足す文: スタッフ一覧", () => {
  const props = [
    [{ key: "スタッフ", value: "山田" }, { key: "色", value: "赤" }],
    [{ key: "担当スタッフ", value: "佐藤" }],
    [{ key: "Staff", value: "山田" }],
    [{ key: "販売スタッフ", value: " 田中  花子 " }],
    [{ key: "staff", value: "" }],
  ];

  it("決めたプロパティの名前を重ねずに「 / 」でつなぐ（大文字小文字は区別しない）", () => {
    assert.deepEqual(collectStaffNames(on.staffPropertyKeys, props), ["山田", "佐藤", "田中 花子"]);
    assert.equal(computeReceiptExtras(on, facts({ lineProperties: props })).staffList, "スタッフ：山田 / 佐藤 / 田中 花子");
  });

  it("明細に無ければ POS のスタッフ。設定で止められる。どちらも無ければ出さない", () => {
    assert.equal(computeReceiptExtras(on, facts({ posStaffName: "鈴木" })).staffList, "スタッフ：鈴木");
    const noFallback = normalizeStandardReceiptExtras({ enabled: true, fallbackToPosStaff: false });
    assert.equal(computeReceiptExtras(noFallback, facts({ posStaffName: "鈴木" })).staffList, "");
    assert.equal(computeReceiptExtras(on, facts()).staffList, "");
  });

  it("明細に名前があれば POS のスタッフは出さない。返品のレシートでもスタッフは出す", () => {
    const r = computeReceiptExtras(on, facts({ lineProperties: [[{ key: "スタッフ", value: "山田" }]], posStaffName: "鈴木", hasRefund: true }));
    assert.equal(r.staffList, "スタッフ：山田");
    assert.equal(r.shipEstimate, "");
  });
});

describe("標準のレシートに足す文: 注文の読み方", () => {
  it("知らせの created_at は店の時差のまま日付にする", () => {
    assert.equal(ymdInZone("2027-01-06T23:30:00+09:00", null), "2027-01-06");
    assert.equal(ymdInZone("2027-01-06T14:30:00Z", "Asia/Tokyo"), "2027-01-06");
    assert.equal(ymdInZone("2027-01-06T15:30:00Z", "Asia/Tokyo"), "2027-01-07");
    assert.equal(ymdInZone("", "Asia/Tokyo"), "");
  });

  it("POS の注文だけ", () => {
    assert.equal(isPosOrderPayload({ source_name: "pos" }), true);
    assert.equal(isPosOrderPayload({ source_name: "web" }), false);
    assert.equal(isPosOrderPayload(null), false);
  });

  it("知らせから配送先・返金・明細のプロパティ・POS のスタッフを読む", () => {
    const f = factsFromWebhookPayload(
      {
        created_at: "2027-01-06T10:00:00+09:00",
        shipping_address: { address1: "大阪市" },
        refunds: [],
        user_id: 123,
        line_items: [{ properties: [{ name: "スタッフ", value: "山田" }] }, { properties: null }],
      },
      { "123": "鈴木" },
    );
    assert.deepEqual(f, {
      createdYmd: "2027-01-06",
      hasShipping: true,
      hasRefund: false,
      lineProperties: [[{ key: "スタッフ", value: "山田" }], []],
      posStaffName: "鈴木",
    });
    const g = factsFromWebhookPayload({ created_at: "2027-01-06T10:00:00+09:00", shipping_lines: [{}], refunds: [{}] }, {});
    assert.equal(g.hasShipping, true);
    assert.equal(g.hasRefund, true);
    assert.equal(g.posStaffName, null);
  });

  it("貼る文は assign・capture を使わない", () => {
    const s = footerLiquidSnippet();
    assert.ok(s.includes("order.metafields.pos.receipt_ship_estimate"));
    assert.ok(s.includes("order.metafields.pos.receipt_staff_list"));
    assert.ok(!/assign|capture|include|render|style/.test(s));
  });
});

describe("標準のレシートに足す文: POS の裏の知らせ", async () => {
  const { shouldNotify } = await import("../../extensions/common/receiptExtrasApi.js");
  it("販売で注文の番号があるときだけ知らせる", () => {
    assert.equal(shouldNotify({ transactionType: "Sale", orderId: 123 }), "123");
    assert.equal(shouldNotify({ transactionType: "Sale", orderId: "gid://shopify/Order/9" }), "9");
    assert.equal(shouldNotify({ transactionType: "Sale" }), null);
    assert.equal(shouldNotify({ transactionType: "Return", orderId: 1 }), null);
    assert.equal(shouldNotify({ transactionType: "Exchange", orderId: 1 }), null);
    assert.equal(shouldNotify({ transactionType: "Reprint", orderId: 1 }), null);
    assert.equal(shouldNotify(null), null);
  });
});
