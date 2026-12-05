/**
 * マイページ（お客様アカウント）でお客様が自分の注文の領収書を出す（T さん 2026-12-06）
 *
 * ここはサーバーに依存しない計算と HTML だけ（試験できるように）。
 * Shopify・DB を読むのは app/services/customerReceipt.server.ts。
 *
 * T さんの決定（連絡帳 #39 2026-12-06 0:34）:
 * - 店で出した分もマイページで出した分も「発行済み」は共通（同じ ReceiptIssue の表）。2 回目からは「再発行」と入れる
 * - 返品・返金があった注文は返金後の金額で出す。0 円なら出さない
 * - 宛名・但し書きはお客様が入れてよい（販売用アプリでは店ごとに切り替えられる）
 */
import { createHmac, timingSafeEqual } from "node:crypto";

// ── 設定 ────────────────────────────────────────────────

export const CUSTOMER_RECEIPT_SETTINGS_KEY = "customer_receipt_settings_v1";

export type CustomerReceiptSettings = {
  /** マイページで領収書を出せるようにする（初めはオフ） */
  enabled: boolean;
  /** お客様が宛名を入れられる */
  allowRecipient: boolean;
  /** お客様が但し書きを入れられる（外すと、レシートのデザインの但し書きのまま） */
  allowProviso: boolean;
};

export const DEFAULT_CUSTOMER_RECEIPT_SETTINGS: CustomerReceiptSettings = {
  enabled: false,
  allowRecipient: true,
  allowProviso: true,
};

export function normalizeCustomerReceiptSettings(raw: unknown): CustomerReceiptSettings {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const bool = (v: unknown, def: boolean) => (typeof v === "boolean" ? v : def);
  return {
    enabled: bool(o.enabled, DEFAULT_CUSTOMER_RECEIPT_SETTINGS.enabled),
    allowRecipient: bool(o.allowRecipient, DEFAULT_CUSTOMER_RECEIPT_SETTINGS.allowRecipient),
    allowProviso: bool(o.allowProviso, DEFAULT_CUSTOMER_RECEIPT_SETTINGS.allowProviso),
  };
}

/** ReceiptIssue.source の値 */
export const RECEIPT_SOURCE_POS = "pos";
export const RECEIPT_SOURCE_CUSTOMER_ACCOUNT = "customer_account";

/** 同じ注文でマイページから 24 時間に出せる回数（いたずら・押し間違いの連打を止める） */
export const CUSTOMER_RECEIPT_DAILY_LIMIT = 10;

export const RECIPIENT_MAX_LENGTH = 60;
export const PROVISO_MAX_LENGTH = 60;

