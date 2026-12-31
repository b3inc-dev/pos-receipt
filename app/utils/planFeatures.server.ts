/**
 * プラン別機能フラグ
 * 要件書 §3: プラン構成
 *
 * 以下は常に全機能を解放する（POS Stock と同様）:
 * - APP_DISTRIBUTION=inhouse（自社用）
 * - CUSTOM_APP_STORE_IDS に含まれるショップドメイン（カスタム／開発用）
 * - Shopify の開発ストア（shop.plan.partnerDevelopment）
 */

import { createTranslator } from "./i18n";
import { homePlanLabelKey } from "./homePlanLabel";

export type PlanCode = "lite" | "pro" | "unlimited" | "standard"; // standard は後方互換のため残す（Lite 相当）

// ── フィーチャーキー定義 ────────────────────────────────────────────────────

export type FeatureKey =
  | "settlement"          // 精算（全プラン）
  | "special_refund"      // 返金方法変更・商品券釣銭登録（全プラン）
  | "receipt"             // 領収書（全プラン）
  | "sales_receipt"       // 販売レシート印字（Lite+）
  | "sales_receipt_layout" // 販売レシート・レイアウト編集（Lite+）
  | "sales_summary"       // 売上サマリー（Pro+）
  | "footfall_reporting"  // 入店数報告（Pro+）
  | "budget_management";  // 予算管理（Pro+）

const PRO_FEATURES: FeatureKey[] = [
  "sales_summary",
  "footfall_reporting",
  "budget_management",
];

const SHOP_PLAN_QUERY = `#graphql
  query ShopPlan { shop { plan { partnerDevelopment } } }
`;

/** カスタムアプリとして扱うショップドメイン一覧（カンマ区切り）。ここに含まれるストアは常に全機能解放。 */
export function getCustomAppStoreIds(): string[] {
  const raw = process.env.CUSTOM_APP_STORE_IDS ?? "";
  return raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/** 自社用判定（APP_DISTRIBUTION=inhouse のとき true）。getFullAccess の一部としても使用。大文字小文字は無視。 */
export function isInhouseMode(): boolean {
  const v = (process.env.APP_DISTRIBUTION ?? "").trim().toLowerCase();
  return v === "inhouse";
}

/**
 * 全機能解放かどうか（自社用・CUSTOM_APP_STORE_IDS・開発ストアのいずれかで true）。
 * 管理画面・API の loader で使い、isInhouse の代わりに返す。
 */
export async function getFullAccess(
  admin: { graphql: (query: string) => Promise<Response> },
  session: { shop: string }
): Promise<boolean> {
  if (isInhouseMode()) return true;
  const customIds = getCustomAppStoreIds();
  const shopNorm = session.shop.trim().toLowerCase();
  if (shopNorm && customIds.some((id) => id === shopNorm)) return true;
  try {
    const res = await admin.graphql(SHOP_PLAN_QUERY);
    const json = (await res.json()) as { data?: { shop?: { plan?: { partnerDevelopment?: boolean } } } };
    if (json?.data?.shop?.plan?.partnerDevelopment === true) return true;
  } catch {
    // ignore
  }
  return false;
}

// ── プラン表示名 ────────────────────────────────────────────────────────────

export function planLabel(planCode: string | null): string {
  // プランの名前は辞書に 1 か所だけ置く（ホームの homePlanLabelKey と同じ決め方。#195 見直し P3）
  return createTranslator("ja")(homePlanLabelKey({ fullAccess: false, inhouse: isInhouseMode(), planCode }));
}

// ── フィーチャーアクセスチェック ─────────────────────────────────────────────

export interface PlanAccessResult {
  allowed: boolean;
  message: string;
}

export function checkPlanAccess(
  planCode: string | null,
  feature: FeatureKey,
  fullAccess?: boolean
): PlanAccessResult {
  if (fullAccess === true || planCode === "unlimited") {
    return { allowed: true, message: "" };
  }
  if (isInhouseMode()) {
    return { allowed: true, message: "" };
  }

  const isProRequired = PRO_FEATURES.includes(feature);
  const isPro = planCode === "pro" || planCode === "unlimited";
  if (isProRequired && !isPro) {
    return {
      allowed: false,
      message: "この機能はプロプランでのみ利用できます。管理画面からアップグレードしてください。",
    };
  }

  return { allowed: true, message: "" };
}

// ── プラン別フィーチャー一覧 ─────────────────────────────────────────────────

export const PLAN_FEATURES: Record<"lite" | "pro", { key: FeatureKey; label: string }[]> = {
  lite: [
    { key: "settlement",     label: "精算・点検レシート" },
    { key: "special_refund", label: "返金方法変更・商品券釣銭登録" },
    { key: "receipt",        label: "領収書発行・再発行" },
    { key: "sales_receipt",  label: "販売レシート印字" },
    { key: "sales_receipt_layout", label: "販売レシート・レイアウト編集" },
  ],
  pro: [
    { key: "settlement",        label: "精算・点検レシート" },
    { key: "special_refund",    label: "返金方法変更・商品券釣銭登録" },
    { key: "receipt",           label: "領収書発行・再発行" },
    { key: "sales_receipt",     label: "販売レシート印字" },
    { key: "sales_receipt_layout", label: "販売レシート・レイアウト編集" },
    { key: "sales_summary",     label: "売上サマリー（日次・期間）" },
    { key: "footfall_reporting", label: "入店数報告" },
    { key: "budget_management", label: "予算管理・CSVインポート" },
  ],
};

/** 後方互換: standard を lite として参照 */
export const PLAN_FEATURES_LEGACY = { standard: PLAN_FEATURES.lite } as const;

// ── Shopify Billing プラン（POS Receipt: Lite $100、Pro $200） ───
// maxLocations はプラン説明上の目安。アプリ側のハード上限ゲートは未実装。
// 追加ロケーション従量（$20）の appUsageRecord / capped amount も未配線（D11）。

export const BILLING_PLANS = {
  lite: {
    name: "Liteプラン",
    amount: 100,
    currencyCode: "USD",
    planCode: "lite" as PlanCode,
    maxLocations: 3,
    priceNote: "定額（目安: 3ロケーション）",
  },
  pro: {
    name: "Proプラン",
    amount: 200,
    currencyCode: "USD",
    planCode: "pro" as PlanCode,
    maxLocations: 10,
    priceNote: "定額（目安: 10ロケーション）",
  },
} as const;

/** 無料期間（日）。T さんの決定 2026-12-26 15:57。Shopify の appSubscriptionCreate の trialDays に渡す。 */
export const BILLING_TRIAL_DAYS = 14;

/**
 * 将来の追加ロケーション従量課金の予定単価（USD/月）。
 * 現状 Billing lineItems は定額のみ。UI で課金済みのように表示してはならない。
 */
export const EXTRA_LOCATION_PRICE_USD = 20;

/** 追加ロケーション従量課金が実装済みか（false のあいだは定額のみ請求） */
export const EXTRA_LOCATION_USAGE_BILLING_ENABLED = false;
