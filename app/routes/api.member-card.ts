/**
 * POST /api/member-card
 * LIFF 会員証用 API。カスタムアプリ（APP_DISTRIBUTION=inhouse）でのみ有効。
 * OPTIONS（CORS プリフライト）は loader で処理する。
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { unauthenticated } from "../shopify.server";
import { verifyLineIdToken } from "../lib/line.server";
import {
  getMemberByCustomerId,
  getMemberIdByLineId,
  type GetMemberIdResponse,
} from "../lib/customer.server";
import { isInhouseMode } from "../utils/planFeatures.server";
import {
  backgroundLookupDisabled,
  enqueueMemberCardLookup,
  forgetCustomerId,
  rememberedCustomerId,
  rememberedNotFound,
} from "../services/memberCardLookupQueue.server";

/**
 * 会員を探す。裏の探し直しが使えるときは、画面ではタグ（と裏で見つけて覚えた顧客 ID）だけを見て、
 * 見つからなければ裏の仕事に積んで PREPARING を返す（全件スキャンで店の読み取りの枠を使い切らないため。
 * 2026-12-05 の件）。MEMBER_CARD_BACKGROUND_LOOKUP=0 なら前と同じく画面の中で全件を探す。
 */
async function findMember(
  admin: Parameters<typeof getMemberIdByLineId>[0],
  shop: string,
  sub: string,
): Promise<GetMemberIdResponse | { ok: false; error: "PREPARING" }> {
  if (backgroundLookupDisabled()) return getMemberIdByLineId(admin, sub, { shop });

  const customerId = rememberedCustomerId(shop, sub);
  if (customerId) {
    const byId = await getMemberByCustomerId(admin, customerId, sub);
    if (byId) return byId;
    forgetCustomerId(shop, sub);
  }
  const tagged = await getMemberIdByLineId(admin, sub, { shop, tagOnly: true });
  if (tagged.ok || tagged.error !== "NEEDS_LOOKUP") return tagged;
  if (rememberedNotFound(shop, sub)) return { ok: false, error: "CUSTOMER_NOT_FOUND" };
  const queued = await enqueueMemberCardLookup(shop, sub);
  if (!queued) return { ok: false, error: "THROTTLED" };
  return { ok: false, error: "PREPARING" };
}

/** ショップごとに会員検索を直列化し、同時 GraphQL 呼び出しを抑えて Throttled を防ぐ */
type MemberLookupResponse = GetMemberIdResponse | { ok: false; error: "PREPARING" };
const shopMemberCardQueue = new Map<string, Promise<MemberLookupResponse>>();

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function jsonResponse(
  data: Record<string, unknown>,
  init: ResponseInit = {}
): Response {
  const headers = new Headers(init.headers);
  Object.entries(CORS_HEADERS).forEach(([k, v]) => headers.set(k, v));
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export async function loader({ request }: LoaderFunctionArgs) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  return jsonResponse({ ok: false, message: "METHOD_NOT_ALLOWED" }, { status: 405 });
}

export async function action({ request }: ActionFunctionArgs) {

  if (request.method === "POST") {
    console.info("[member-card] POST /api/member-card received");
  }

  if (!isInhouseMode()) {
    return jsonResponse({ ok: false, message: "FORBIDDEN" }, { status: 403 });
  }

  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, message: "SYSTEM_ERROR" },
      { status: 405 }
    );
  }

  let body: { idToken?: string; shop?: string };
  try {
    body = (await request.json()) as { idToken?: string; shop?: string };
  } catch {
    return jsonResponse(
      { ok: false, message: "SYSTEM_ERROR" },
      { status: 400 }
    );
  }

  const idToken = typeof body.idToken === "string" ? body.idToken.trim() : "";
  const shop = typeof body.shop === "string" ? body.shop.trim() : "";

  if (!idToken || !shop) {
    return jsonResponse(
      { ok: false, message: "SYSTEM_ERROR" },
      { status: 400 }
    );
  }

  const verifyResult = await verifyLineIdToken(idToken);
  if (!verifyResult.ok) {
    // 理由は verifyLineIdToken がもうログに出している（LINE の本文は出さない）
    if (verifyResult.error === "LINE_UNAVAILABLE") {
      // LINE の混雑・障害。トークンが悪いとは限らないので 401 にしない（画面は「混雑しています」）
      return jsonResponse({ ok: false, message: "THROTTLED" }, { status: 503 });
    }
    const message = verifyResult.error === "ID_TOKEN_EXPIRED" ? "ID_TOKEN_EXPIRED" : "LINE_AUTH_FAILED";
    return jsonResponse({ ok: false, message }, { status: 401 });
  }

  let admin;
  try {
    const result = await unauthenticated.admin(shop);
    admin = result.admin;
  } catch (err) {
    console.error("unauthenticated.admin failed for shop:", shop, err);
    return jsonResponse(
      { ok: false, message: "SYSTEM_ERROR" },
      { status: 500 }
    );
  }

  const memberResult = await ((): Promise<MemberLookupResponse> => {
    const prev = shopMemberCardQueue.get(shop) ?? Promise.resolve();
    const task = prev
      .then(() => findMember(admin, shop, verifyResult.sub))
      .finally(() => {
        if (shopMemberCardQueue.get(shop) === task) shopMemberCardQueue.delete(shop);
      });
    shopMemberCardQueue.set(shop, task);
    return task;
  })();

  if (!memberResult.ok) {
    if (memberResult.error === "PREPARING") {
      // 裏で探している。画面は少しずつ取り直す
      return jsonResponse({ ok: false, message: "PREPARING" }, { status: 202 });
    }
    const status =
      memberResult.error === "CUSTOMER_NOT_FOUND"
        ? 404
        : memberResult.error === "MEMBER_ID_NOT_SET"
          ? 422
          : memberResult.error === "THROTTLED"
            ? 503
            : 500;
    const message =
      memberResult.error === "CUSTOMER_NOT_FOUND"
        ? "CUSTOMER_NOT_LINKED"
        : memberResult.error === "MEMBER_ID_NOT_SET"
          ? "MEMBER_ID_NOT_SET"
          : memberResult.error === "THROTTLED"
            ? "THROTTLED"
            : "SYSTEM_ERROR";
    return jsonResponse({ ok: false, message }, { status });
  }

  return jsonResponse({
    ok: true,
    memberId: memberResult.memberId,
    rankName: memberResult.rankName ?? null,
    pointsApproved: memberResult.pointsApproved ?? null,
    rankDecisionPurchasePrice: memberResult.rankDecisionPurchasePrice ?? null,
    expiryDate: memberResult.expiryDate ?? null,
    expiringPoints: memberResult.expiringPoints ?? null,
  });
}