/** 入力の宛名・但し書きをそろえる（改行・制御文字を外し、長さを切る） */
export function cleanCustomerText(raw: unknown, max: number): string {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

// ── 注文 ────────────────────────────────────────────────

type Money = { shopMoney?: { amount?: string | number | null; currencyCode?: string | null } | null } | null | undefined;

export type CustomerReceiptOrder = {
  id: string;
  name: string;
  createdAt: string;
  cancelledAt?: string | null;
  displayFinancialStatus?: string | null;
  customer?: { id?: string | null } | null;
  totalPriceSet?: Money;
  totalRefundedSet?: Money;
  taxLines?: { rate?: number | null; priceSet?: Money }[] | null;
  retailLocation?: { id?: string | null; name?: string | null } | null;
};

function money(m: Money): number {
  const n = Number(m?.shopMoney?.amount ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** 数字だけの ID（gid://shopify/Order/123 → 123） */
export function numericId(raw: unknown): string {
  const s = String(raw ?? "").trim();
  const m = /(\d+)$/.exec(s);
  return m ? m[1] : "";
}

/** その注文がログイン中のお客様のものか */
export function isOrderOwnedBy(order: Pick<CustomerReceiptOrder, "customer">, customerId: string): boolean {
  const want = numericId(customerId);
  const have = numericId(order.customer?.id);
  return want !== "" && have !== "" && want === have;
}

/** 入金が済んでいない注文（領収書を出さない） */
const UNPAID_STATUSES = new Set(["PENDING", "AUTHORIZED", "VOIDED", "EXPIRED"]);

/** 返金後の金額（受け取った合計 − 返金の合計）。円未満は丸める */
export function amountAfterRefund(order: Pick<CustomerReceiptOrder, "totalPriceSet" | "totalRefundedSet">): number {
  const v = money(order.totalPriceSet) - money(order.totalRefundedSet);
  return Math.max(0, Math.round(v));
}

export type IssuableCheck =
  | { ok: true; amount: number; currency: string }
  | { ok: false; reason: "not_owner" | "unpaid" | "zero" };

/** この注文の領収書をお客様が出せるか（本人の注文・入金済み・返金後の金額が 0 円より大きい） */
export function checkIssuable(order: CustomerReceiptOrder, customerId: string): IssuableCheck {
  if (!isOrderOwnedBy(order, customerId)) return { ok: false, reason: "not_owner" };
  if (UNPAID_STATUSES.has(String(order.displayFinancialStatus ?? "").toUpperCase())) return { ok: false, reason: "unpaid" };
  const amount = amountAfterRefund(order);
  if (amount <= 0) return { ok: false, reason: "zero" };
  return { ok: true, amount, currency: order.totalPriceSet?.shopMoney?.currencyCode || "JPY" };
}

export const NOT_ISSUABLE_MESSAGES: Record<"not_owner" | "unpaid" | "zero" | "disabled" | "not_found" | "limit", string> = {
  not_owner: "この注文の領収書は、ご注文いただいたお客様のアカウントからだけ発行できます。",
  not_found: "注文が見つかりませんでした。マイページの購入履歴から開き直してください。",
  unpaid: "お支払いが済んでいないため、領収書を発行できません。",
  zero: "返品・返金により金額が 0 円のため、領収書を発行できません。",
  disabled: "このお店では、マイページから領収書を発行できません。",
  limit: "この注文の領収書を何度も発行しているため、しばらくしてからもう一度お試しください。",
};

/**
 * 税率ごとの内訳（インボイスの簡易な形: 税率ごとの対価の合計と税額）。
 * - 返金が無いとき: 注文の税の行のまま
 * - 返金があるとき: 返金後の金額の割合で各税率を小さくする（返金の明細から税率ごとに引くのではないので、目安）
 * 対価は税込。税率が 1 つなら領収書の金額そのもの、2 つ以上なら税額から逆算して、残りを最後の税率に寄せる。
 */
export type TaxBreakdownRow = { ratePercent: number; base: number; tax: number };

export function taxBreakdown(order: Pick<CustomerReceiptOrder, "taxLines" | "totalPriceSet">, amount: number): {
  rows: TaxBreakdownRow[];
  estimated: boolean;
} {
  const byRate = new Map<number, number>();
  for (const line of order.taxLines ?? []) {
    const rate = Number(line?.rate ?? 0);
    if (!Number.isFinite(rate) || rate <= 0) continue;
    const key = Math.round(rate * 10000) / 10000;
    byRate.set(key, (byRate.get(key) ?? 0) + money(line?.priceSet));
  }
  const total = money(order.totalPriceSet);
  const ratio = total > 0 ? Math.min(1, amount / total) : 1;
  const estimated = ratio < 1;
  const rates = [...byRate.keys()].sort((a, b) => b - a);
  if (rates.length === 0) return { rows: [], estimated: false };
  const rows: TaxBreakdownRow[] = rates.map((rate) => ({
    ratePercent: Math.round(rate * 1000) / 10,
    tax: Math.floor((byRate.get(rate) ?? 0) * ratio),
    base: 0,
  }));
  if (rows.length === 1) {
    rows[0].base = amount;
  } else {
    let rest = amount;
    rows.forEach((row, i) => {
      if (i === rows.length - 1) {
        row.base = Math.max(0, rest);
        return;
      }
      const r = row.ratePercent / 100;
      row.base = Math.round((row.tax * (1 + r)) / r);
      rest -= row.base;
    });
  }
  return { rows, estimated };
}

// ── 発行者（レシートのデザインの「発行者」ブロック → 領収書の設定） ─────────────

export type ReceiptIssuerInfo = {
  name: string;
  zip: string;
  address: string;
  phone: string;
  registration: string;
};

/** ブロックの値の中の {{ shop.name }} を店名にし、ほかの Liquid の書き方は外す */
function plainSetting(v: unknown, shopName: string): string {
  return String(v ?? "")
    .replace(/\{\{\s*shop\.name\s*\}\}/g, shopName)
    .replace(/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g, "")
    .replace(/<[^>]*>/g, "")
    .trim();
}

export function issuerInfo(input: {
  shopName: string;
  /** 保存したレシートのデザイン（領収書）のブロック。印字に使っていなくても読む */
  layoutBlocks?: { type?: string; hidden?: boolean; settings?: Record<string, unknown> }[] | null;
  templateData?: { companyName?: string; postalCode?: string; address?: string; address2?: string; phone?: string } | null;
}): ReceiptIssuerInfo {
  const block = (input.layoutBlocks ?? []).find((b) => b?.type === "issuer" && !b.hidden);
  if (block) {
    const s = block.settings ?? {};
    return {
      name: plainSetting(s.name, input.shopName) || input.shopName,
      zip: plainSetting(s.zip, input.shopName),
      address: plainSetting(s.address, input.shopName),
      phone: plainSetting(s.phone, input.shopName),
      registration: plainSetting(s.registration, input.shopName),
    };
  }
  const t = input.templateData ?? {};
  return {
    name: String(t.companyName ?? "").trim() || input.shopName,
    zip: String(t.postalCode ?? "").trim(),
    address: [t.address, t.address2].map((v) => String(v ?? "").trim()).filter(Boolean).join(" "),
    phone: String(t.phone ?? "").trim(),
    registration: "",
  };
}

// ── 合言葉（送信の取り違え・よそのページからの送信を止める） ─────────────

const FORM_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;

function sign(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

/** 発行のフォームに入れる合言葉（店・お客様・注文・時刻で作る。2 時間有効） */
export function makeFormToken(secret: string, input: { shop: string; customerId: string; orderId: string }, now = Date.now()): string {
  const ts = String(now);
  return `${ts}.${sign(secret, `${input.shop}|${numericId(input.customerId)}|${numericId(input.orderId)}|${ts}`)}`;
}

export function verifyFormToken(
  secret: string,
  token: unknown,
  input: { shop: string; customerId: string; orderId: string },
  now = Date.now(),
): boolean {
  const [ts, mac] = String(token ?? "").split(".");
  if (!ts || !mac || !/^\d+$/.test(ts)) return false;
  const age = now - Number(ts);
  if (age < 0 || age > FORM_TOKEN_TTL_MS) return false;
  const want = Buffer.from(sign(secret, `${input.shop}|${numericId(input.customerId)}|${numericId(input.orderId)}|${ts}`));
  const got = Buffer.from(mac);
  return want.length === got.length && timingSafeEqual(want, got);
}

// ── 画面（App Proxy で出す。テーマに包まず HTML のまま返す） ─────────────

export function escapeHtml(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function yen(n: number): string {
  return `¥${Math.round(n).toLocaleString("ja-JP")}`;
}

/** YYYY-MM-DD → 2026年12月6日 */
export function japaneseDate(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  return `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日`;
}

const PAGE_CSS = `
*{box-sizing:border-box}
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Hiragino Kaku Gothic ProN","Noto Sans JP",Meiryo,sans-serif;color:#202223;background:#f4f5f7;line-height:1.6}
.wrap{max-width:640px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:20px;margin:0 0 16px}
.card{background:#fff;border-radius:12px;padding:20px;box-shadow:0 1px 2px rgba(0,0,0,.08);margin-bottom:16px}
.row{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid #f1f1f1}
.row:last-child{border-bottom:0}
.row .k{color:#6d7175}
.amount{font-size:24px;font-weight:700}
label{display:block;font-weight:600;margin:12px 0 4px}
input[type=text]{width:100%;font-size:16px;padding:10px 12px;border:1px solid #8c9196;border-radius:8px}
.note{color:#6d7175;font-size:13px;margin:4px 0 0}
.notice{background:#eaf4ff;border:1px solid #9bcdf8;border-radius:8px;padding:12px;margin-bottom:16px}
.warn{background:#fff4e5;border:1px solid #e0b252;border-radius:8px;padding:12px}
.actions{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:20px}
.btn{display:inline-block;font-size:16px;padding:10px 20px;border-radius:8px;border:1px solid #8c9196;background:#fff;color:#202223;text-decoration:none;cursor:pointer}
.btn.primary{background:#303030;border-color:#303030;color:#fff}
.btn:disabled{opacity:.5;cursor:default}
`;

function page(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><meta name="robots" content="noindex"/><title>${escapeHtml(title)}</title><style>${PAGE_CSS}</style></head><body><div class="wrap">${body}</div></body></html>`;
}

/** 発行できないとき・ログインしていないときの画面 */
export function renderMessagePage(input: { heading: string; message: string; linkLabel?: string; linkHref?: string }): string {
  const link = input.linkHref
    ? `<div class="actions"><a class="btn primary" href="${escapeHtml(input.linkHref)}">${escapeHtml(input.linkLabel ?? "マイページに戻る")}</a></div>`
    : "";
  return page(input.heading, `<h1>${escapeHtml(input.heading)}</h1><div class="card"><p>${escapeHtml(input.message)}</p>${link}</div>`);
}

export type PriorIssue = { issueDate: string; source: string };

export function priorIssueNotice(prior: PriorIssue[]): string {
  if (prior.length === 0) return "";
  const last = prior[0];
  const where = last.source === RECEIPT_SOURCE_CUSTOMER_ACCOUNT ? "マイページ" : "お店";
  return `この注文は ${japaneseDate(last.issueDate)} に${where}で領収書を発行しています。これから発行する領収書には「再発行」と入ります。`;
}

/** 宛名・但し書きを入れて発行する画面 */
export function renderIssueFormPage(input: {
  actionPath: string;
  orderName: string;
  orderDate: string;
  amount: number;
  locationName: string;
  prior: PriorIssue[];
  defaultProviso: string;
  recipientSuffix: string;
  allowRecipient: boolean;
  allowProviso: boolean;
  formToken: string;
  idempotencyKey: string;
  backHref: string;
}): string {
  const notice = priorIssueNotice(input.prior);
  const recipient = input.allowRecipient
    ? `<label for="recipient">宛名</label><input type="text" id="recipient" name="recipientName" maxlength="${RECIPIENT_MAX_LENGTH}" autocomplete="organization" placeholder="例: 株式会社〇〇"/><p class="note">領収書には「宛名 ${escapeHtml(input.recipientSuffix)}」と入ります。空のままでも発行できます。</p>`
    : "";
  const proviso = input.allowProviso
    ? `<label for="proviso">但し書き</label><input type="text" id="proviso" name="proviso" maxlength="${PROVISO_MAX_LENGTH}" value="${escapeHtml(input.defaultProviso)}"/>`
    : `<div class="row"><span class="k">但し書き</span><span>${escapeHtml(input.defaultProviso)}</span></div>`;
  const body = `
<h1>領収書の発行</h1>
${notice ? `<div class="notice">${escapeHtml(notice)}</div>` : ""}
<div class="card">
  <div class="row"><span class="k">注文番号</span><span>${escapeHtml(input.orderName)}</span></div>
  <div class="row"><span class="k">ご購入日</span><span>${escapeHtml(japaneseDate(input.orderDate))}</span></div>
  ${input.locationName ? `<div class="row"><span class="k">ご購入店</span><span>${escapeHtml(input.locationName)}</span></div>` : ""}
  <div class="row"><span class="k">金額</span><span class="amount">${escapeHtml(yen(input.amount))}</span></div>
  <p class="note">返品・返金があった注文は、返金後の金額です。</p>
</div>
<form method="post" action="${escapeHtml(input.actionPath)}" class="card" onsubmit="var b=this.querySelector('button[type=submit]');if(b){b.disabled=true;b.textContent='発行しています…';}">
  <input type="hidden" name="formToken" value="${escapeHtml(input.formToken)}"/>
  <input type="hidden" name="idempotencyKey" value="${escapeHtml(input.idempotencyKey)}"/>
  ${recipient}
  ${proviso}
  <div class="actions">
    <a class="btn" href="${escapeHtml(input.backHref)}">戻る</a>
    <button type="submit" class="btn primary">領収書を発行</button>
  </div>
</form>`;
  return page("領収書の発行", body);
}

/** A4 の領収書（ブラウザで印刷・PDF で保存する） */
export function renderA4ReceiptPage(input: {
  receiptNumber: string;
  issueDate: string;
  recipientName: string;
  recipientSuffix: string;
  amount: number;
  proviso: string;
  isReissue: boolean;
  reissueLabel: string;
  tax: { rows: TaxBreakdownRow[]; estimated: boolean };
  orderName: string;
  orderDate: string;
  locationName: string;
  issuer: ReceiptIssuerInfo;
  backHref: string;
}): string {
  const taxRows = input.tax.rows
    .map((r) => `<tr><td>${escapeHtml(`${r.ratePercent}%対象`)}</td><td class="num">${escapeHtml(yen(r.base))}</td><td>うち消費税</td><td class="num">${escapeHtml(yen(r.tax))}</td></tr>`)
    .join("");
  const issuerLines = [
    input.issuer.name,
    input.issuer.zip ? (input.issuer.zip.startsWith("〒") ? input.issuer.zip : `〒${input.issuer.zip}`) : "",
    input.issuer.address,
    input.issuer.phone ? (/^(TEL|電話)/i.test(input.issuer.phone) ? input.issuer.phone : `TEL ${input.issuer.phone}`) : "",
    input.issuer.registration,
  ].filter(Boolean);
  const css = `
*{box-sizing:border-box}
@page{size:A4 portrait;margin:18mm}
body{margin:0;background:#f4f5f7;color:#111;font-family:"Hiragino Mincho ProN","Yu Mincho","Noto Serif JP",serif}
.bar{max-width:210mm;margin:0 auto;padding:16px;display:flex;justify-content:space-between;align-items:center;gap:12px;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif}
.bar p{margin:0;color:#6d7175;font-size:13px}
.btn{display:inline-block;font-size:16px;padding:10px 20px;border-radius:8px;border:1px solid #8c9196;background:#fff;color:#202223;text-decoration:none;cursor:pointer;white-space:nowrap}
.btn.primary{background:#303030;border-color:#303030;color:#fff}
.sheet{width:210mm;max-width:100%;min-height:148mm;margin:0 auto 32px;background:#fff;padding:16mm 18mm;box-shadow:0 1px 4px rgba(0,0,0,.12)}
.top{display:flex;justify-content:space-between;align-items:flex-start;font-size:12pt}
.reissue{display:inline-block;border:2px solid #c00;color:#c00;padding:2px 10px;font-weight:700;letter-spacing:.2em}
h1{text-align:center;font-size:26pt;letter-spacing:.8em;margin:8mm 0 10mm;padding-left:.8em}
.to{font-size:16pt;border-bottom:1px solid #111;padding-bottom:2mm;width:60%;min-height:12mm}
.amount{margin:10mm auto 4mm;width:75%;text-align:center;font-size:24pt;font-weight:700;border-top:2px solid #111;border-bottom:2px solid #111;padding:3mm 0}
.proviso{width:75%;margin:0 auto;font-size:12pt}
.received{width:75%;margin:3mm auto 0;font-size:12pt}
.bottom{display:flex;justify-content:space-between;gap:10mm;margin-top:12mm;font-size:10.5pt}
table{border-collapse:collapse}
td{padding:1mm 2mm 1mm 0}
td.num{text-align:right;font-variant-numeric:tabular-nums}
.issuer{text-align:right;line-height:1.7}
.small{font-size:9pt;color:#444;margin-top:2mm}
@media print{body{background:#fff}.bar{display:none}.sheet{box-shadow:none;margin:0;width:auto;min-height:0;padding:0}}
@media (max-width:640px){.sheet{padding:8mm 6mm}h1{font-size:20pt}.to,.amount,.proviso,.received{width:100%}.bottom{flex-direction:column}.issuer{text-align:left}}
`;
  const body = `
<div class="bar"><p>印刷するときは「印刷・PDF で保存」を押してください。</p><span><a class="btn" href="${escapeHtml(input.backHref)}">マイページに戻る</a> <button type="button" class="btn primary" onclick="window.print()">印刷・PDF で保存</button></span></div>
<div class="sheet">
  <div class="top"><div>${input.isReissue ? `<span class="reissue">${escapeHtml(input.reissueLabel || "再発行")}</span>` : ""}</div><div>No. ${escapeHtml(input.receiptNumber)}<br/>発行日 ${escapeHtml(japaneseDate(input.issueDate))}</div></div>
  <h1>領収書</h1>
  <div class="to">${escapeHtml(input.recipientName)}　${escapeHtml(input.recipientSuffix)}</div>
  <div class="amount">${escapeHtml(yen(input.amount))} −</div>
  <div class="proviso">但し　${escapeHtml(input.proviso)}</div>
  <div class="received">上記正に領収いたしました。</div>
  <div class="bottom">
    <div>
      ${taxRows ? `<table><tbody>${taxRows}</tbody></table>${input.tax.estimated ? `<div class="small">※ 返品・返金後の金額に合わせた税額です。</div>` : ""}` : ""}
      <table><tbody>
        <tr><td>注文番号</td><td>${escapeHtml(input.orderName)}</td></tr>
        <tr><td>ご購入日</td><td>${escapeHtml(japaneseDate(input.orderDate))}</td></tr>
        ${input.locationName ? `<tr><td>ご購入店</td><td>${escapeHtml(input.locationName)}</td></tr>` : ""}
      </tbody></table>
    </div>
    <div class="issuer">${issuerLines.map((l) => `<div>${escapeHtml(l)}</div>`).join("")}</div>
  </div>
</div>`;
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><meta name="robots" content="noindex"/><title>領収書 ${escapeHtml(input.orderName)}</title><style>${css}</style></head><body>${body}</body></html>`;
}
