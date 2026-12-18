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
  /** 注文したときの合計（返品・編集の前） */
  totalPriceSet?: Money;
  totalRefundedSet?: Money;
  /** 返品・編集のあとの合計 */
  currentTotalPriceSet?: Money;
  /** 受け取った額 − 返金した額 */
  netPaymentSet?: Money;
  taxLines?: { rate?: number | null; priceSet?: Money }[] | null;
  /** 返品・編集のあとの税 */
  currentTaxLines?: { rate?: number | null; priceSet?: Money }[] | null;
  retailLocation?: { id?: string | null; name?: string | null } | null;
};

function money(m: Money): number {
  const n = Number(m?.shopMoney?.amount ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function hasMoney(m: Money): boolean {
  return m?.shopMoney?.amount !== undefined && m?.shopMoney?.amount !== null && m?.shopMoney?.amount !== "";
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

/** 入金が済んでいない注文（一部だけの入金も含む。領収書を出さない。T 2026-12-06） */
const UNPAID_STATUSES = new Set(["PENDING", "AUTHORIZED", "PARTIALLY_PAID", "VOIDED", "EXPIRED"]);

/**
 * 返金後の金額（T 2026-12-06）。次の小さいほう（円未満は丸める）:
 * - 受け取った額 − 返金した額（netPaymentSet。読めなければ 注文の合計 − 返金の合計）
 * - 返品・編集のあとの合計（currentTotalPriceSet。商品券の釣りなどで受け取りが合計より多いときに合計で止める）
 * 金額だけ返した返金は currentTotal に入らないので、受け取りの側で引かれる。交換（返して足す）は両方が後の合計になる。
 */
export function amountAfterRefund(
  order: Pick<CustomerReceiptOrder, "totalPriceSet" | "totalRefundedSet" | "currentTotalPriceSet" | "netPaymentSet">,
): number {
  const received = hasMoney(order.netPaymentSet)
    ? money(order.netPaymentSet)
    : money(order.totalPriceSet) - money(order.totalRefundedSet);
  const current = hasMoney(order.currentTotalPriceSet) ? money(order.currentTotalPriceSet) : money(order.totalPriceSet);
  return Math.max(0, Math.round(Math.min(received, current)));
}

export type IssuableCheck =
  | { ok: true; amount: number; currency: string }
  | { ok: false; reason: "not_owner" | "unpaid" | "cancelled" | "zero" };

/** この注文の領収書をお客様が出せるか（本人の注文・取り消していない・入金済み・返金後の金額が 0 円より大きい） */
export function checkIssuable(order: CustomerReceiptOrder, customerId: string): IssuableCheck {
  if (!isOrderOwnedBy(order, customerId)) return { ok: false, reason: "not_owner" };
  if (order.cancelledAt) return { ok: false, reason: "cancelled" };
  if (UNPAID_STATUSES.has(String(order.displayFinancialStatus ?? "").toUpperCase())) return { ok: false, reason: "unpaid" };
  const amount = amountAfterRefund(order);
  if (amount <= 0) return { ok: false, reason: "zero" };
  return { ok: true, amount, currency: order.totalPriceSet?.shopMoney?.currencyCode || "JPY" };
}

/**
 * お客様に出す理由。他人の注文と無い注文は同じ文・同じ返事にする（注文があるかを外から分からないように）。
 */
export const NOT_ISSUABLE_MESSAGES: Record<"not_owner" | "unpaid" | "cancelled" | "zero" | "disabled" | "not_found" | "limit" | "busy", string> = {
  not_owner: "この注文の領収書は発行できません。ご注文いただいたアカウントでログインし、マイページの購入履歴から開き直してください。",
  not_found: "この注文の領収書は発行できません。ご注文いただいたアカウントでログインし、マイページの購入履歴から開き直してください。",
  unpaid: "お支払いが済んでいないため、領収書を発行できません。",
  cancelled: "取り消した注文のため、領収書を発行できません。",
  zero: "返品・返金により金額が 0 円のため、領収書を発行できません。",
  disabled: "このお店では、マイページから領収書を発行できません。",
  limit: "この注文の領収書を何度も発行しているため、しばらくしてからもう一度お試しください。",
  busy: "ただいま混み合っています。少し待ってからもう一度お試しください。",
};

/**
 * 税率ごとの内訳（インボイスの簡易な形: 税率ごとの対価の合計（税込）と税額）。
 * - 税は返品・編集のあとの税（currentTaxLines。無ければ注文の税）
 * - 金額だけの返金で領収書の金額が後の合計より小さいときは、その割合で小さくする（目安の印を付ける）
 * - 各税率の対価は税額から逆算する。端数（税率ごとに数円）は最後の税率に寄せ、それより大きい残りは「対象外」の行にする
 *   （ギフトカードの販売・税のかからない物を 10% の対象に入れない）
 * ratePercent 0 の行 = 対象外（税額 0）
 */
export type TaxBreakdownRow = { ratePercent: number; base: number; tax: number };

export function taxBreakdown(
  order: Pick<CustomerReceiptOrder, "taxLines" | "currentTaxLines" | "totalPriceSet" | "currentTotalPriceSet">,
  amount: number,
): { rows: TaxBreakdownRow[]; estimated: boolean } {
  const lines = order.currentTaxLines ?? order.taxLines ?? [];
  const byRate = new Map<number, number>();
  for (const line of lines) {
    const rate = Number(line?.rate ?? 0);
    if (!Number.isFinite(rate) || rate <= 0) continue;
    const key = Math.round(rate * 10000) / 10000;
    byRate.set(key, (byRate.get(key) ?? 0) + money(line?.priceSet));
  }
  const total = hasMoney(order.currentTotalPriceSet) ? money(order.currentTotalPriceSet) : money(order.totalPriceSet);
  const ratio = total > 0 ? Math.min(1, amount / total) : 1;
  const estimated = ratio < 1;
  const rates = [...byRate.keys()].filter((r) => (byRate.get(r) ?? 0) > 0).sort((a, b) => b - a);
  if (rates.length === 0) return { rows: [], estimated: false };
  const rows: TaxBreakdownRow[] = rates.map((rate) => {
    const tax = Math.floor((byRate.get(rate) ?? 0) * ratio);
    return { ratePercent: Math.round(rate * 1000) / 10, tax, base: Math.round((tax * (1 + rate)) / rate) };
  });
  // 税の端数で逆算の対価は数円ずれる（税 1 円 ≒ 対価 11〜14 円）。その幅までは最後の税率に寄せる
  const tolerance = rates.reduce((sum, r) => sum + Math.ceil((1 + r) / r), 0);
  const rest = amount - rows.reduce((sum, r) => sum + r.base, 0);
  if (Math.abs(rest) <= tolerance || rest < 0) {
    rows[rows.length - 1].base = Math.max(0, rows[rows.length - 1].base + rest);
  } else {
    rows.push({ ratePercent: 0, base: rest, tax: 0 });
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

// ── A4 の領収書のデザイン（管理画面「マイページの領収書 → 領収書のデザイン」で直す） ─────────────

export const CUSTOMER_RECEIPT_DESIGN_KEY = "customer_receipt_design_v1";

export type CustomerReceiptDesign = {
  /** 表題 */
  title: string;
  fontFamily: "serif" | "sans";
  /** 本文の文字の大きさ（pt） */
  fontSizePt: number;
  /** 金額のあとの文字（「−」「-」「也」など） */
  amountSuffix: string;
  /** 但し書きの前の文字 */
  provisoPrefix: string;
  /** 金額の下の文 */
  receivedText: string;
  showTax: boolean;
  showOrderName: boolean;
  showOrderDate: boolean;
  showLocation: boolean;
  /** 発行者の欄の上に出すロゴ（https の画像） */
  logoUrl: string;
  logoWidthMm: number;
  issuerAlign: "left" | "right";
  /** 発行者の横の四角（「印」など） */
  showStamp: boolean;
  stampLabel: string;
  /** いちばん下の小さい文（お問い合わせ先など） */
  footerNote: string;
  /** 再発行の印の色 */
  reissueColor: "red" | "black";
  /** 上級者向けの CSS（外の読み込み・</style> は入れられない） */
  customCss: string;
};

export const DEFAULT_CUSTOMER_RECEIPT_DESIGN: CustomerReceiptDesign = {
  title: "領収書",
  fontFamily: "serif",
  fontSizePt: 12,
  amountSuffix: "−",
  provisoPrefix: "但し",
  receivedText: "上記正に領収いたしました。",
  showTax: true,
  showOrderName: true,
  showOrderDate: true,
  showLocation: true,
  logoUrl: "",
  logoWidthMm: 40,
  issuerAlign: "right",
  showStamp: false,
  stampLabel: "印",
  footerNote: "",
  reissueColor: "red",
  customCss: "",
};

export const DESIGN_LIMITS = {
  text: 60,
  footerNote: 300,
  customCss: 5000,
  logoUrl: 2000,
  fontSizePt: { min: 9, max: 18 },
  logoWidthMm: { min: 10, max: 80 },
} as const;

/** 画像の URL は https だけ（引用符・空白・山括弧・括弧は入れない） */
export function isSafeLogoUrl(url: string): boolean {
  if (!url) return true;
  if (/["'<>\s\\{}()]/.test(url)) return false;
  return /^https:\/\/[^/]+\//i.test(url);
}

/** CSS に入れられないもの（</style>・外の読み込み・式） */
export function isSafeDesignCss(css: string): boolean {
  return !/<\/?style|<\s*\/|@import|url\s*\(|expression\s*\(|javascript:/i.test(css);
}

function clampNum(v: unknown, lim: { min: number; max: number }, def: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(lim.max, Math.max(lim.min, Math.round(n * 2) / 2));
}

function oneLine(v: unknown, def: string, max: number = DESIGN_LIMITS.text): string {
  if (typeof v !== "string") return def;
  return v.replace(/[\r\n\t]+/g, " ").slice(0, max);
}

/** 保存した値（無い・古い・壊れている）を読む。わからない値は既定に戻す */
export function normalizeCustomerReceiptDesign(raw: unknown): CustomerReceiptDesign {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_CUSTOMER_RECEIPT_DESIGN;
  const bool = (v: unknown, def: boolean) => (typeof v === "boolean" ? v : def);
  const logo = typeof o.logoUrl === "string" ? o.logoUrl.trim().slice(0, DESIGN_LIMITS.logoUrl) : "";
  const css = typeof o.customCss === "string" ? o.customCss.slice(0, DESIGN_LIMITS.customCss) : "";
  return {
    title: oneLine(o.title, d.title).trim() || d.title,
    fontFamily: o.fontFamily === "sans" ? "sans" : "serif",
    fontSizePt: clampNum(o.fontSizePt, DESIGN_LIMITS.fontSizePt, d.fontSizePt),
    amountSuffix: oneLine(o.amountSuffix, d.amountSuffix, 10),
    provisoPrefix: oneLine(o.provisoPrefix, d.provisoPrefix, 10),
    receivedText: oneLine(o.receivedText, d.receivedText),
    showTax: bool(o.showTax, d.showTax),
    showOrderName: bool(o.showOrderName, d.showOrderName),
    showOrderDate: bool(o.showOrderDate, d.showOrderDate),
    showLocation: bool(o.showLocation, d.showLocation),
    logoUrl: isSafeLogoUrl(logo) ? logo : "",
    logoWidthMm: clampNum(o.logoWidthMm, DESIGN_LIMITS.logoWidthMm, d.logoWidthMm),
    issuerAlign: o.issuerAlign === "left" ? "left" : "right",
    showStamp: bool(o.showStamp, d.showStamp),
    stampLabel: oneLine(o.stampLabel, d.stampLabel, 10),
    footerNote: typeof o.footerNote === "string" ? o.footerNote.slice(0, DESIGN_LIMITS.footerNote) : d.footerNote,
    reissueColor: o.reissueColor === "black" ? "black" : "red",
    customCss: isSafeDesignCss(css) ? css : "",
  };
}

/** 保存の前に確かめる。直してほしい欄の理由を返す（無ければ空） */
export function designProblems(raw: Record<string, unknown>): string[] {
  const out: string[] = [];
  const logo = String(raw.logoUrl ?? "").trim();
  if (logo.length > DESIGN_LIMITS.logoUrl) out.push("ロゴの URL が長すぎます。");
  else if (!isSafeLogoUrl(logo)) out.push("ロゴの URL は https:// で始まる画像の URL にしてください。");
  const css = String(raw.customCss ?? "");
  if (css.length > DESIGN_LIMITS.customCss) out.push(`CSS は ${DESIGN_LIMITS.customCss} 文字までです。`);
  else if (!isSafeDesignCss(css)) out.push("CSS に、外のファイルの読み込み（url()・@import）や </style> は書けません。");
  if (String(raw.footerNote ?? "").length > DESIGN_LIMITS.footerNote) out.push(`いちばん下の文は ${DESIGN_LIMITS.footerNote} 文字までです。`);
  if (!String(raw.title ?? "").trim()) out.push("表題を入れてください。");
  return out;
}

/** 管理画面のプレビューの見本 */
export const SAMPLE_A4_INPUT = {
  receiptNumber: "#1001",
  issueDate: "2026-12-06",
  recipientName: "株式会社サンプル",
  recipientSuffix: "様",
  amount: 12100,
  proviso: "お買上品代として",
  isReissue: true,
  reissueLabel: "再発行",
  tax: { rows: [{ ratePercent: 10, base: 12100, tax: 1100 }], estimated: false },
  orderName: "#1001",
  orderDate: "2026-12-04",
  locationName: "サンプルストア 梅田店",
  issuer: { name: "株式会社サンプル商事", zip: "530-0001", address: "大阪府大阪市北区梅田1-1-1", phone: "06-0000-0000", registration: "登録番号：T1234567890123" },
  backHref: "#",
};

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
  /** 管理画面で直したデザイン（無ければ既定） */
  design?: CustomerReceiptDesign;
  /** 管理画面のプレビュー: 上の「印刷・PDF で保存」の帯を出さない */
  preview?: boolean;
}): string {
  const d = input.design ?? DEFAULT_CUSTOMER_RECEIPT_DESIGN;
  const taxRows = d.showTax
    ? input.tax.rows
        .map((r) =>
          r.ratePercent > 0
            ? `<tr><td>${escapeHtml(`${r.ratePercent}%対象`)}</td><td class="num">${escapeHtml(yen(r.base))}</td><td>うち消費税</td><td class="num">${escapeHtml(yen(r.tax))}</td></tr>`
            : `<tr><td>対象外</td><td class="num">${escapeHtml(yen(r.base))}</td><td></td><td></td></tr>`,
        )
        .join("")
    : "";
  const issuerLines = [
    input.issuer.name,
    input.issuer.zip ? (input.issuer.zip.startsWith("〒") ? input.issuer.zip : `〒${input.issuer.zip}`) : "",
    input.issuer.address,
    input.issuer.phone ? (/^(TEL|電話)/i.test(input.issuer.phone) ? input.issuer.phone : `TEL ${input.issuer.phone}`) : "",
    input.issuer.registration,
  ].filter(Boolean);
  const orderRows = [
    d.showOrderName ? `<tr><td>注文番号</td><td>${escapeHtml(input.orderName)}</td></tr>` : "",
    d.showOrderDate ? `<tr><td>ご購入日</td><td>${escapeHtml(japaneseDate(input.orderDate))}</td></tr>` : "",
    d.showLocation && input.locationName ? `<tr><td>ご購入店</td><td>${escapeHtml(input.locationName)}</td></tr>` : "",
  ].join("");
  const font = d.fontFamily === "sans"
    ? `"Hiragino Sans","Noto Sans JP","Yu Gothic",sans-serif`
    : `"Hiragino Mincho ProN","Yu Mincho","Noto Serif JP",serif`;
  const reissueColor = d.reissueColor === "black" ? "#111" : "#c00";
  const pt = d.fontSizePt;
  const logoUrl = isSafeLogoUrl(d.logoUrl) ? d.logoUrl : "";
  const customCss = d.customCss && isSafeDesignCss(d.customCss) ? d.customCss : "";
  const css = `
*{box-sizing:border-box}
@page{size:A4 portrait;margin:18mm}
body{margin:0;background:#f4f5f7;color:#111;font-family:${font};font-size:${pt}pt}
.bar{max-width:210mm;margin:0 auto;padding:16px;display:flex;justify-content:space-between;align-items:center;gap:12px;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;font-size:13px}
.bar p{margin:0;color:#6d7175}
.btn{display:inline-block;font-size:16px;padding:10px 20px;border-radius:8px;border:1px solid #8c9196;background:#fff;color:#202223;text-decoration:none;cursor:pointer;white-space:nowrap}
.btn.primary{background:#303030;border-color:#303030;color:#fff}
.sheet{width:210mm;max-width:100%;min-height:148mm;margin:0 auto 32px;background:#fff;padding:16mm 18mm;box-shadow:0 1px 4px rgba(0,0,0,.12)}
.top{display:flex;justify-content:space-between;align-items:flex-start}
.reissue{display:inline-block;border:2px solid ${reissueColor};color:${reissueColor};padding:2px 10px;font-weight:700;letter-spacing:.2em}
h1{text-align:center;font-size:${(pt * 2.2).toFixed(1)}pt;letter-spacing:.8em;margin:8mm 0 10mm;padding-left:.8em}
.to{font-size:${(pt * 1.35).toFixed(1)}pt;border-bottom:1px solid #111;padding-bottom:2mm;width:60%;min-height:12mm}
.amount{margin:10mm auto 4mm;width:75%;text-align:center;font-size:${(pt * 2).toFixed(1)}pt;font-weight:700;border-top:2px solid #111;border-bottom:2px solid #111;padding:3mm 0}
.proviso,.received{width:75%;margin:0 auto}
.received{margin-top:3mm}
.bottom{display:flex;justify-content:space-between;gap:10mm;margin-top:12mm;font-size:${(pt * 0.875).toFixed(1)}pt}
.bottom.issuer-left{flex-direction:row-reverse}
table{border-collapse:collapse}
td{padding:1mm 2mm 1mm 0}
td.num{text-align:right;font-variant-numeric:tabular-nums}
.issuer-box{display:flex;align-items:flex-start;gap:4mm}
.issuer{line-height:1.7;text-align:${d.issuerAlign}}
.logo{display:block;width:${d.logoWidthMm}mm;max-width:100%;height:auto;margin:0 0 2mm ${d.issuerAlign === "right" ? "auto" : "0"}}
.stamp{width:18mm;height:18mm;border:1px solid #111;display:flex;align-items:center;justify-content:center;flex:0 0 auto}
.small{font-size:${(pt * 0.75).toFixed(1)}pt;color:#444;margin-top:2mm}
.footer{margin-top:10mm;font-size:${(pt * 0.75).toFixed(1)}pt;color:#444;white-space:pre-wrap}
@media print{body{background:#fff}.bar{display:none}.sheet{box-shadow:none;margin:0;width:auto;min-height:0;padding:0}}
@media (max-width:640px){.sheet{padding:8mm 6mm}h1{font-size:${(pt * 1.7).toFixed(1)}pt}.to,.amount,.proviso,.received{width:100%}.bottom,.bottom.issuer-left{flex-direction:column}}
${customCss}
`;
  const issuerBlock = `<div class="issuer-box"><div class="issuer">${logoUrl ? `<img class="logo" src="${escapeHtml(logoUrl)}" alt=""/>` : ""}${issuerLines.map((l) => `<div>${escapeHtml(l)}</div>`).join("")}</div>${d.showStamp ? `<div class="stamp">${escapeHtml(d.stampLabel)}</div>` : ""}</div>`;
  const bar = input.preview
    ? ""
    : `<div class="bar"><p>印刷するときは「印刷・PDF で保存」を押してください。</p><span><a class="btn" href="${escapeHtml(input.backHref)}">マイページに戻る</a> <button type="button" class="btn primary" onclick="window.print()">印刷・PDF で保存</button></span></div>`;
  const body = `
${bar}
<div class="sheet">
  <div class="top"><div>${input.isReissue ? `<span class="reissue">${escapeHtml(input.reissueLabel || "再発行")}</span>` : ""}</div><div>No. ${escapeHtml(input.receiptNumber)}<br/>発行日 ${escapeHtml(japaneseDate(input.issueDate))}</div></div>
  <h1>${escapeHtml(d.title)}</h1>
  <div class="to">${escapeHtml(input.recipientName)}　${escapeHtml(input.recipientSuffix)}</div>
  <div class="amount">${escapeHtml(yen(input.amount))}${d.amountSuffix ? ` ${escapeHtml(d.amountSuffix)}` : ""}</div>
  <div class="proviso">${d.provisoPrefix ? `${escapeHtml(d.provisoPrefix)}　` : ""}${escapeHtml(input.proviso)}</div>
  ${d.receivedText ? `<div class="received">${escapeHtml(d.receivedText)}</div>` : ""}
  <div class="bottom${d.issuerAlign === "left" ? " issuer-left" : ""}">
    <div>
      ${taxRows ? `<table><tbody>${taxRows}</tbody></table>${input.tax.estimated ? `<div class="small">※ 返品・返金後の金額に合わせた税額です。</div>` : ""}` : ""}
      ${orderRows ? `<table><tbody>${orderRows}</tbody></table>` : ""}
    </div>
    ${issuerBlock}
  </div>
  ${d.footerNote ? `<div class="footer">${escapeHtml(d.footerNote)}</div>` : ""}
</div>`;
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><meta name="robots" content="noindex"/><title>${escapeHtml(d.title)} ${escapeHtml(input.orderName)}</title><style>${css}</style></head><body>${body}</body></html>`;
}

// ── 画面を開く回数の上限（お客様ごと・1 分。Shopify の読み取りの枠を守る） ─────────────

/** 1 つのサーバーの中で数える（複数台にしたときは台ごと）。超えたら false */
export function createRateLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return function allow(key: string, now = Date.now()): boolean {
    const since = now - windowMs;
    const list = (hits.get(key) ?? []).filter((t) => t > since);
    if (list.length >= limit) {
      hits.set(key, list);
      return false;
    }
    list.push(now);
    hits.set(key, list);
    // 古い鍵を時々片付ける（覚える量を増やし続けない）
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (!v.some((t) => t > since)) hits.delete(k);
    }
    return true;
  };
}

/** 同じお客様が 1 分に開ける回数（入力の画面・発行の両方を数える） */
export const CUSTOMER_RECEIPT_PER_MINUTE = 20;
