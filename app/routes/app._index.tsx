/**
 * /app — 管理画面トップ
 */
import type { ReactNode } from "react";
import type { LoaderFunctionArgs } from "react-router";
import { isDevelopmentStore } from "../utils/devStore.server";
import { useLoaderData, useLocation, useNavigate } from "react-router";
import {
  Page,
  Card,
  Text,
  Badge,
  Button,
  BlockStack,
  InlineStack,
  Banner,
} from "@shopify/polaris";
import { authenticate } from "../shopify.server";
import { resolveShop } from "../utils/shopResolver.server";
import { getFullAccess, isInhouseMode } from "../utils/planFeatures.server";
import { homePlanLabelKey } from "../utils/homePlanLabel";
import { useI18n } from "../components/I18nProvider";
import {
  getAppSetting,
  GENERAL_SETTINGS_KEY,
  type GeneralSettings,
} from "../utils/appSettings.server";
import { resolvePrivacyPolicyUrl } from "../utils/privacyPolicyUrl";
import { PolarisPageWrapper } from "../components/PolarisPageWrapper";

export async function loader({ request }: LoaderFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);
  const fullAccess = await getFullAccess(admin, session);
  const general = await getAppSetting<Partial<GeneralSettings>>(shop.id, GENERAL_SETTINGS_KEY);
  const privacyPolicyUrl = resolvePrivacyPolicyUrl(general?.privacyPolicyUrl);
  // 「システム診断」の枠は開発ストアだけに出す（T さんの決定 2026-11-22。読めなければ出さない）
  const isDevStore = await isDevelopmentStore(admin);
  return {
    planCode: shop.planCode === "standard" ? "lite" : (shop.planCode ?? "lite"),
    // 言葉は画面で辞書から出す（言葉の切り替え ②）。決め方は前と同じ
    planLabelKey: homePlanLabelKey({ fullAccess, inhouse: isInhouseMode(), planCode: shop.planCode }),
    isInhouse: fullAccess,
    distribution: isInhouseMode() ? "inhouse" : "public",
    privacyPolicyUrl,
    isDevStore,
  };
}

export default function AppIndex() {
  const { planCode, planLabelKey, isInhouse, distribution, privacyPolicyUrl, isDevStore } =
    useLoaderData<typeof loader>();
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useI18n();
  const isPro = isInhouse || planCode === "pro" || planCode === "unlimited";
  const q = location.search || "";

  const to = (path: string) => () => navigate(path + q);

  return (
    <PolarisPageWrapper>
      <Page title={t("nav.home")}>
        <div className="AdminHome">
          <div className="AdminHome-summary">
            <Card>
              <BlockStack gap="300">
                <p className="AdminHome-title">{t("home.plan.heading")}</p>
                <InlineStack align="space-between" blockAlign="center" gap="200">
                  <Text variant="headingLg" as="p">{t(planLabelKey)}</Text>
                  <Badge tone={isPro ? "success" : "info"}>
                    {distribution === "inhouse" ? t("home.plan.badgeInhouse") : t("home.plan.badgePublic")}
                  </Badge>
                </InlineStack>
                <p className="AdminHome-copy">
                  {t("home.plan.posHint")}
                </p>
                {!isInhouse && !isPro && (
                  <Banner tone="info">
                    <BlockStack gap="200">
                      <Text as="p">
                        {t("home.plan.upgradeHint")}
                      </Text>
                      <Button onClick={to("/app/plan")} variant="primary">
                        {t("home.plan.upgrade")}
                      </Button>
                    </BlockStack>
                  </Banner>
                )}
                {(isInhouse || isPro) && (
                  <p className="AdminHome-copy">{t("home.plan.allFeatures")}</p>
                )}
              </BlockStack>
            </Card>
          </div>

          <div className="AdminHome-main">
            <HomeCard
              title={t("home.settlement.title")}
              description={t("home.settlement.description")}
            >
              <Button onClick={to("/app/settlement-history")} variant="primary">{t("home.settlement.history")}</Button>
              <Button onClick={to("/app/special-refund-history")}>{t("home.settlement.adjustments")}</Button>
            </HomeCard>

            <HomeCard title={t("home.receipts.title")} description={t("home.receipts.description")}>
              <Button onClick={to("/app/receipt-layouts")} variant="primary">{t("home.receipts.design")}</Button>
              <Button onClick={to("/app/print-settings")}>{t("home.receipts.printer")}</Button>
              <Button onClick={to("/app/receipt-history")}>{t("home.receipts.history")}</Button>
            </HomeCard>
            <HomeCard title={t("home.salesSummary.title")} description={t("home.salesSummary.description")}>
              <Button onClick={to("/app/sales-summary")} variant="primary">{t("home.salesSummary.open")}</Button>
              <Button onClick={to("/app/sales-summary-settings")}>{t("home.salesSummary.settings")}</Button>
              <Button onClick={to("/app/sales-channels")}>{t("home.salesSummary.channels")}</Button>
            </HomeCard>

            <HomeCard title={t("home.budget.title")} description={t("home.budget.description")}>
              <Button onClick={to("/app/budget-management")} variant="primary">{t("home.budget.store")}</Button>
              <Button onClick={to("/app/channel-budget-management")}>{t("home.budget.channel")}</Button>
              <Button onClick={to("/app/budget-settings")}>{t("home.budget.settings")}</Button>
            </HomeCard>

            <HomeCard
              title={t("home.stores.title")}
              description={t("home.stores.description")}
            >
              <Button onClick={to("/app/settings")} variant="primary">{t("home.stores.open")}</Button>
              {!isInhouse && (
                <Button onClick={to("/app/plan")} variant={isPro ? "plain" : "primary"}>
                  {isPro ? t("home.stores.planDetail") : t("home.stores.toPro")}
                </Button>
              )}
            </HomeCard>

            {/* システム診断は開発ストアだけ（main 88f0d80・T さんの決定 2026-11-22） */}
            {isDevStore && (
              <HomeCard
                title={t("home.diagnostics.title")}
                description={t("home.diagnostics.description")}
              >
                <Button onClick={to("/app/diagnostics")} variant="primary">{t("home.diagnostics.open")}</Button>
              </HomeCard>
            )}

            <HomeCard
              title={t("home.privacy.title")}
              description={
                privacyPolicyUrl
                  ? t("home.privacy.descriptionSet")
                  : t("home.privacy.descriptionUnset")
              }
            >
              {privacyPolicyUrl ? (
                <Button url={privacyPolicyUrl} external variant="primary">
                  {t("home.privacy.open")}
                </Button>
              ) : (
                <Button onClick={to("/app/general-settings")} variant="primary">{t("home.privacy.openGeneral")}</Button>
              )}
            </HomeCard>
          </div>
        </div>
      </Page>
    </PolarisPageWrapper>
  );
}

function HomeCard({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <Card>
      <BlockStack gap="200">
        <p className="AdminHome-title">{title}</p>
        <p className="AdminHome-copy">{description}</p>
        <InlineStack gap="200" wrap>
          {children}
        </InlineStack>
      </BlockStack>
    </Card>
  );
}
