/**
 * /app/plan — プラン・課金管理ページ（POS Stock / location-stock-indicator と同様のフラット構造）
 * 要件書 §3 / §Epic G
 *
 * 「アップグレード」ボタン → action → Shopify 課金承認 URL へリダイレクト
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { redirect, useLoaderData, useFetcher, useLocation, useNavigate } from "react-router";
import {
  Page,
  Layout,
  Card,
  Text,
  Badge,
  Button,
  BlockStack,
  InlineStack,
  List,
  Banner,
  Box,
  Divider,
} from "@shopify/polaris";
import { authenticate } from "../shopify.server";
import { SystemPageNav } from "../components/SystemPageNav";
import { resolveShop } from "../utils/shopResolver.server";
import {
  isInhouseMode,
  getFullAccess,
  PLAN_FEATURES,
  BILLING_PLANS,
  BILLING_TRIAL_DAYS,
  EXTRA_LOCATION_PRICE_USD,
  EXTRA_LOCATION_USAGE_BILLING_ENABLED,
} from "../utils/planFeatures.server";
import { PolarisPageWrapper } from "../components/PolarisPageWrapper";
import { createTranslator } from "../utils/i18n";
import { trialText } from "../utils/planTrialText";
import { useI18n } from "../components/I18nProvider";
import { homePlanLabelKey } from "../utils/homePlanLabel";
import { isDevelopmentStore } from "../utils/devStore.server";
import { billingTestCharge, planPageMode, remainingTrialDays } from "../utils/planChoice";

const SUBSCRIPTION_QUERY = `#graphql
  query CurrentSubscription {
    currentAppInstallation {
      activeSubscriptions {
        id name status currentPeriodEnd trialDays
      }
    }
  }
`;

// 無料期間の残りを数えるため、これまでの契約（解約・期限切れも含む）を読む
const ALL_SUBSCRIPTIONS_QUERY = `#graphql
  query AllSubscriptionsForTrial {
    currentAppInstallation {
      allSubscriptions(first: 50, sortKey: CREATED_AT) {
        nodes { status createdAt test }
      }
    }
  }
`;

type AdminGraphqlClient = { graphql: (query: string) => Promise<Response> };

/** 残りの無料日数。読めないときは null（課金を作らない）。 */
async function loadRemainingTrialDays(admin: AdminGraphqlClient, devStore: boolean): Promise<number | null> {
  try {
    const res = await admin.graphql(ALL_SUBSCRIPTIONS_QUERY);
    const json = (await res.json()) as {
      errors?: unknown;
      data?: {
        currentAppInstallation?: {
          allSubscriptions?: { nodes?: Array<{ status?: string | null; createdAt?: string | null; test?: boolean | null }> } | null;
        } | null;
      } | null;
    };
    const nodes = json.data?.currentAppInstallation?.allSubscriptions?.nodes;
    if (json.errors || !Array.isArray(nodes)) return null;
    return remainingTrialDays(nodes, new Date(), BILLING_TRIAL_DAYS, { devStore });
  } catch {
    return null;
  }
}

const APP_SUBSCRIPTION_CREATE = `#graphql
  mutation AppSubscriptionCreate(
    $name: String!
    $returnUrl: String!
    $lineItems: [AppSubscriptionLineItemInput!]!
    $test: Boolean
    $trialDays: Int
  ) {
    appSubscriptionCreate(name: $name, returnUrl: $returnUrl, lineItems: $lineItems, test: $test, trialDays: $trialDays) {
      userErrors { field message }
      confirmationUrl
      appSubscription { id status }
    }
  }
`;

// ── Loader ────────────────────────────────────────────────────────────────────

