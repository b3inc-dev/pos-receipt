/**
 * マイページ（お客様アカウント）からの領収書の発行（T さん 2026-12-06）
 *
 * 入口は App Proxy（ストアの /apps/<サブパス>/receipt?order=<注文の番号>）だけ。
 * - 従来のお客様アカウント: テーマの注文の詳細ページにリンクを置く（docs/CUSTOMER_ACCOUNT_RECEIPT.md）
 * - 新しいお客様アカウント: 拡張 extensions/customer-account-receipt の注文メニューのボタンが同じ URL を開く
 * お客様が誰かは、Shopify が App Proxy の URL に付けて署名する logged_in_customer_id で確かめる（URL を書き換えると署名が合わず 400）。
 *
 * 発行の記録は POS と同じ ReceiptIssue（source = customer_account）。発行済みかどうかは店と共通。
 */
import prisma from "../db.server";
import { getAppSetting } from "../utils/appSettings.server";
import { getCalendarDateStringInTimeZone } from "../utils/calendarDateInTimeZone";
import { getShopTimezoneForDaily } from "../utils/shopTimezone.server";
import { normalizeTemplateData } from "../utils/receiptTemplateData";
import {
  checkIssuable,
  CUSTOMER_RECEIPT_DAILY_LIMIT,
  CUSTOMER_RECEIPT_DESIGN_KEY,
  CUSTOMER_RECEIPT_SETTINGS_KEY,
  normalizeCustomerReceiptDesign,
  type CustomerReceiptDesign,
  issuerInfo,
  normalizeCustomerReceiptSettings,
  RECEIPT_SOURCE_CUSTOMER_ACCOUNT,
  taxBreakdown,
  type CustomerReceiptOrder,
  type CustomerReceiptSettings,
  type PriorIssue,
  type ReceiptIssuerInfo,
} from "../utils/customerReceipt";
import {
  encodeReceiptPrintSnapshot,
  receiptIssueDateInTimeZone,
  renderReceiptHtmlByPaperWidth,
  storedReceiptIssueDate,
} from "./receiptPrintSnapshot.server";
import { normalizeLayout } from "./receiptLayoutValidate";
import { receiptLayoutSettingKey } from "./receiptLayoutSchema";

type AdminClient = { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> };

export async function getCustomerReceiptSettings(shopId: string): Promise<CustomerReceiptSettings> {
  return normalizeCustomerReceiptSettings(await getAppSetting<unknown>(shopId, CUSTOMER_RECEIPT_SETTINGS_KEY));
}

export async function getCustomerReceiptDesign(shopId: string): Promise<CustomerReceiptDesign> {
  return normalizeCustomerReceiptDesign(await getAppSetting<unknown>(shopId, CUSTOMER_RECEIPT_DESIGN_KEY));
}

const ORDER_QUERY = `#graphql
  query CustomerReceiptOrder($id: ID!) {
    shop { name }
    order(id: $id) {
      id
      name
      createdAt
      cancelledAt
      displayFinancialStatus
      customer { id }
      totalPriceSet { shopMoney { amount currencyCode } }
      totalRefundedSet { shopMoney { amount currencyCode } }
      currentTotalPriceSet { shopMoney { amount currencyCode } }
      netPaymentSet { shopMoney { amount currencyCode } }
      taxLines { rate priceSet { shopMoney { amount currencyCode } } }
      currentTaxLines { rate priceSet { shopMoney { amount currencyCode } } }
      retailLocation { id name }
    }
  }
`;

export async function loadCustomerReceiptOrder(
  admin: AdminClient,
  orderNumericId: string,
): Promise<{ shopName: string; order: CustomerReceiptOrder | null }> {
  const res = await admin.graphql(ORDER_QUERY, { variables: { id: `gid://shopify/Order/${orderNumericId}` } });
  const json = (await res.json()) as { data?: { shop?: { name?: string }; order?: CustomerReceiptOrder | null } };
  return { shopName: json.data?.shop?.name ?? "", order: json.data?.order ?? null };
}

/** その注文の前の発行（新しい順）。店で出した分もマイページで出した分も */
export async function priorIssues(shopId: string, orderNumericId: string, timezone: string): Promise<PriorIssue[]> {
  const rows = await prisma.receiptIssue.findMany({
    where: { shopId, orderId: orderNumericId },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, printSnapshotJson: true, source: true },
    take: 20,
  });
  return rows.map((r) => ({
    issueDate: storedReceiptIssueDate(r.printSnapshotJson, r.createdAt, timezone),
    source: r.source,
  }));
}

