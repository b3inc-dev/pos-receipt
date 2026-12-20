/**
 * POST /api/receipts/issue
 * 要件書 §21.5: 領収書発行・再発行 + DB保存
 *
 * リトライ安全: クライアントが idempotencyKey（UUID）を送信することで、
 * ネットワーク再試行時に重複発行を防ぐ。同一キーが既存の場合は既存レコードを返す。
 */
import type { ActionFunctionArgs } from "react-router";
import { authenticatePosRequestOrCorsError, corsErrorJson, corsPreflightResponse } from "../utils/posAuth.server";
import prisma from "../db.server";
import { DEFAULT_TEMPLATE, type ReceiptTemplateData } from "./api.settings.receipt-template";
import {
  encodeReceiptPrintSnapshot,
  receiptIssueDateInTimeZone,
  renderReceiptHtmlByPaperWidth,
  storedReceiptIssueDate,
  withReissueMark,
} from "../services/receiptPrintSnapshot.server";
import { getPrintLayout, renderLayoutForPrint } from "../services/receiptLayoutPrint.server";
import { LAYOUT_RECEIPT_ORDER_QUERY, receiptTemplateData } from "../services/receiptLayoutAdapters";
import { getShopTimezoneForDaily } from "../utils/shopTimezone.server";
import { getAppSetting } from "../utils/appSettings.server";
import { issuerNameAtIssue, normalizeStaffId, parseStaffNameMap, STAFF_DISPLAY_NAMES_SETTING_KEY } from "../utils/receiptIssuer";

const ORDER_QUERY = `#graphql
  query ReceiptIssueOrder($id: ID!) {
    order(id: $id) {
      id
      name
      createdAt
      totalPriceSet { shopMoney { amount currencyCode } }
      retailLocation { id name }
    }
  }
`;

