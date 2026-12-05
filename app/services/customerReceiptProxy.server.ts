/**
 * App Proxy の「領収書の発行」画面（GET: 入力の画面 / POST: 発行して A4 の領収書を出す）
 *
 * ストアの URL: /apps/<サブパス>/receipt?order=<注文の番号>
 * - 自社用（Ciara）: サブパス member-card（会員証と同じ入り口。アプリ側は /apps/member-card/receipt）
 * - 販売用: サブパス pos-receipt（アプリ側は /apps/pos-receipt/receipt）
 * 店が Shopify の管理画面でサブパスを変えても、Shopify が付ける path_prefix で戻り先を作るので動く。
 */
import { randomUUID } from "node:crypto";
import { authenticate } from "../shopify.server";
import { resolveShop } from "../utils/shopResolver.server";
import {
  cleanCustomerText,
  createRateLimiter,
  CUSTOMER_RECEIPT_PER_MINUTE,
  NOT_ISSUABLE_MESSAGES,
  numericId,
  PROVISO_MAX_LENGTH,
  RECIPIENT_MAX_LENGTH,
  renderA4ReceiptPage,
  renderIssueFormPage,
  renderMessagePage,
} from "../utils/customerReceipt";
import { makeFormToken, verifyFormToken } from "../utils/customerReceiptToken.server";
import {
  customerReceiptContext,
  customerTaxBreakdown,
  getCustomerReceiptDesign,
  getCustomerReceiptSettings,
  issueCustomerReceipt,
  receiptDesign,
} from "./customerReceipt.server";

const BACK_HREF = "/account";

/** お客様ごとに 1 分に開ける回数（注文番号を変えて開き続けて Shopify の読み取りの枠を使い切らないように） */
const allowCustomer = createRateLimiter(CUSTOMER_RECEIPT_PER_MINUTE, 60_000);

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store, private",
      "X-Robots-Tag": "noindex",
    },
  });
}

function message(reason: keyof typeof NOT_ISSUABLE_MESSAGES, status = 200): Response {
  return html(
    renderMessagePage({
      heading: "領収書を発行できません",
      message: NOT_ISSUABLE_MESSAGES[reason],
      linkHref: BACK_HREF,
    }),
    status,
  );
}

type Prepared =
  | { done: Response }
  | {
      done?: undefined;
      shopId: string;
      shopDomain: string;
      admin: NonNullable<Awaited<ReturnType<typeof authenticate.public.appProxy>>["admin"]>;
      customerId: string;
      orderId: string;
      selfPath: string;
      settings: Awaited<ReturnType<typeof getCustomerReceiptSettings>>;
    };

async function prepare(request: Request): Promise<Prepared> {
  // 署名が合わない（URL を書き換えた・Shopify を通っていない）ときはここで 400
  const { admin, session } = await authenticate.public.appProxy(request);
  const url = new URL(request.url);
  const orderId = numericId(url.searchParams.get("order"));
  const prefix = (url.searchParams.get("path_prefix") ?? "").replace(/\/$/, "") || "/apps/pos-receipt";
  const selfPath = `${prefix}/receipt${orderId ? `?order=${orderId}` : ""}`;
  if (!admin || !session) {
    return { done: message("disabled") };
  }
  const shop = await resolveShop(session.shop, admin);
  const settings = await getCustomerReceiptSettings(shop.id);
  if (!settings.enabled) return { done: message("disabled") };
  if (!orderId) return { done: message("not_found") };
  const customerId = numericId(url.searchParams.get("logged_in_customer_id"));
  if (!customerId) {
    return {
      done: html(
        renderMessagePage({
          heading: "ログインしてください",
          message: "領収書を発行するには、マイページにログインしてから、購入履歴の注文を開いてください。",
          linkLabel: "ログインする",
          linkHref: `/account/login?return_url=${encodeURIComponent(selfPath)}`,
        }),
      ),
    };
  }
  if (!allowCustomer(`${session.shop}|${customerId}`)) return { done: message("busy", 429) };
  return { shopId: shop.id, shopDomain: session.shop, admin, customerId, orderId, selfPath, settings };
}