export async function loader({ request }: LoaderFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);
  const fullAccess = await getFullAccess(admin, session);
  const inhouse = isInhouseMode();
  // 開発ストアは全機能無料のまま、審査で課金の流れを見せられるようプランを選べるようにする（テスト課金）
  const devStore = !inhouse && fullAccess ? await isDevelopmentStore(admin) : false;
  const mode = planPageMode({ inhouse, fullAccess, devStore });

  let activeSubscriptions: { id: string; name: string; status: string; currentPeriodEnd: string }[] = [];
  if (mode.canChoosePlan) {
    try {
      const res = await admin.graphql(SUBSCRIPTION_QUERY);
      const json = await res.json() as {
        data?: {
          currentAppInstallation?: { activeSubscriptions?: typeof activeSubscriptions };
        };
      };
      activeSubscriptions = json.data?.currentAppInstallation?.activeSubscriptions ?? [];
    } catch {}
  }
  // 画面に出す無料期間（プランを変えても付き直らない。読めないときは日数を出さない）
  const trialDaysLeft = mode.canChoosePlan ? await loadRemainingTrialDays(admin, mode.devStore) : null;

  const planCode = shop.planCode === "standard" ? "lite" : (shop.planCode ?? "lite");
  return {
    planCode,
    planLabel: mode.devStore
      ? createTranslator("ja")("home.plan.devStore")
      : // プランの名前は辞書の 1 か所から（#195 見直し P3）。この画面はまだ日本語だけ
        createTranslator("ja")(homePlanLabelKey({ fullAccess, inhouse, planCode: shop.planCode ?? planCode })),
    isInhouse: inhouse,
    fullAccess,
    canChoosePlan: mode.canChoosePlan,
    devStore: mode.devStore,
    activeSubscriptions,
    litePlan: BILLING_PLANS.lite,
    proPlan: BILLING_PLANS.pro,
    liteFeatures: PLAN_FEATURES.lite,
    proFeatures: PLAN_FEATURES.pro,
    trialDays: BILLING_TRIAL_DAYS,
    trialDaysLeft,
    extraLocationPriceUsd: EXTRA_LOCATION_PRICE_USD,
    extraLocationUsageBillingEnabled: EXTRA_LOCATION_USAGE_BILLING_ENABLED,
    memberCardEnabled: isInhouseMode(),
  };
}


// ── Action（サブスクリプション作成 → confirmationUrl へリダイレクト） ──────────

export async function action({ request }: ActionFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  await resolveShop(session.shop, admin);

  if (isInhouseMode()) {
    return { ok: false, error: "自社用モードでは課金不要です" };
  }

  // 画面でボタンを出していない店（全機能を無料で使える店）から送られてきても課金を作らない（#185 見直し P3）
  const fullAccess = await getFullAccess(admin, session);
  const devStore = await isDevelopmentStore(admin);
  if (!planPageMode({ inhouse: false, fullAccess, devStore }).canChoosePlan) {
    return { ok: false, error: "このストアでは、プランを選ばなくてもすべての機能を使えます" };
  }

  // 無料期間は残りの日数だけ（T さんの決定 12/26 18:13）。読めないときは課金を作らない
  const trialDaysLeft = await loadRemainingTrialDays(admin, devStore);
  if (trialDaysLeft === null) {
    return { ok: false, error: "契約の情報を読み込めませんでした。少し待ってから、もう一度お試しください" };
  }

  const formData = await request.formData();
  const planKey = formData.get("plan") === "pro" ? "pro" : "lite";
  const planConfig = BILLING_PLANS[planKey];

  const appUrl = process.env.SHOPIFY_APP_URL ?? "";
  const returnUrl = `${appUrl}/app/plan/callback?plan=${planKey}&shop=${session.shop}`;

  const res = await admin.graphql(APP_SUBSCRIPTION_CREATE, {
    variables: {
      name: planConfig.name,
      returnUrl,
      // 開発ストアは必ずテスト課金（請求されない）。ふつうの店は今までどおり
      test: billingTestCharge({ devStore, nodeEnv: process.env.NODE_ENV }),
      // 無料期間 14 日（T さんの決定 12/26 15:57）。最初の契約からの残りの日数だけ。0 なら付けない
      ...(trialDaysLeft > 0 ? { trialDays: trialDaysLeft } : {}),
      lineItems: [
        {
          plan: {
            appRecurringPricingDetails: {
              price: { amount: String(planConfig.amount), currencyCode: planConfig.currencyCode },
              interval: "EVERY_30_DAYS",
            },
          },
        },
      ],
    },
  });

  const json = await res.json() as {
    data?: {
      appSubscriptionCreate?: {
        confirmationUrl?: string;
        userErrors?: { field: string; message: string }[];
      };
    };
  };

  const result = json.data?.appSubscriptionCreate;
  const userErrors = result?.userErrors ?? [];
  if (userErrors.length > 0) {
    return { ok: false, error: userErrors[0].message };
  }

  const confirmationUrl = result?.confirmationUrl;
  if (!confirmationUrl) {
    return { ok: false, error: "課金URLの取得に失敗しました" };
  }

  // プランは承認から戻ったとき（/app/plan/callback）に、有効な契約を確かめてから保存する。
  // ここで先に書くと、承認しなかったときも新しいプランのまま残る（#185 見直し P2）。

  // Shopify の課金承認ページへリダイレクト
  return redirect(confirmationUrl);
}

