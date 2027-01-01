/**
 * Shopify の標準のレシート（新しいエディタ）に「発送予定日」「スタッフ一覧」を出すための値（T さん 2027-01-01 15:51・連絡帳 #39）
 *
 * なぜこの形か:
 * - 新しいエディタのカスタム Liquid は `assign`・`capture` が使えず、営業日の計算・スタッフの重ね除けができない
 * - 拡張のレシートのブロック（pos.receipt-header/footer.block.render）は非公開（@private・開発者のプレビューだけ）で使えない
 * → POS Receipt が注文のメタフィールド（pos.receipt_ship_estimate・pos.receipt_staff_list）に「出す文そのもの」を書き、
 *   カスタム Liquid はそれを出すだけにする
 *
 * このファイルは計算だけ（DB・Shopify を読まない）。書き込みは standardReceiptExtras.server.ts。
 */
import { businessDayLabel } from "./receiptLayoutRender";

export const STANDARD_RECEIPT_EXTRAS_SETTING_KEY = "standard_receipt_extras_v1";

/** 注文のメタフィールド（namespace は既存の pos に合わせる） */
export const EXTRAS_METAFIELD_NAMESPACE = "pos";
export const SHIP_ESTIMATE_KEY = "receipt_ship_estimate";
export const STAFF_LIST_KEY = "receipt_staff_list";

/**
 * 日本の祝日（振替休日・国民の休日を含む）2026・2027 年。内閣府の「国民の祝日」の一覧から。
 * 店の休み（年末年始など）は管理画面で足す。
 */
export const JP_HOLIDAYS_2026_2027: readonly string[] = [
  "2026-01-01", "2026-01-12", "2026-02-11", "2026-02-23", "2026-03-20", "2026-04-29",
  "2026-05-03", "2026-05-04", "2026-05-05", "2026-05-06", "2026-07-20", "2026-08-11",
  "2026-09-21", "2026-09-22", "2026-09-23", "2026-10-12", "2026-11-03", "2026-11-23",
  "2027-01-01", "2027-01-11", "2027-02-11", "2027-02-23", "2027-03-21", "2027-03-22",
  "2027-04-29", "2027-05-03", "2027-05-04", "2027-05-05", "2027-07-19", "2027-08-11",
  "2027-09-20", "2027-09-23", "2027-10-11", "2027-11-03", "2027-11-23",
];

export type StandardReceiptExtrasSettings = {
  /** 全体のスイッチ。既定オフ（オフの間は注文に何も書かない） */
  enabled: boolean;
  /** 発送予定日を出す（配送先がある注文だけ・返金がある注文は出さない） */
  showShipEstimate: boolean;
  /** 注文日の次の日から数えて何営業日あとから */
  startDays: number;
  /** 何営業日あとまで */
  endDays: number;
  /** 土日のほかに数えない日（YYYY-MM-DD） */
  holidays: string[];
  /** 文言。{from}・{to} に「2027年01月08日」の形の日付が入る */
  shipTemplate: string;
  /** スタッフ一覧を出す */
  showStaffList: boolean;
  /** スタッフの前の文字 */
  staffPrefix: string;
  /** 2 人以上のときのつなぎ */
  staffSeparator: string;
  /** スタッフ名を探す明細のプロパティ名（大文字小文字は区別しない） */
  staffPropertyKeys: string[];
  /** 明細にスタッフが無いとき、POS のスタッフ（管理画面「スタッフ名」の登録名）を出す */
  fallbackToPosStaff: boolean;
};

export const DEFAULT_STANDARD_RECEIPT_EXTRAS: StandardReceiptExtrasSettings = {
  enabled: false,
  showShipEstimate: true,
  startDays: 4,
  endDays: 7,
  holidays: [...JP_HOLIDAYS_2026_2027],
  shipTemplate: "発送予定日：{from}〜{to}頃",
  showStaffList: true,
  staffPrefix: "スタッフ：",
  staffSeparator: " / ",
  staffPropertyKeys: ["スタッフ", "担当スタッフ", "販売スタッフ", "staff", "Staff"],
  fallbackToPosStaff: true,
};