export async function receiptDesign(shopId: string, shopName: string): Promise<{
  issuer: ReceiptIssuerInfo;
  templateData: ReturnType<typeof normalizeTemplateData>;
  templateId: string | null;
  templateVersion: number;
}> {
  const [tmpl, rawLayout] = await Promise.all([
    prisma.receiptTemplate.findFirst({ where: { shopId, isActive: true }, orderBy: { updatedAt: "desc" } }),
    getAppSetting<unknown>(shopId, receiptLayoutSettingKey("receipt")),
  ]);
  let templateJson: Record<string, unknown> | null = null;
  try {
    templateJson = tmpl ? (JSON.parse(tmpl.templateJson) as Record<string, unknown>) : null;
  } catch {
    templateJson = null;
  }
  const templateData = normalizeTemplateData(templateJson);
  let blocks: { type?: string; hidden?: boolean; settings?: Record<string, unknown> }[] | null = null;
  if (rawLayout !== null && rawLayout !== undefined) {
    try {
      const layout = normalizeLayout(rawLayout, "receipt");
      blocks = layout.mode === "blocks" ? layout.blocks : null;
    } catch {
      blocks = null;
    }
  }
  return {
    issuer: issuerInfo({ shopName, layoutBlocks: blocks, templateData }),
    templateData,
    templateId: tmpl?.id ?? null,
    templateVersion: tmpl?.version ?? 1,
  };
}

export type CustomerReceiptContext = {
  timezone: string;
  shopName: string;
  order: CustomerReceiptOrder;
  amount: number;
  currency: string;
  orderDate: string;
  prior: PriorIssue[];
};

export type ContextResult =
  | { ok: true; ctx: CustomerReceiptContext }
  | { ok: false; reason: "not_found" | "not_owner" | "unpaid" | "cancelled" | "zero" };

/** 注文を読み、お客様が出せるかを確かめる（画面を出すときと発行するときの両方で使う） */
export async function customerReceiptContext(
  admin: AdminClient,
  shopId: string,
  orderNumericId: string,
  customerId: string,
): Promise<ContextResult> {
  const timezone = await getShopTimezoneForDaily(admin as never, shopId);
  const { shopName, order } = await loadCustomerReceiptOrder(admin, orderNumericId);
  if (!order) return { ok: false, reason: "not_found" };
  const check = checkIssuable(order, customerId);
  if (!check.ok) return { ok: false, reason: check.reason };
  const prior = await priorIssues(shopId, orderNumericId, timezone);
  return {
    ok: true,
    ctx: {
      timezone,
      shopName,
      order,
      amount: check.amount,
      currency: check.currency,
      orderDate: getCalendarDateStringInTimeZone(new Date(order.createdAt), timezone),
      prior,
    },
  };
}

export type IssuedCustomerReceipt = {
  id: string;
  issueDate: string;
  recipientName: string;
  proviso: string;
  amount: number;
  isReissue: boolean;
};

/**
 * 発行して記録する。
 * - 同じ idempotencyKey（同じフォームの送り直し）は 2 枚目を作らず、前の 1 枚を返す
 * - 同じ注文でマイページから 24 時間に CUSTOMER_RECEIPT_DAILY_LIMIT 回まで
 * - 前に 1 回でも発行（店・マイページのどちらでも）していれば再発行
 */