export async function action({ request }: ActionFunctionArgs) {
  if (request.method === "OPTIONS") return corsPreflightResponse(request);
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }
  try {
    const authResult = await authenticatePosRequestOrCorsError(request);
    if (authResult instanceof Response) return authResult;
    const { admin, shop, corsJson } = authResult;
    // 発行日は店のタイムゾーンの暦日（UTC の日付だと日本時間 0:00〜8:59 の発行が前の日になる）
    const shopTimezone = await getShopTimezoneForDaily(admin, shop.id);

    const body = await request.json() as Record<string, unknown>;
    const { orderId, recipientName, proviso, isReissue, staffMemberId, idempotencyKey } = body;
    // 発行者＝領収書を発行した人（POS のピン留め中スタッフ）。名前は「スタッフ名」の登録から。自由入力の createdBy は受けない
    const createdByStaffId = normalizeStaffId(staffMemberId);
    const createdByName = createdByStaffId
      ? issuerNameAtIssue(
          createdByStaffId,
          parseStaffNameMap(await getAppSetting(shop.id, STAFF_DISPLAY_NAMES_SETTING_KEY).catch(() => null)),
        )
      : null;

    if (!orderId) {
      return corsJson({ ok: false, error: "orderId is required" }, { status: 400 });
    }

    // ── 冪等性チェック ──────────────────────────────────────────────────────
    // 同一 idempotencyKey が既に存在する場合は重複発行せず既存レコードを返す
    if (idempotencyKey && typeof idempotencyKey === "string") {
      const existing = await prisma.receiptIssue.findUnique({
        where: { idempotencyKey },
      });
      if (existing) {
        return corsJson(
          {
            ok: true,
            idempotent: true,
            receipt: {
              receiptIssueId: existing.id,
              orderId: existing.orderId,
              orderName: existing.orderName,
              recipientName: existing.recipientName,
              proviso: existing.proviso,
              amount: Number(existing.amount),
              currency: existing.currency,
              // 紙面に残っている発行日を優先（店の設定を後で変えても、紙・再印刷と同じ日を返す）
              issueDate: storedReceiptIssueDate(existing.printSnapshotJson, existing.createdAt, shopTimezone),
              isReissue: existing.isReissue,
              templateVersion: existing.templateVersion,
            },
          },
          { status: 200 }
        );
      }
    }

    const gid = String(orderId).startsWith("gid://")
      ? String(orderId)
      : `gid://shopify/Order/${orderId}`;
    const rawOrderId = gid.replace("gid://shopify/Order/", "");

    const orderRes = await admin.graphql(ORDER_QUERY, { variables: { id: gid } });
    const orderJson = await orderRes.json() as {
      data?: {
        order?: {
          id: string;
          name: string;
          totalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
          retailLocation?: { id: string; name: string } | null;
        } | null;
      };
    };

    const order = orderJson.data?.order;
    if (!order) {
      return corsJson({ ok: false, error: "Order not found" }, { status: 404 });
    }

    const tmpl = await prisma.receiptTemplate.findFirst({
      where: { shopId: shop.id, isActive: true },
      orderBy: { updatedAt: "desc" },
    });
    const templateData: ReceiptTemplateData = {
      ...DEFAULT_TEMPLATE,
      ...(tmpl ? (JSON.parse(tmpl.templateJson) as Partial<ReceiptTemplateData>) : {}),
    };

    const effectiveProviso = String(proviso || templateData.defaultProviso || "お買上品代として");
    const locationId = order.retailLocation?.id ?? "";
    const locationName = order.retailLocation?.name ?? "";
    // 管理画面のレイアウト（#69）を「印字に使う」にしているときだけ。発行の時点の HTML を保存する（再印刷も同じ紙面）
    const receiptLayout = await getPrintLayout(shop.id, "receipt");
    let layoutSource: {
      shop: { name?: string; currencyCode?: string } | null;
      order: Record<string, unknown> | null;
      timezone: string;
    } | null = null;
    if (receiptLayout) {
      try {
        const res = await admin.graphql(LAYOUT_RECEIPT_ORDER_QUERY, { variables: { id: gid } });
        const json = (await res.json()) as {
          errors?: unknown[];
          data?: { shop?: { name?: string; currencyCode?: string }; order?: Record<string, unknown> | null };
        };
        if (!json.errors?.length && json.data?.order) {
          layoutSource = {
            shop: json.data.shop ?? null,
            order: json.data.order,
            timezone: shopTimezone,
          };
        }
      } catch {
        layoutSource = null;
      }
    }

    const issued = await prisma.$transaction(async (tx) => {
      const created = await tx.receiptIssue.create({
        data: {
          shopId: shop.id,
          orderId: rawOrderId,
          orderName: order.name,
          locationId,
          recipientName: String(recipientName || ""),
          proviso: effectiveProviso,
          amount: Number(order.totalPriceSet.shopMoney.amount),
          currency: order.totalPriceSet.shopMoney.currencyCode,
          templateId: tmpl?.id ?? null,
          templateVersion: tmpl?.version ?? 1,
          isReissue: Boolean(isReissue),
          createdBy: createdByName,
          createdByStaffId,
          idempotencyKey: idempotencyKey && typeof idempotencyKey === "string"
            ? idempotencyKey
            : null,
        },
      });

      const createdIssueDate = receiptIssueDateInTimeZone(created.createdAt, shopTimezone);
      let rendered: Record<58 | 80, string> = renderReceiptHtmlByPaperWidth(
        { ...created, proviso: created.proviso ?? effectiveProviso },
        locationName,
        templateData as unknown as Record<string, unknown>,
        createdIssueDate,
      );
      if (receiptLayout && layoutSource) {
        // レイアウトで作れなくても（タイムゾーンの設定の誤りなど）領収書の発行は止めない
        try {
          const data = receiptTemplateData({
            shop: layoutSource.shop,
            order: layoutSource.order,
            issue: {
              recipientName: created.recipientName ?? "",
              proviso: created.proviso ?? effectiveProviso,
              amount: Number(created.amount),
              currency: created.currency ?? "JPY",
              orderName: created.orderName ?? "",
              createdAt: created.createdAt,
            },
            timezone: layoutSource.timezone,
            printedAt: created.createdAt.toISOString(),
          });
          const html58 = renderLayoutForPrint(receiptLayout, data, 58);
          const html80 = renderLayoutForPrint(receiptLayout, data, 80);
          // どちらかでも作れなければ、今までの領収書のまま（58 と 80 で紙面が違うものを保存しない）
          // 再発行の印は標準の紙と同じく、レイアウトの紙のいちばん上にも入れる（T 2026-12-06）
          if (html58 && html80) {
            const t = templateData as unknown as Record<string, unknown>;
            rendered = {
              58: withReissueMark(html58, created.isReissue, t),
              80: withReissueMark(html80, created.isReissue, t),
            };
          }
        } catch (e) {
          console.warn("[receipt-layout] receipt render failed; using the standard receipt", {
            error: (e instanceof Error ? e.message : String(e)).slice(0, 200),
          });
        }
      }
      const printSnapshotJson = encodeReceiptPrintSnapshot({
        locationName,
        templateData: templateData as unknown as Record<string, unknown>,
        issueDate: createdIssueDate,
        renderedHtmlByPaperWidth: rendered,
      });

      return tx.receiptIssue.update({
        where: { id: created.id },
        data: { printSnapshotJson },
      });
    });

    const issueDate = receiptIssueDateInTimeZone(issued.createdAt, shopTimezone);

    const receiptData = {
      receiptIssueId: issued.id,
      orderId: rawOrderId,
      orderName: order.name,
      recipientName: String(recipientName || ""),
      proviso: effectiveProviso,
      amount: Number(order.totalPriceSet.shopMoney.amount),
      currency: order.totalPriceSet.shopMoney.currencyCode,
      issueDate,
      locationName,
      companyName: templateData.companyName,
      address: templateData.address,
      phone: templateData.phone,
      showOrderNumber: templateData.showOrderNumber,
      showDate: templateData.showDate,
      isReissue: Boolean(isReissue),
      templateVersion: tmpl?.version ?? 1,
    };

    return corsJson({ ok: true, idempotent: false, receipt: receiptData }, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return corsErrorJson(request, { ok: false, error: message }, 500);
  }
}
