import { applyPrinterProfile } from "../services/receiptPrinterProfile";
/**
 * GET /api/print/receipt/:id
 * 領収書 HTML（Shopify Printing API の src）
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import {
  authenticatePosRequestOrCorsError,
  corsErrorJson,
  corsHtml,
  corsPreflightResponse,
} from "../utils/posAuth.server";
import prisma from "../db.server";
import { renderPrintReceiptHtml } from "../services/printReceiptHtml";
import {
  DEFAULT_TEMPLATE,
  normalizeTemplateData,
  type ReceiptTemplateData,
} from "./api.settings.receipt-template";
import {
  getAppSetting,
  PRINT_SETTINGS_KEY,
  type PrintSettings,
} from "../utils/appSettings.server";
import { resolvePaperWidthMm } from "../services/printUnification.server";
import { parseReceiptPrintSnapshot, receiptIssueDateInTimeZone, withReissueMark } from "../services/receiptPrintSnapshot.server";
import { getShopTimezoneForDaily } from "../utils/shopTimezone.server";
import { PRINT_CSP } from "../services/receiptLayoutPrint.server";
import { insertPrintMarkAtTop, printMarksFor } from "../services/printMarks";
import { getPrintMarkSettings, wasPrinted } from "../services/printMarks.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  try {
    const authResult = await authenticatePosRequestOrCorsError(request);
    if (authResult instanceof Response) return authResult;
    const { admin, shop } = authResult;
    const id = params.id;
    if (!id) {
      return corsErrorJson(request, { ok: false, error: "id is required" }, 400);
    }

    const issued = await prisma.receiptIssue.findFirst({
      where: { id, shopId: shop.id },
    });
    if (!issued) {
      return corsHtml(
        request,
        `<!DOCTYPE html><html><body><p>領収書が見つかりません。</p></body></html>`,
        { status: 404 },
      );
    }

    const snapshot = parseReceiptPrintSnapshot(issued.printSnapshotJson);
    if (issued.printSnapshotJson != null && !snapshot) {
      return corsHtml(
        request,
        `<!DOCTYPE html><html lang="ja"><body><p>発行時の領収書データを読み取れないため、現在設定での再生成は行いません。</p></body></html>`,
        { status: 409 },
      );
    }

    const printSettings =
      (await getAppSetting<Partial<PrintSettings>>(shop.id, PRINT_SETTINGS_KEY)) ?? {};
    const paper = resolvePaperWidthMm(printSettings);
    // 再印字の印（印字設定でオンにした店だけ）。発行したときの領収書の上に足すだけで、中身は変えない
    const markSettings = await getPrintMarkSettings(shop.id);
    const isReprint = markSettings.receiptReprint ? await wasPrinted(shop.id, "receipt", issued.id) : false;
    const printMarks = printMarksFor("receipt", { isReprint }, markSettings);
    if (snapshot) {
      const html = applyPrinterProfile(insertPrintMarkAtTop(snapshot.renderedHtmlByPaperWidth[paper], printMarks), printSettings.receiptPrinterProfile, paper);
      // レイアウト（#69）で作った領収書は、スクリプトを止める CSP をヘッダーでも付ける
      const fromLayout = html.includes('http-equiv="Content-Security-Policy"');
      return corsHtml(request, html, fromLayout ? { headers: { "Content-Security-Policy": PRINT_CSP } } : undefined);
    }

    let templateData: ReceiptTemplateData = normalizeTemplateData({ ...DEFAULT_TEMPLATE });
    if (issued.templateId) {
      const tmpl = await prisma.receiptTemplate.findFirst({
        where: { id: issued.templateId, shopId: shop.id },
      });
      if (tmpl?.templateJson) {
        templateData = normalizeTemplateData(
          JSON.parse(tmpl.templateJson) as Record<string, unknown>,
        );
      }
    } else {
      const tmpl = await prisma.receiptTemplate.findFirst({
        where: { shopId: shop.id, isActive: true },
        orderBy: { updatedAt: "desc" },
      });
      if (tmpl?.templateJson) {
        templateData = normalizeTemplateData(
          JSON.parse(tmpl.templateJson) as Record<string, unknown>,
        );
      }
    }

    const location = issued.locationId
      ? await prisma.location.findFirst({
          where: { shopId: shop.id, shopifyLocationGid: issued.locationId },
        })
      : null;

    const currentLocationName = location?.displayName ?? location?.name ?? "";
    const html = renderPrintReceiptHtml({
      kind: "receipt",
      title: "領　収　書",
      recipientName: issued.recipientName ?? "",
      proviso: issued.proviso ?? (templateData as { defaultProviso?: string }).defaultProviso ?? "お買上品代として",
      amount: Number(issued.amount),
      currency: issued.currency ?? "JPY",
      // 店のタイムゾーンの暦日（紙面を保存する前に発行した領収書だけがここを通る）
      issueDate: receiptIssueDateInTimeZone(issued.createdAt, await getShopTimezoneForDaily(admin, shop.id)),
      orderName: issued.orderName ?? undefined,
      locationName: currentLocationName,
      companyName: templateData.companyName,
      address: templateData.address,
      phone: templateData.phone,
      showOrderNumber: Boolean(
        (templateData as { showOrderNumber?: boolean }).showOrderNumber ??
          templateData.showOrderName,
      ),
      showDate: Boolean(
        (templateData as { showDate?: boolean }).showDate ?? templateData.showIssueDate,
      ),
      paperWidthMm: paper,
    });
    // 紙面を保存する前の領収書: 再発行の印（T 2026-12-06）を入れてから、再印字の印をその上に足す
    const withReissue = withReissueMark(html, issued.isReissue, templateData as unknown as Record<string, unknown>);
    return corsHtml(request, applyPrinterProfile(insertPrintMarkAtTop(withReissue, printMarks), printSettings.receiptPrinterProfile, paper));
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return corsErrorJson(request, { ok: false, error: message }, 500);
  }
}

export async function action({ request }: ActionFunctionArgs) {
  if (request.method === "OPTIONS") return corsPreflightResponse(request);
  return new Response(null, { status: 405 });
}