export async function issueCustomerReceipt(input: {
  shopId: string;
  ctx: CustomerReceiptContext;
  templateData: Record<string, unknown>;
  templateId: string | null;
  templateVersion: number;
  recipientName: string;
  proviso: string;
  idempotencyKey: string | null;
}): Promise<{ ok: true; issue: IssuedCustomerReceipt } | { ok: false; reason: "limit" }> {
  const { ctx } = input;
  const orderNumericId = ctx.order.id.replace(/^gid:\/\/shopify\/Order\//, "");
  const toResult = (row: {
    id: string;
    createdAt: Date;
    printSnapshotJson: string | null;
    recipientName: string | null;
    proviso: string | null;
    amount: unknown;
    isReissue: boolean;
  }): IssuedCustomerReceipt => ({
    id: row.id,
    issueDate: storedReceiptIssueDate(row.printSnapshotJson, row.createdAt, ctx.timezone),
    recipientName: row.recipientName ?? "",
    proviso: row.proviso ?? input.proviso,
    amount: Number(String(row.amount)),
    isReissue: row.isReissue,
  });

  const sameOrder = (row: { shopId: string; orderId: string }) => row.shopId === input.shopId && row.orderId === orderNumericId;
  const locationName = ctx.order.retailLocation?.name ?? "";
  type Outcome = { kind: "issued"; row: Parameters<typeof toResult>[0] } | { kind: "limit" };
  let outcome: Outcome;
  try {
    outcome = await prisma.$transaction(async (tx): Promise<Outcome> => {
      // 同じ注文の発行を 1 つずつ順に並べる（2 つのタブから同時に押しても、再発行の判定と回数の上限がずれない）。
      // 鍵はトランザクションの終わりに外れる
      await tx.$queryRaw`SELECT 1 AS ok FROM pg_advisory_xact_lock(hashtext(${customerReceiptLockKey(input.shopId, orderNumericId)}))`;
      let key = input.idempotencyKey;
      if (key) {
        const existing = await tx.receiptIssue.findUnique({ where: { idempotencyKey: key } });
        if (existing && sameOrder(existing)) return { kind: "issued", row: existing };
        if (existing) key = null;
      }
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const recent = await tx.receiptIssue.count({
        where: { shopId: input.shopId, orderId: orderNumericId, source: RECEIPT_SOURCE_CUSTOMER_ACCOUNT, createdAt: { gte: since } },
      });
      if (recent >= CUSTOMER_RECEIPT_DAILY_LIMIT) return { kind: "limit" };
      // 発行済みは店と共通: 送る直前に数える（画面を開いたあとに店で出した分も入れる）
      const before = await tx.receiptIssue.count({ where: { shopId: input.shopId, orderId: orderNumericId } });
      const created = await tx.receiptIssue.create({
        data: {
          shopId: input.shopId,
          orderId: orderNumericId,
          orderName: ctx.order.name,
          locationId: ctx.order.retailLocation?.id ?? "",
          recipientName: input.recipientName,
          proviso: input.proviso,
          amount: ctx.amount,
          currency: ctx.currency,
          templateId: input.templateId,
          templateVersion: input.templateVersion,
          isReissue: before > 0,
          createdBy: null,
          createdByStaffId: null,
          source: RECEIPT_SOURCE_CUSTOMER_ACCOUNT,
          idempotencyKey: key,
        },
      });
      const issueDate = receiptIssueDateInTimeZone(created.createdAt, ctx.timezone);
      // 店の管理画面・POS から刷り直せるよう、POS と同じ紙（58/80mm）の形も残す
      const printSnapshotJson = encodeReceiptPrintSnapshot({
        locationName,
        templateData: input.templateData,
        issueDate,
        renderedHtmlByPaperWidth: renderReceiptHtmlByPaperWidth(
          { ...created, proviso: created.proviso ?? input.proviso },
          locationName,
          input.templateData,
          issueDate,
        ),
      });
      return { kind: "issued", row: await tx.receiptIssue.update({ where: { id: created.id }, data: { printSnapshotJson } }) };
    });
  } catch (error) {
    // 同じキーの送信が別の注文の鍵の下で同時に入った（一意の制約）: 先に入った 1 枚を返す
    if (isUniqueViolation(error) && input.idempotencyKey) {
      const existing = await prisma.receiptIssue.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      if (existing && sameOrder(existing)) return { ok: true, issue: toResult(existing) };
    }
    throw error;
  }
  if (outcome.kind === "limit") return { ok: false, reason: "limit" };
  const issued = outcome.row;
  return { ok: true, issue: toResult(issued) };
}

/** 注文ごとの順番待ちの鍵の名前（店と注文で 1 つ） */
export function customerReceiptLockKey(shopId: string, orderNumericId: string): string {
  return `customer-receipt:${shopId}:${orderNumericId}`;
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "P2002");
}

export function customerTaxBreakdown(ctx: CustomerReceiptContext) {
  return taxBreakdown(ctx.order, ctx.amount);
}
