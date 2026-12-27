/**
 * APP_SUBSCRIPTIONS_UPDATE webhook（公開用だけ。shopify.app.public.toml）
 * 契約が変わったとき（解約・期限切れ・凍結・承認など）に、有効な契約を読み直して planCode を合わせる。
 * 解約しても planCode が pro のまま残り、Pro の機能が無料で使えていた（#185 見直し P3）。
 *
 * - 有効な契約が無ければ planCode を null（契約なし）にする
 * - 応答に errors がある・契約の一覧を読めないときは何も変えない（200 を返す）
 * - 手で unlimited にした店・テスト課金の契約があるのに開発ストアと分からない店は変えない
 * - 自社用（inhouse）は課金しないので何もしない
 */
import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { BILLING_PLANS, isInhouseMode } from "../utils/planFeatures.server";
import { developmentStoreState } from "../utils/devStore.server";
import { planCodeAfterSubscriptionUpdate, readActiveSubscriptions } from "../utils/planChoice";

const ACTIVE_SUBSCRIPTIONS_QUERY = `#graphql
  query SubscriptionWebhookActive {
    currentAppInstallation {
      activeSubscriptions { name status test }
    }
  }
`;

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, admin, payload } = await authenticate.webhook(request);
  if (isInhouseMode()) return new Response();

  const dbShop = await prisma.shop.findFirst({ where: { shopDomain: shop } });
  if (!dbShop) return new Response();

  const sub = (payload as { app_subscription?: { name?: string; status?: string } } | null)?.app_subscription;
  console.info("[webhooks.app_subscriptions.update]", shop, sub?.name ?? "-", sub?.status ?? "-");

  // セッションが無い（アンインストール済みなど）ときは admin が無い。読めないときは何も変えない
  if (!admin) return new Response();
  try {
    const res = await admin.graphql(ACTIVE_SUBSCRIPTIONS_QUERY);
    const subs = readActiveSubscriptions(await res.json());
    // errors がある・読めないときは「契約なし」にしない（払っている店が Pro を失わないように）
    if (subs === null) {
      console.warn("[webhooks.app_subscriptions.update] activeSubscriptions を読めなかったので変えない", shop);
      return new Response();
    }
    const devStore = await developmentStoreState(admin);
    const next = planCodeAfterSubscriptionUpdate({
      current: dbShop.planCode,
      subs,
      devStore,
      planNames: { lite: BILLING_PLANS.lite.name, pro: BILLING_PLANS.pro.name },
    });
    if (next.change) {
      await prisma.shop.update({ where: { id: dbShop.id }, data: { planCode: next.plan } });
      console.info("[webhooks.app_subscriptions.update] planCode", dbShop.planCode ?? "null", "->", next.plan ?? "null");
    } else {
      console.info("[webhooks.app_subscriptions.update] planCode は変えない:", next.reason, "/", dbShop.planCode ?? "null");
    }
  } catch (err) {
    // 失敗しても 200 を返す（Shopify はやり直すが、読めないままなら変えない）。理由だけログに出す
    console.error("[webhooks.app_subscriptions.update] failed:", err instanceof Error ? err.message : err);
  }
  return new Response();
};
