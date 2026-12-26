/**
 * /app/plan/callback — Shopify 課金承認コールバック
 * Shopify の課金承認後にリダイレクトされる URL。
 * URL の plan だけでは決めず、Shopify の有効な契約（ACTIVE）を読んで、名前が合うときだけプランを保存する
 * （承認しなかった・URL を直に開いたときにプランが変わらないように）。
 */
import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { resolveShop } from "../utils/shopResolver.server";
import { BILLING_PLANS } from "../utils/planFeatures.server";
import { confirmedPlanFromSubscriptions } from "../utils/planChoice";
import { isDevelopmentStore } from "../utils/devStore.server";

const ACTIVE_SUBSCRIPTIONS_QUERY = `#graphql
  query PlanCallbackSubscriptions {
    currentAppInstallation {
      activeSubscriptions { name status test }
    }
  }
`;

export async function loader({ request }: LoaderFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);

  const url = new URL(request.url);
  const requested = url.searchParams.get("plan");

  let subscriptions: Array<{ name?: string | null; status?: string | null; test?: boolean | null }> = [];
  try {
    const res = await admin.graphql(ACTIVE_SUBSCRIPTIONS_QUERY);
    const json = (await res.json()) as {
      data?: { currentAppInstallation?: { activeSubscriptions?: typeof subscriptions } | null } | null;
    };
    subscriptions = json.data?.currentAppInstallation?.activeSubscriptions ?? [];
  } catch (err) {
    console.error("[plan.callback] activeSubscriptions failed:", err instanceof Error ? err.message : err);
  }

  const devStore = await isDevelopmentStore(admin);
  const plan = confirmedPlanFromSubscriptions(
    requested,
    subscriptions,
    { lite: BILLING_PLANS.lite.name, pro: BILLING_PLANS.pro.name },
    { devStore }
  );
  if (plan) {
    await prisma.shop.update({ where: { id: shop.id }, data: { planCode: plan } });
  } else {
    console.warn("[plan.callback] No matching active subscription. Plan not changed. requested:", requested);
  }

  return redirect("/app/plan");
}
