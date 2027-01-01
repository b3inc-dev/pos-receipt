/**
 * /api/receipt-extras/sync — 標準のレシートに出す「発送予定日」「スタッフ一覧」を注文のメタフィールドに書く
 *
 * - GET: この店で使っているか（POS の裏の拡張が、会計のたびに呼ぶかを決める）
 * - POST { orderId, staffMemberId? }: 会計の完了のすぐあとに POS の裏の拡張から。オフの店は何もしない
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticatePosRequestOrCorsError, corsErrorJson, corsPreflightResponse } from "../utils/posAuth.server";
import { normalizeStaffId } from "../utils/receiptIssuer";
import { getStandardReceiptExtrasSettings, syncReceiptExtrasForOrder } from "../services/standardReceiptExtras.server";

export async function loader({ request }: LoaderFunctionArgs) {
  if (request.method === "OPTIONS") return corsPreflightResponse(request);
  try {
    const authResult = await authenticatePosRequestOrCorsError(request);
    if (authResult instanceof Response) return authResult;
    const { shop, corsJson } = authResult;
    const settings = await getStandardReceiptExtrasSettings(shop.id);
    return corsJson({ ok: true, enabled: settings.enabled });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return corsErrorJson(request, { ok: false, error: message }, 500);
  }
}

export async function action({ request }: ActionFunctionArgs) {
  if (request.method === "OPTIONS") return corsPreflightResponse(request);
  if (request.method !== "POST") return corsErrorJson(request, { error: "Method not allowed" }, 405);
  try {
    const authResult = await authenticatePosRequestOrCorsError(request);
    if (authResult instanceof Response) return authResult;
    const { admin, shop, corsJson } = authResult;
    const body = (await request.json().catch(() => ({}))) as { orderId?: unknown; staffMemberId?: unknown };
    const orderId = String(body.orderId ?? "").replace(/^gid:\/\/shopify\/Order\//, "");
    if (!/^\d{1,20}$/.test(orderId)) return corsJson({ ok: false, error: "orderId is required" }, { status: 400 });
    const r = await syncReceiptExtrasForOrder(admin, shop.id, orderId, normalizeStaffId(body.staffMemberId));
    return corsJson({ ok: true, status: r.status, changed: r.status === "ok" ? r.changed : false });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.warn("[receipt-extras] sync failed", message);
    return corsErrorJson(request, { ok: false, error: message }, 500);
  }
}