const MAX_TEXT = 200;

function clampDays(v: unknown, fallback: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(30, n));
}

function text(v: unknown, fallback: string): string {
  if (typeof v !== "string") return fallback;
  return v.replace(/[\r\n]+/g, " ").slice(0, MAX_TEXT);
}

function cleanList(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    const s = String(x ?? "").trim();
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/** "2027-1-8"・"2027/01/08" も受け、YYYY-MM-DD にそろえる。読めない物は捨てる */
export function normalizeHolidays(v: unknown): string[] {
  const out = new Set<string>();
  for (const raw of cleanList(v, 400)) {
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(raw);
    if (!m) continue;
    const mm = Number(m[2]);
    const dd = Number(m[3]);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) continue;
    out.add(`${m[1]}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`);
  }
  return [...out].sort();
}

export function normalizeStandardReceiptExtras(raw: unknown): StandardReceiptExtrasSettings {
  const d = DEFAULT_STANDARD_RECEIPT_EXTRAS;
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const startDays = clampDays(o.startDays, d.startDays);
  const endDays = Math.max(startDays, clampDays(o.endDays, d.endDays));
  return {
    enabled: o.enabled === true,
    showShipEstimate: o.showShipEstimate === undefined ? d.showShipEstimate : o.showShipEstimate === true,
    startDays,
    endDays,
    holidays: o.holidays === undefined ? [...d.holidays] : normalizeHolidays(o.holidays),
    shipTemplate: text(o.shipTemplate, d.shipTemplate),
    showStaffList: o.showStaffList === undefined ? d.showStaffList : o.showStaffList === true,
    staffPrefix: text(o.staffPrefix, d.staffPrefix),
    staffSeparator: typeof o.staffSeparator === "string" ? text(o.staffSeparator, d.staffSeparator) : d.staffSeparator,
    staffPropertyKeys:
      o.staffPropertyKeys === undefined ? [...d.staffPropertyKeys] : cleanList(o.staffPropertyKeys, 20),
    fallbackToPosStaff: o.fallbackToPosStaff === undefined ? d.fallbackToPosStaff : o.fallbackToPosStaff === true,
  };
}

/** 計算に要る注文の事実（Webhook の知らせか GraphQL の注文から作る） */
export type ReceiptExtrasOrderFacts = {
  /** 注文日（店のタイムゾーン）YYYY-MM-DD */
  createdYmd: string;
  /** 配送先がある（shipping_address か配送の行） */
  hasShipping: boolean;
  /** 返金がある（返品のレシートでは出さない） */
  hasRefund: boolean;
  /** 明細のプロパティ（全明細分） */
  lineProperties: { key: string; value: string }[][];
  /** POS のスタッフの名前（登録名が分かるときだけ） */
  posStaffName: string | null;
};

export type ReceiptExtrasValues = {
  /** 出す文。出さないときは ""（メタフィールドを消す） */
  shipEstimate: string;
  staffList: string;
};

export function shipEstimateText(s: StandardReceiptExtrasSettings, f: ReceiptExtrasOrderFacts): string {
  if (!s.showShipEstimate || !f.hasShipping || f.hasRefund) return "";
  const holidays = s.holidays.join(",");
  const from = businessDayLabel(f.createdYmd, s.startDays, holidays);
  const to = businessDayLabel(f.createdYmd, s.endDays, holidays);
  if (!from || !to) return "";
  const tpl = s.shipTemplate.trim() || DEFAULT_STANDARD_RECEIPT_EXTRAS.shipTemplate;
  return tpl.split("{from}").join(from).split("{to}").join(to);
}

