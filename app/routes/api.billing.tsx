/**
 * GET /api/billing → 現在のプラン状態（管理画面から呼ぶ場合用）
 * ※ サブスクリプション作成は app.plan.tsx の action で行う
 *
 * 要件書 §3 / §Epic G: プラン制御
 */
import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { resolveShop } from "../utils/shopResolver.server";
import { getFullAccess, isInhouseMode, planLabel } from "../utils/planFeatures.server";
import { createTranslator } from "../utils/i18n";
import { homePlanLabelKey } from "../utils/homePlanLabel";

const APP_SUBSCRIPTION_QUERY = `#graphql
  query CurrentSubscription {
    currentAppInstallation {
      activeSubscriptions {
        id name status currentPeriodEnd trialDays
      }
    }
  }
`;

export async function loader({ request }: LoaderFunctionArgs) {
  try {
    const { admin, session } = await authenticate.admin(request);
    const shop = await resolveShop(session.shop, admin);

    const fullAccess = await getFullAccess(admin, session);
    if (fullAccess) {
      return Response.json({
        planCode: "unlimited",
        // プランの名前は辞書の 1 か所から（#195 見直し P3）。出る日本語は前と同じ
        planLabel: createTranslator("ja")(homePlanLabelKey({ fullAccess: true, inhouse: isInhouseMode(), planCode: shop.planCode })),
        isInhouse: true,
        activeSubscriptions: [],
      });
    }

    let activeSubscriptions: { id: string; name: string; status: string }[] = [];
    try {
      const res = await admin.graphql(APP_SUBSCRIPTION_QUERY);
      const json = await res.json() as {
        data?: {
          currentAppInstallation?: {
            activeSubscriptions?: { id: string; name: string; status: string; currentPeriodEnd: string }[];
          };
        };
      };
      activeSubscriptions = json.data?.currentAppInstallation?.activeSubscriptions ?? [];
    } catch {}

    return Response.json({
      planCode: shop.planCode === "standard" ? "lite" : (shop.planCode ?? "lite"),
      planLabel: planLabel(shop.planCode),
      isInhouse: false,
      activeSubscriptions,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return Response.json({ ok: false, error: message }, { status: 500 });
  }
}
