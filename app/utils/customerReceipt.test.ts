/**
 * マイページから領収書を出す（T さん 2026-12-06）の試験
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  amountAfterRefund,
  checkIssuable,
  cleanCustomerText,
  issuerInfo,
  isOrderOwnedBy,
  normalizeCustomerReceiptSettings,
  priorIssueNotice,
  renderA4ReceiptPage,
  renderIssueFormPage,
  taxBreakdown,
  type CustomerReceiptOrder,
} from "./customerReceipt";
import { makeFormToken, verifyFormToken } from "./customerReceiptToken.server";

const m = (amount: number | string) => ({ shopMoney: { amount: String(amount), currencyCode: "JPY" } });

function order(over: Partial<CustomerReceiptOrder> = {}): CustomerReceiptOrder {
  return {
    id: "gid://shopify/Order/1001",
    name: "#1001",
    createdAt: "2026-12-01T03:00:00Z",
    displayFinancialStatus: "PAID",
    customer: { id: "gid://shopify/Customer/55" },
    totalPriceSet: m(11000),
    totalRefundedSet: m(0),
    taxLines: [{ rate: 0.1, priceSet: m(1000) }],
    retailLocation: { id: "gid://shopify/Location/9", name: "梅田店" },
    ...over,
  };
}

test("設定: 初めはオフ・宛名と但し書きは入れられる。おかしな値は既定に戻す", () => {
  assert.deepEqual(normalizeCustomerReceiptSettings(null), { enabled: false, allowRecipient: true, allowProviso: true });
  assert.deepEqual(normalizeCustomerReceiptSettings({ enabled: true, allowProviso: false, allowRecipient: "x" }), {
    enabled: true,
    allowRecipient: true,
    allowProviso: false,
  });
});

test("本人の注文だけ: 数字の ID でも gid でも同じお客様なら通す", () => {
  assert.equal(isOrderOwnedBy(order(), "55"), true);
  assert.equal(isOrderOwnedBy(order(), "gid://shopify/Customer/55"), true);
  assert.equal(isOrderOwnedBy(order(), "56"), false);
  assert.equal(isOrderOwnedBy(order({ customer: null }), "55"), false);
  assert.equal(isOrderOwnedBy(order(), ""), false);
});

test("返金後の金額: 受け取った合計 − 返金。0 円なら出さない", () => {
  assert.equal(amountAfterRefund(order({ totalRefundedSet: m(3300) })), 7700);
  assert.deepEqual(checkIssuable(order({ totalRefundedSet: m(3300) }), "55"), { ok: true, amount: 7700, currency: "JPY" });
  assert.deepEqual(checkIssuable(order({ totalRefundedSet: m(11000) }), "55"), { ok: false, reason: "zero" });
  assert.deepEqual(checkIssuable(order(), "56"), { ok: false, reason: "not_owner" });
  assert.deepEqual(checkIssuable(order({ displayFinancialStatus: "PENDING" }), "55"), { ok: false, reason: "unpaid" });
});

test("税の内訳: 返金なしは注文の税のまま、返金ありは割合で小さくして目安の印を付ける", () => {
  assert.deepEqual(taxBreakdown(order(), 11000), { rows: [{ ratePercent: 10, base: 11000, tax: 1000 }], estimated: false });
  const half = taxBreakdown(order(), 5500);
  assert.equal(half.estimated, true);
  assert.deepEqual(half.rows, [{ ratePercent: 10, base: 5500, tax: 500 }]);
  // 10% と 8%（軽減）: 10% の対価は税額から逆算、残りを 8% に寄せる
  const mixed = taxBreakdown(
    order({ totalPriceSet: m(3280), taxLines: [{ rate: 0.08, priceSet: m(160) }, { rate: 0.1, priceSet: m(100) }] }),
    3280,
  );
  assert.deepEqual(mixed.rows, [
    { ratePercent: 10, base: 1100, tax: 100 },
    { ratePercent: 8, base: 2180, tax: 160 },
  ]);
  assert.deepEqual(taxBreakdown(order({ taxLines: [] }), 11000), { rows: [], estimated: false });
});

test("発行者: レシートのデザインの発行者ブロックを使い、無ければ領収書の設定", () => {
  const fromLayout = issuerInfo({
    shopName: "Ciara",
    layoutBlocks: [{ type: "issuer", settings: { name: "{{ shop.name }} 株式会社", zip: "530-0001", address: "大阪市北区", phone: "06-0000-0000", registration: "登録番号：T1234567890123" } }],
  });
  assert.deepEqual(fromLayout, { name: "Ciara 株式会社", zip: "530-0001", address: "大阪市北区", phone: "06-0000-0000", registration: "登録番号：T1234567890123" });
  const hidden = issuerInfo({ shopName: "Ciara", layoutBlocks: [{ type: "issuer", hidden: true, settings: { name: "X" } }], templateData: { companyName: "", address: "東京都", address2: "1-1" } });
  assert.equal(hidden.name, "Ciara");
  assert.equal(hidden.address, "東京都 1-1");
});

test("合言葉: 同じ店・お客様・注文で 2 時間だけ通る", () => {
  const who = { shop: "s.myshopify.com", customerId: "55", orderId: "1001" };
  const t = makeFormToken("secret", who, 1_000_000);
  assert.equal(verifyFormToken("secret", t, who, 1_000_000 + 60_000), true);
  assert.equal(verifyFormToken("secret", t, { ...who, customerId: "56" }, 1_000_000), false);
  assert.equal(verifyFormToken("secret", t, { ...who, orderId: "1002" }, 1_000_000), false);
  assert.equal(verifyFormToken("other", t, who, 1_000_000), false);
  assert.equal(verifyFormToken("secret", t, who, 1_000_000 + 2 * 60 * 60 * 1000 + 1), false);
  assert.equal(verifyFormToken("secret", "abc", who), false);
});

test("入力: 改行・制御文字を外して長さを切る", () => {
  assert.equal(cleanCustomerText("  株式会社\nテスト\t ", 60), "株式会社 テスト");
  assert.equal(cleanCustomerText("あ".repeat(80), 60).length, 60);
});

test("前の発行の案内: 店・マイページどちらでも再発行と伝える", () => {
  assert.equal(priorIssueNotice([]), "");
  assert.equal(
    priorIssueNotice([{ issueDate: "2026-12-03", source: "pos" }]),
    "この注文は 2026年12月3日 にお店で領収書を発行しています。これから発行する領収書には「再発行」と入ります。",
  );
  assert.match(priorIssueNotice([{ issueDate: "2026-12-04", source: "customer_account" }]), /マイページで/);
});

test("画面: 入力した値は HTML として書き出さない。再発行の印と登録番号が入る", () => {
  const form = renderIssueFormPage({
    actionPath: "/apps/member-card/receipt?order=1001",
    orderName: "#1001",
    orderDate: "2026-12-01",
    amount: 7700,
    locationName: "梅田店",
    prior: [],
    defaultProviso: "お買上品代として",
    recipientSuffix: "様",
    allowRecipient: true,
    allowProviso: false,
    formToken: "t",
    idempotencyKey: "k",
    backHref: "/account",
  });
  assert.match(form, /¥7,700/);
  assert.doesNotMatch(form, /name="proviso"/);
  const a4 = renderA4ReceiptPage({
    receiptNumber: "#1001",
    issueDate: "2026-12-06",
    recipientName: "<script>alert(1)</script>",
    recipientSuffix: "様",
    amount: 7700,
    proviso: "お買上品代として",
    isReissue: true,
    reissueLabel: "再発行",
    tax: { rows: [{ ratePercent: 10, base: 7700, tax: 700 }], estimated: true },
    orderName: "#1001",
    orderDate: "2026-12-01",
    locationName: "梅田店",
    issuer: { name: "Ciara", zip: "530-0001", address: "大阪市", phone: "06", registration: "登録番号：T1234567890123" },
    backHref: "/account",
  });
  assert.doesNotMatch(a4, /<script>alert/);
  assert.match(a4, /&lt;script&gt;/);
  assert.match(a4, /class="reissue">再発行</);
  assert.match(a4, /登録番号：T1234567890123/);
  assert.match(a4, /2026年12月6日/);
  assert.match(a4, /返品・返金後の金額に合わせた税額/);
});

test("A4 のデザイン: 保存した値を読む。危ない URL・CSS は捨て、範囲の外は寄せる", async () => {
  const { normalizeCustomerReceiptDesign, designProblems, DEFAULT_CUSTOMER_RECEIPT_DESIGN } = await import("./customerReceipt");
  assert.deepEqual(normalizeCustomerReceiptDesign(null), DEFAULT_CUSTOMER_RECEIPT_DESIGN);
  const d = normalizeCustomerReceiptDesign({
    title: "領収証\n", fontFamily: "sans", fontSizePt: 99, logoUrl: "javascript:alert(1)",
    customCss: "body{background:url(https://x/y.png)}", issuerAlign: "left", reissueColor: "black",
  });
  assert.equal(d.title, "領収証");
  assert.equal(d.fontFamily, "sans");
  assert.equal(d.fontSizePt, 18);
  assert.equal(d.logoUrl, "");
  assert.equal(d.customCss, "");
  assert.equal(d.issuerAlign, "left");
  assert.deepEqual(designProblems({ title: "領収書", logoUrl: "http://x/a.png", customCss: "</style><script>" }), [
    "ロゴの URL は https:// で始まる画像の URL にしてください。",
    "CSS に、外のファイルの読み込み（url()・@import）や </style> は書けません。",
  ]);
  assert.deepEqual(designProblems({ title: " ", logoUrl: "https://cdn.shopify.com/a.png", customCss: ".sheet{padding:0}" }), ["表題を入れてください。"]);
});

test("A4 のデザインを紙面に当てる: 表題・項目の出し入れ・ロゴ・印の枠・いちばん下の文", async () => {
  const { normalizeCustomerReceiptDesign, SAMPLE_A4_INPUT } = await import("./customerReceipt");
  const design = normalizeCustomerReceiptDesign({
    title: "領収証", showTax: false, showLocation: false, amountSuffix: "也", logoUrl: "https://cdn.shopify.com/logo.png",
    showStamp: true, stampLabel: "担当", footerNote: "お問い合わせ: 06-0000-0000", provisoPrefix: "",
  });
  const html = renderA4ReceiptPage({ ...SAMPLE_A4_INPUT, design, preview: true });
  assert.match(html, /<h1>領収証<\/h1>/);
  assert.doesNotMatch(html, /うち消費税/);
  assert.doesNotMatch(html, /ご購入店/);
  assert.match(html, /¥12,100 也/);
  assert.match(html, /<img class="logo" src="https:\/\/cdn.shopify.com\/logo.png"/);
  assert.match(html, /class="stamp">担当</);
  assert.match(html, /お問い合わせ: 06-0000-0000/);
  assert.doesNotMatch(html, /印刷・PDF で保存/);
  assert.doesNotMatch(html, /但し　/);
});