function secret(): string {
  const s = process.env.SHOPIFY_API_SECRET?.trim();
  if (!s) throw new Error("SHOPIFY_API_SECRET is not set");
  return s;
}

export async function customerReceiptProxyLoader(request: Request): Promise<Response> {
  const p = await prepare(request);
  if (p.done) return p.done;
  const result = await customerReceiptContext(p.admin, p.shopId, p.orderId, p.customerId);
  // 他人の注文と無い注文は同じ返事（注文があるかを外から分からないように）
  if (!result.ok) return message(result.reason);
  const { ctx } = result;
  const design = await receiptDesign(p.shopId, ctx.shopName);
  return html(
    renderIssueFormPage({
      actionPath: p.selfPath,
      orderName: ctx.order.name,
      orderDate: ctx.orderDate,
      amount: ctx.amount,
      locationName: ctx.order.retailLocation?.name ?? "",
      prior: ctx.prior,
      defaultProviso: design.templateData.defaultProviso || "お買上品代として",
      recipientSuffix: design.templateData.defaultRecipientSuffix || "様",
      allowRecipient: p.settings.allowRecipient,
      allowProviso: p.settings.allowProviso,
      formToken: makeFormToken(secret(), { shop: p.shopDomain, customerId: p.customerId, orderId: p.orderId }),
      idempotencyKey: randomUUID(),
      backHref: BACK_HREF,
    }),
  );
}

export async function customerReceiptProxyAction(request: Request): Promise<Response> {
  if (request.method !== "POST") return html("Method not allowed", 405);
  const p = await prepare(request);
  if (p.done) return p.done;
  const form = await request.formData();
  if (!verifyFormToken(secret(), form.get("formToken"), { shop: p.shopDomain, customerId: p.customerId, orderId: p.orderId })) {
    return html(
      renderMessagePage({
        heading: "もう一度お試しください",
        message: "画面を開いてから時間がたったため、発行できませんでした。購入履歴から開き直してください。",
        linkHref: BACK_HREF,
      }),
      400,
    );
  }
  const result = await customerReceiptContext(p.admin, p.shopId, p.orderId, p.customerId);
  // 他人の注文と無い注文は同じ返事（注文があるかを外から分からないように）
  if (!result.ok) return message(result.reason);
  const { ctx } = result;
  const design = await receiptDesign(p.shopId, ctx.shopName);
  const defaultProviso = design.templateData.defaultProviso || "お買上品代として";
  const recipientName = p.settings.allowRecipient ? cleanCustomerText(form.get("recipientName"), RECIPIENT_MAX_LENGTH) : "";
  const proviso = (p.settings.allowProviso ? cleanCustomerText(form.get("proviso"), PROVISO_MAX_LENGTH) : "") || defaultProviso;
  const keyRaw = String(form.get("idempotencyKey") ?? "");
  const idempotencyKey = /^[0-9a-f-]{36}$/i.test(keyRaw) ? keyRaw : null;
  const issued = await issueCustomerReceipt({
    shopId: p.shopId,
    ctx,
    templateData: design.templateData as unknown as Record<string, unknown>,
    templateId: design.templateId,
    templateVersion: design.templateVersion,
    recipientName,
    proviso,
    idempotencyKey,
  });
  if (!issued.ok) return message("limit", 429);
  return html(
    renderA4ReceiptPage({
      receiptNumber: ctx.order.name,
      issueDate: issued.issue.issueDate,
      recipientName: issued.issue.recipientName,
      recipientSuffix: design.templateData.defaultRecipientSuffix || "様",
      amount: issued.issue.amount,
      proviso: issued.issue.proviso,
      isReissue: issued.issue.isReissue,
      reissueLabel: design.templateData.reissueLabel || "再発行",
      tax: customerTaxBreakdown(ctx),
      orderName: ctx.order.name,
      orderDate: ctx.orderDate,
      locationName: ctx.order.retailLocation?.name ?? "",
      issuer: design.issuer,
      backHref: BACK_HREF,
      design: await getCustomerReceiptDesign(p.shopId),
    }),
  );
}