// ── Page Component ────────────────────────────────────────────────────────────

export default function PlanPage() {
  const {
    planCode,
    planLabel: label,
    isInhouse,
    fullAccess,
    canChoosePlan,
    devStore,
    activeSubscriptions,
    litePlan,
    proPlan,
    liteFeatures,
    proFeatures,
    trialDays,
    trialDaysLeft,
    extraLocationPriceUsd,
    extraLocationUsageBillingEnabled,
    memberCardEnabled,
  } = useLoaderData<typeof loader>();

  const fetcher = useFetcher<typeof action>();
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useI18n();
  const q = location.search || "";
  const isPro = (fullAccess && !devStore) || planCode === "pro" || planCode === "unlimited";
  const isLite = planCode === "lite" || planCode === "standard";
  const actionError = fetcher.data && "error" in fetcher.data ? fetcher.data.error : null;

  return (
    <PolarisPageWrapper>
    <Page title={t("plan.title")} backAction={{ content: t("nav.home"), onAction: () => navigate("/app" + q) }}>
      <SystemPageNav memberCardEnabled={memberCardEnabled} />
      <Layout>
        {/* エラー */}
        {actionError && (
          <Layout.Section>
            <Banner tone="critical">{actionError}</Banner>
          </Layout.Section>
        )}

        {/* ── 現在のプラン ── */}
        <Layout.AnnotatedSection
          title={t("plan.current.title")}
          description={t("plan.current.description")}
        >
          <Card>
            <BlockStack gap="300">
              <InlineStack align="space-between" blockAlign="center">
                <Text variant="headingMd" as="h2">{t("plan.current.label")}</Text>
                <Badge tone={isPro ? "success" : "info"}>{label}</Badge>
              </InlineStack>

              {isInhouse && (
                <Text tone="subdued" as="p">{t("plan.current.inhouse")}</Text>
              )}

              {!isInhouse && fullAccess && !devStore && (
                <Text tone="subdued" as="p">{t("plan.current.free")}</Text>
              )}

              {devStore && (
                <Text tone="subdued" as="p">{t("plan.current.devStore")}</Text>
              )}

              {canChoosePlan && activeSubscriptions.length > 0 && (
                <BlockStack gap="100">
                  {activeSubscriptions.map((sub) => (
                    <Text key={sub.id} tone="subdued" as="p">
                      {t("plan.current.subscription", {
                        name: sub.name,
                        status: sub.status,
                        date: sub.currentPeriodEnd?.slice(0, 10) ?? "—",
                      })}
                    </Text>
                  ))}
                </BlockStack>
              )}

              {canChoosePlan && activeSubscriptions.length === 0 && (
                <Text tone="subdued" as="p">{t("plan.current.none")}</Text>
              )}
            </BlockStack>
          </Card>
        </Layout.AnnotatedSection>

        {/* ── 料金プラン（定額 Billing のみ。追加ロケ従量は未実装） ── */}
        <Layout.AnnotatedSection
          title={t("plan.pricing.title")}
          description={
            extraLocationUsageBillingEnabled
              ? t("plan.pricing.descriptionUsage", {
                  lite: litePlan.maxLocations,
                  pro: proPlan.maxLocations,
                  price: extraLocationPriceUsd,
                })
              : t("plan.pricing.descriptionFlat", { trial: trialText(t, trialDays, trialDaysLeft) })
          }
        >
          <BlockStack gap="400">
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))", gap: "16px" }}>
              <PlanCard
                planKey="lite"
                name={litePlan.name}
                priceSummary={t("plan.card.priceSummary", { amount: litePlan.amount })}
                priceDetail={t("plan.card.priceDetail", { note: litePlan.priceNote, amount: litePlan.amount })}
                summary={liteFeatures.map((f) => f.label).join("・")}
                features={liteFeatures}
                isCurrent={canChoosePlan && isLite}
                canChoosePlan={canChoosePlan}
                fetcher={fetcher}
              />
              <PlanCard
                planKey="pro"
                name={proPlan.name}
                priceSummary={t("plan.card.priceSummary", { amount: proPlan.amount })}
                priceDetail={t("plan.card.priceDetail", { note: proPlan.priceNote, amount: proPlan.amount })}
                summary={t("plan.card.proSummary")}
                features={proFeatures}
                isCurrent={canChoosePlan && isPro}
                canChoosePlan={canChoosePlan}
                fetcher={fetcher}
              />
            </div>
            <Box paddingBlockStart="200">
              {extraLocationUsageBillingEnabled ? (
                <Text as="p" tone="subdued">
                  {t("plan.extra.before")}<strong>{t("plan.extra.price", { price: extraLocationPriceUsd })}</strong>{t("plan.extra.after")}
                </Text>
              ) : (
                <Banner tone="info">
                  <Text as="p">
                    {t("plan.locationGuide", { lite: litePlan.maxLocations, pro: proPlan.maxLocations })}
                  </Text>
                </Banner>
              )}
            </Box>
          </BlockStack>
        </Layout.AnnotatedSection>

        {/* ── Lite で利用可能な機能 ── */}
        <Layout.Section>
          <BlockStack gap="300">
            <Text variant="headingMd" as="h2">{t("plan.features.lite")}</Text>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: "12px" }}>
              {liteFeatures.map((f) => (
                <FeatureCard key={f.key} title={f.label} />
              ))}
            </div>
          </BlockStack>
        </Layout.Section>

        {/* ── Pro で利用可能な機能 ── */}
        <Layout.Section>
          <BlockStack gap="300">
            <InlineStack align="center" gap="200">
              <Text variant="headingMd" as="h2">{t("plan.features.pro")}</Text>
              <Badge tone="info">{t("plan.features.proBadge")}</Badge>
            </InlineStack>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: "12px" }}>
              {proFeatures.map((f) => (
                <FeatureCard key={f.key} title={f.label} pro />
              ))}
            </div>
          </BlockStack>
        </Layout.Section>
      </Layout>
    </Page>
    </PolarisPageWrapper>
  );
}

