/**
 * 試験用: 「画面の文の並びの固定」で描く場面（loader の値）。
 * 辞書に移す前と後で同じ場面を描き、日本語の文が 1 文字も変わらないことを確かめる。
 * 言葉を辞書に移した後の loader が返す値（planLabelKey）も一緒に入れておく。
 */
import { BILLING_PLANS, PLAN_FEATURES } from "./planFeatures.server";

const HOME_BASE = {
  planCode: "lite",
  planLabel: "Liteプラン",
  planLabelKey: "home.plan.lite",
  isInhouse: false,
  distribution: "public",
  privacyPolicyUrl: null as string | null,
  isDevStore: false,
};

export const HOME_CASES: Record<string, Record<string, unknown>> = {
  "公開用・Lite・プライバシー URL なし": HOME_BASE,
  "公開用・Pro・プライバシー URL あり": {
    ...HOME_BASE,
    planCode: "pro",
    planLabel: "Proプラン",
    planLabelKey: "home.plan.pro",
    privacyPolicyUrl: "https://example.test/privacy",
  },
  "自社用・全機能・開発ストア": {
    ...HOME_BASE,
    planCode: "unlimited",
    planLabel: "自社用（無制限）",
    planLabelKey: "home.plan.inhouse",
    isInhouse: true,
    distribution: "inhouse",
    privacyPolicyUrl: "https://example.test/privacy",
    isDevStore: true,
  },
};

const PLAN_BASE = {
  planCode: "lite",
  planLabel: "Liteプラン",
  planLabelKey: "home.plan.lite",
  isInhouse: false,
  fullAccess: false,
  canChoosePlan: true,
  devStore: false,
  activeSubscriptions: [] as { id: string; name: string; status: string; currentPeriodEnd: string | null }[],
  litePlan: BILLING_PLANS.lite,
  proPlan: BILLING_PLANS.pro,
  liteFeatures: PLAN_FEATURES.lite,
  proFeatures: PLAN_FEATURES.pro,
  trialDays: 14,
  trialDaysLeft: 3 as number | null,
  extraLocationPriceUsd: 20,
  extraLocationUsageBillingEnabled: false,
  memberCardEnabled: false,
};

export const PLAN_CASES: Record<string, Record<string, unknown>> = {
  "公開用・Lite・契約なし・無料期間の残り 3 日": PLAN_BASE,
  "公開用・Pro・契約あり・無料期間 14 日・追加ロケーションの従量": {
    ...PLAN_BASE,
    planCode: "pro",
    planLabel: "Proプラン",
    planLabelKey: "home.plan.pro",
    activeSubscriptions: [{ id: "s1", name: "Proプラン", status: "ACTIVE", currentPeriodEnd: "2027-01-10T00:00:00Z" }],
    trialDaysLeft: 14,
    extraLocationUsageBillingEnabled: true,
  },
  "公開用・Lite・無料期間が終わった": { ...PLAN_BASE, trialDaysLeft: 0 },
  "自社用": {
    ...PLAN_BASE,
    planLabel: "自社用（無制限）",
    planLabelKey: "home.plan.inhouse",
    isInhouse: true,
    fullAccess: true,
    canChoosePlan: false,
    trialDaysLeft: null,
    memberCardEnabled: true,
  },
  "開発ストア": {
    ...PLAN_BASE,
    planLabel: "開発ストア（全機能・テスト課金）",
    planLabelKey: "home.plan.devStore",
    fullAccess: true,
    devStore: true,
  },
};
