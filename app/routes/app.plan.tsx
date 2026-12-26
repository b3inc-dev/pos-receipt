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
  planLabel,
  getFullAccess,
  PLAN_FEATURES,
  BILLING_PLANS,
  BILLING_TRIAL_DAYS,
  EXTRA_LOCATION_PRICE_USD,
  EXTRA_LOCATION_USAGE_BILLING_ENABLED,
} from "../utils/planFeatures.server";
import { PolarisPageWrapper } from "../components/PolarisPageWrapper";
import { isDevelopmentStore } from "../utils/devStore.server";
import { billingTestCharge, planPageMode } from "../utils/planChoice";

const SUBSCRIPTION_QUERY = `#graphql
  query CurrentSubscription {
    currentAppInstallation {
      activeSubscriptions {
        id name status currentPeriodEnd trialDays
      }
    }
  }
`;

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

  const planCode = shop.planCode === "standard" ? "lite" : (shop.planCode ?? "lite");
  return {
    planCode,
    planLabel: mode.devStore
      ? "開発ストア（全機能・テスト課金）"
      : fullAccess
        ? (inhouse ? "自社用（無制限）" : "全機能利用可能")
        : planLabel(shop.planCode ?? planCode),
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
      test: billingTestCharge({ devStore: await isDevelopmentStore(admin), nodeEnv: process.env.NODE_ENV }),
      // 無料期間 14 日（T さんの決定 12/26 15:57）
      trialDays: BILLING_TRIAL_DAYS,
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
    extraLocationPriceUsd,
    extraLocationUsageBillingEnabled,
    memberCardEnabled,
  } = useLoaderData<typeof loader>();

  const fetcher = useFetcher<typeof action>();
  const location = useLocation();
  const navigate = useNavigate();
  const q = location.search || "";
  const isPro = (fullAccess && !devStore) || planCode === "pro" || planCode === "unlimited";
  const isLite = planCode === "lite" || planCode === "standard";
  const actionError = fetcher.data && "error" in fetcher.data ? fetcher.data.error : null;

  return (
    <PolarisPageWrapper>
    <Page title="料金プラン" backAction={{ content: "ホーム", onAction: () => navigate("/app" + q) }}>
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
          title="現在のプラン"
          description="ご契約中のプランと次回更新日を確認できます。"
        >
          <Card>
            <BlockStack gap="300">
              <InlineStack align="space-between" blockAlign="center">
                <Text variant="headingMd" as="h2">プラン</Text>
                <Badge tone={isPro ? "success" : "info"}>{label}</Badge>
              </InlineStack>

              {isInhouse && (
                <Text tone="subdued" as="p">自社用のため料金はかかりません。すべての機能を使えます。</Text>
              )}

              {!isInhouse && fullAccess && !devStore && (
                <Text tone="subdued" as="p">この店は、すべての機能を無料で使えます。</Text>
              )}

              {devStore && (
                <Text tone="subdued" as="p">開発ストアのため、すべての機能を無料で使えます。プランを選ぶとテスト課金になり、請求はされません。</Text>
              )}

              {canChoosePlan && activeSubscriptions.length > 0 && (
                <BlockStack gap="100">
                  {activeSubscriptions.map((sub) => (
                    <Text key={sub.id} tone="subdued" as="p">
                      {sub.name}（{sub.status}）- 次回更新: {sub.currentPeriodEnd?.slice(0, 10) ?? "—"}
                    </Text>
                  ))}
                </BlockStack>
              )}

              {canChoosePlan && activeSubscriptions.length === 0 && (
                <Text tone="subdued" as="p">有効なサブスクリプションがありません。下記からプランを選択してください。</Text>
              )}
            </BlockStack>
          </Card>
        </Layout.AnnotatedSection>

        {/* ── 料金プラン（定額 Billing のみ。追加ロケ従量は未実装） ── */}
        <Layout.AnnotatedSection
          title="料金プラン"
          description={
            extraLocationUsageBillingEnabled
              ? `Lite は${litePlan.maxLocations}ロケーションまで、Pro は${proPlan.maxLocations}ロケーションまで。追加ロケーションは1件あたり $${extraLocationPriceUsd}/月です。`
              : `月額の定額です。はじめの ${trialDays} 日間は無料です。Shopify の請求にまとめてお支払いいただきます。`
          }
        >
          <BlockStack gap="400">
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))", gap: "16px" }}>
              <PlanCard
                planKey="lite"
                name={litePlan.name}
                priceSummary={`$${litePlan.amount}/月`}
                priceDetail={`${litePlan.priceNote}（$${litePlan.amount}）`}
                summary={liteFeatures.map((f) => f.label).join("・")}
                features={liteFeatures}
                isCurrent={canChoosePlan && isLite}
                canChoosePlan={canChoosePlan}
                fetcher={fetcher}
              />
              <PlanCard
                planKey="pro"
                name={proPlan.name}
                priceSummary={`$${proPlan.amount}/月`}
                priceDetail={`${proPlan.priceNote}（$${proPlan.amount}）`}
                summary="全機能（売上サマリー・入店数報告・予算管理 含む）"
                features={proFeatures}
                isCurrent={canChoosePlan && isPro}
                canChoosePlan={canChoosePlan}
                fetcher={fetcher}
              />
            </div>
            <Box paddingBlockStart="200">
              {extraLocationUsageBillingEnabled ? (
                <Text as="p" tone="subdued">
                  プラン上限を超えるロケーションは1件あたり <strong>${extraLocationPriceUsd}</strong>/月 の追加料金です。
                </Text>
              ) : (
                <Banner tone="info">
                  <Text as="p">
                    ロケーション数の目安は Lite {litePlan.maxLocations} / Pro {proPlan.maxLocations} です。
                  </Text>
                </Banner>
              )}
            </Box>
          </BlockStack>
        </Layout.AnnotatedSection>

        {/* ── Lite で利用可能な機能 ── */}
        <Layout.Section>
          <BlockStack gap="300">
            <Text variant="headingMd" as="h2">Lite プランで利用可能な機能</Text>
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
              <Text variant="headingMd" as="h2">Pro プランで利用可能な機能</Text>
              <Badge tone="info">Pro</Badge>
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
  return (
    <Card>
      <BlockStack gap="300">
        <InlineStack align="space-between" blockAlign="center">
          <Text variant="headingMd" as="h2">{name}</Text>
          {isCurrent && <Badge tone="info">現在のプラン</Badge>}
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
            <Text as="p" tone="subdued">このプランを利用中です。</Text>
          ) : (
            <fetcher.Form method="post">
              <input type="hidden" name="plan" value={planKey} />
              <Button variant="primary" submit loading={fetcher.state === "submitting"}>
                {planKey === "pro" ? "Proプランにアップグレード" : "このプランを選択する"}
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
  return (
    <Card>
      <BlockStack gap="200">
        <InlineStack align="center" gap="200">
          <Text variant="headingSm" as="h3">{title}</Text>
          {pro && <Badge tone="info">Pro</Badge>}
        </InlineStack>
        {description ? <Text as="p" tone="subdued" variant="bodySm">{description}</Text> : null}
      </BlockStack>
    </Card>
  );
}