/** 明細のプロパティからスタッフ名を集める（同じ名前は 1 回・出てきた順） */
export function collectStaffNames(keys: string[], lineProperties: { key: string; value: string }[][]): string[] {
  const want = new Set(keys.map((k) => k.trim().toLowerCase()).filter(Boolean));
  const out: string[] = [];
  for (const props of lineProperties) {
    for (const p of props) {
      const v = String(p.value ?? "").replace(/\s+/g, " ").trim();
      if (v && want.has(String(p.key ?? "").trim().toLowerCase()) && !out.includes(v)) out.push(v);
    }
  }
  return out;
}

export function staffListText(s: StandardReceiptExtrasSettings, f: ReceiptExtrasOrderFacts): string {
  if (!s.showStaffList) return "";
  let names = collectStaffNames(s.staffPropertyKeys, f.lineProperties);
  if (names.length === 0 && s.fallbackToPosStaff && f.posStaffName?.trim()) names = [f.posStaffName.trim()];
  if (names.length === 0) return "";
  return `${s.staffPrefix}${names.join(s.staffSeparator)}`.slice(0, 250);
}

export function computeReceiptExtras(s: StandardReceiptExtrasSettings, f: ReceiptExtrasOrderFacts): ReceiptExtrasValues {
  if (!s.enabled) return { shipEstimate: "", staffList: "" };
  return { shipEstimate: shipEstimateText(s, f), staffList: staffListText(s, f) };
}

/** ISO の日時を、店のタイムゾーンの YYYY-MM-DD にする。"+09:00" 付きの知らせはそのままの日付 */
export function ymdInZone(iso: string, timeZone: string | null | undefined): string {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return "";
  if (!timeZone) {
    const m = /^(\d{4}-\d{2}-\d{2})T/.exec(iso);
    return m ? m[1] : d.toISOString().slice(0, 10);
  }
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

type WebhookLine = { properties?: { name?: unknown; value?: unknown }[] | null };
type WebhookOrder = {
  created_at?: string;
  source_name?: string;
  shipping_address?: unknown;
  shipping_lines?: unknown[];
  refunds?: unknown[];
  line_items?: WebhookLine[];
  user_id?: number | string | null;
};

/** orders/updated の知らせが POS の注文か（オンラインストアの注文は POS で刷らないので書かない） */
export function isPosOrderPayload(payload: unknown): boolean {
  return String((payload as WebhookOrder | null)?.source_name ?? "").toLowerCase() === "pos";
}

/** orders/updated の知らせから事実を作る。created_at は店のタイムゾーンの時差つき（例 +09:00） */
export function factsFromWebhookPayload(payload: unknown, staffNames: Record<string, string>): ReceiptExtrasOrderFacts {
  const p = (payload ?? {}) as WebhookOrder;
  const staffId = p.user_id === null || p.user_id === undefined ? "" : String(p.user_id).replace(/\D/g, "");
  return {
    createdYmd: ymdInZone(String(p.created_at ?? ""), null),
    hasShipping: Boolean(p.shipping_address) || (Array.isArray(p.shipping_lines) && p.shipping_lines.length > 0),
    hasRefund: Array.isArray(p.refunds) && p.refunds.length > 0,
    lineProperties: (p.line_items ?? []).map((li) =>
      (li.properties ?? []).map((a) => ({ key: String(a?.name ?? ""), value: String(a?.value ?? "") })),
    ),
    posStaffName: staffId ? staffNames[staffId] ?? null : null,
  };
}

/** 管理画面に出す、新しいエディタのフッターのカスタム Liquid に貼る文 */
export function footerLiquidSnippet(): string {
  const ship = `order.metafields.${EXTRAS_METAFIELD_NAMESPACE}.${SHIP_ESTIMATE_KEY}`;
  const staff = `order.metafields.${EXTRAS_METAFIELD_NAMESPACE}.${STAFF_LIST_KEY}`;
  return [
    `{% if ${ship} != blank %}<p>{{ ${ship} }}</p>{% endif %}`,
    `{% if ${staff} != blank %}<p>{{ ${staff} }}</p>{% endif %}`,
  ].join("\n");
}
