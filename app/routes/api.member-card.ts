/**
 * POST /api/member-card
 * LIFF 会員証用 API。カスタムアプリ（APP_DISTRIBUTION=inhouse）でのみ有効。
 * OPTIONS（CORS プリフライト）は loader で処理する。
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { unauthenticated } from "../shopify.server";
import { verifyLineIdToken } from "../lib/line.server";
import { prismaLineIndexStore } from "../lib/memberCardLineIndexStore.server";
import {
  getMemberIdByLineId,
  type GetMemberIdResponse,
} from "../lib/customer.server";
import { isInhouseMode } from "../utils/planFeatures.server";
import { memberCardIndexPersistEnabled } from "../utils/memberCardIndexRun";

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

  // 以前は店ごとに 1 列に並べていたが、全件を見る人（約 8 分）の後ろでタグで見つかる人まで数十分待ち、
  // 待つ間に Shopify の鍵が切れて 401 でまとめて失敗した（2026-12-19）。
  // 全件を見るのは getMemberIdByLineId の中で同時に 1 回にまとめたので、ここでは並べない。
  const memberResult: GetMemberIdResponse = await getMemberIdByLineId(admin, verifyResult.sub, {
    shop,
    // 表づくりは 25 分以上かかることがあるので、途中で鍵を取り直す（12/22 の途中 401）。
    freshAdmin: async () => (await unauthenticated.admin(shop)).admin,
    // 表を DB にも残す（出し直したあとも全件を読み直さない。T さんの決定 2026-12-29・案 B）。
    // 環境変数 MEMBER_CARD_INDEX_PERSIST=off で止める（メモリの表だけの前の動きに戻る。#199 見直し P3②）
    ...(memberCardIndexPersistEnabled() ? { indexStore: prismaLineIndexStore } : {}),
  });

  if (!memberResult.ok) {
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