// ── サブコンポーネント（POS Stock の PlanCard / FeatureCard 風） ─────────────────────

function PlanCard({
  planKey,
  name,
  priceSummary,
  priceDetail,
  summary,
  features,
  isCurrent,
  canChoosePlan,
  fetcher,
}: {
  planKey: "lite" | "pro";
  name: string;
  priceSummary: string;
  priceDetail: string;
  summary: string;
  features: { key: string; label: string }[];
  isCurrent: boolean;
  canChoosePlan: boolean;
  fetcher: ReturnType<typeof useFetcher<typeof action>>;
}) {
  const { t } = useI18n();
  return (
    <Card>
      <BlockStack gap="300">
        <InlineStack align="space-between" blockAlign="center">
          <Text variant="headingMd" as="h2">{name}</Text>
          {isCurrent && <Badge tone="info">{t("plan.card.current")}</Badge>}
        </InlineStack>
        <Text variant="headingLg" as="p">{priceSummary}</Text>
        <Text as="p" tone="subdued" variant="bodySm">{priceDetail}</Text>
        <Text as="p" tone="subdued" variant="bodySm">{summary}</Text>
        <Divider />
        <List type="bullet">
          {features.map((f) => (
            <List.Item key={f.key}>{f.label}</List.Item>
          ))}
        </List>
        {canChoosePlan && (
          isCurrent ? (
            <Text as="p" tone="subdued">{t("plan.card.using")}</Text>
          ) : (
            <fetcher.Form method="post">
              <input type="hidden" name="plan" value={planKey} />
              <Button variant="primary" submit loading={fetcher.state === "submitting"}>
                {planKey === "pro" ? t("plan.card.upgradePro") : t("plan.card.choose")}
              </Button>
            </fetcher.Form>
          )
        )}
      </BlockStack>
    </Card>
  );
}

function FeatureCard({
  title,
  description,
  pro,
}: {
  title: string;
  description?: string;
  pro?: boolean;
}) {
  const { t } = useI18n();
  return (
    <Card>
      <BlockStack gap="200">
        <InlineStack align="center" gap="200">
          <Text variant="headingSm" as="h3">{title}</Text>
          {pro && <Badge tone="info">{t("plan.features.proBadge")}</Badge>}
        </InlineStack>
        {description ? <Text as="p" tone="subdued" variant="bodySm">{description}</Text> : null}
      </BlockStack>
    </Card>
  );
}
