/**
 * APP_UNINSTALLED webhook
 * アプリのアンインストール時にセッションを削除する
 */
import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { forgetMemberCardShop } from "../lib/customer.server";
import { deleteMemberCardShopIndex } from "../lib/memberCardLineIndexStore.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, session } = await authenticate.webhook(request);

  // Webhook は複数回発火することがある（アンインストール済みの場合 session は null）
  if (session) {
    await prisma.session.deleteMany({ where: { shop } });
  }

  // 会員証の表（LINE ID のハッシュ → 顧客）を消す（メモリと DB。T さんの決定 2026-12-29）。失敗しても 200 を返す
  forgetMemberCardShop(shop);
  await deleteMemberCardShopIndex(shop).catch((e) => console.error("[webhooks.app.uninstalled] member-card index delete failed", e));

  return new Response();
};
