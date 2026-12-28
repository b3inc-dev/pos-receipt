/**
 * 料金プランの画面（/app/plan）を描いて、日本語の画面の文を固定する（言葉の切り替え ② の「移す前の HTML の固定」）。
 * Shopify・DB にはつながず、loader の値は試験で渡す（画面の部品だけを描く）。
 */
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createStaticHandler, createStaticRouter, StaticRouterProvider } from "react-router";
import { BILLING_PLANS, PLAN_FEATURES } from "./planFeatures.server";

mock.module("../shopify.server", { namedExports: { authenticate: {} } });
mock.module("./devStore.server", { namedExports: { isDevelopmentStore: async () => false } });
mock.module("./shopResolver.server", { namedExports: { resolveShop: async () => ({}) } });

/** 画面に出る文だけを取り出す（タグ・属性・空白の並びは見ない） */
function visibleText(html: string): string[] {
  return html
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, "\n")
    .split("\n")
    .map((s) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").trim())
    .filter(Boolean);
}

async function renderPlan(data: Record<string, unknown>): Promise<string> {
  const { default: PlanPage } = await import("../routes/app.plan");
  const routes = [{ path: "/app/plan", Component: PlanPage, loader: () => data }];
  const handler = createStaticHandler(routes);
  const context = await handler.query(new Request("https://example.test/app/plan"));
  if (context instanceof Response) throw new Error("redirect");
  const router = createStaticRouter(handler.dataRoutes, context);
  return renderToStaticMarkup(createElement(StaticRouterProvider, { router, context, hydrate: false }));
}

const LITE_CAN_CHOOSE = {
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
  trialDaysLeft: 3,
  extraLocationPriceUsd: 20,
  extraLocationUsageBillingEnabled: false,
  memberCardEnabled: false,
};

test("料金プラン（公開用・Lite・契約なし・無料期間の残り 3 日）の日本語の文", async () => {
  const text = visibleText(await renderPlan(LITE_CAN_CHOOSE));
  for (const s of [
    "料金プラン",
    "現在のプラン",
    "ご契約中のプランと次回更新日を確認できます。",
    "プラン",
    "Liteプラン",
    "有効なサブスクリプションがありません。下記からプランを選択してください。",
    "月額の定額です。無料期間は残り 3 日です（プランを変えても日数は戻りません）。Shopify の請求にまとめてお支払いいただきます。",
    "$100/月",
    "定額（目安: 3ロケーション）（$100）",
    "精算・点検レシート・返金方法変更・商品券釣銭登録・領収書発行・再発行・販売レシート印字・販売レシート・レイアウト編集",
    "このプランを利用中です。",
    "$200/月",
    "定額（目安: 10ロケーション）（$200）",
    "全機能（売上サマリー・入店数報告・予算管理 含む）",
    "Proプランにアップグレード",
    "ロケーション数の目安は Lite 3 / Pro 10 です。",
    "Lite プランで利用可能な機能",
    "Pro プランで利用可能な機能",
    "Pro",
    "売上サマリー（日次・期間）",
    "入店数報告",
    "予算管理・CSVインポート",
  ]) {
    assert.ok(text.includes(s), `「${s}」が無い\n${text.join("\n")}`);
  }
  assert.ok(!text.includes("このプランを選択する"), "今の Lite には選ぶボタンを出さない");
});

test("料金プラン（契約あり・無料期間 14 日・追加ロケーションの従量）の日本語の文", async () => {
  const text = visibleText(
    await renderPlan({
      ...LITE_CAN_CHOOSE,
      planCode: "pro",
      planLabel: "Proプラン",
      planLabelKey: "home.plan.pro",
      activeSubscriptions: [{ id: "s1", name: "Proプラン", status: "ACTIVE", currentPeriodEnd: "2027-01-10T00:00:00Z" }],
      trialDaysLeft: 14,
      extraLocationUsageBillingEnabled: true,
    }),
  );
  for (const s of [
    "Proプラン（ACTIVE）- 次回更新: 2027-01-10",
    "Lite は3ロケーションまで、Pro は10ロケーションまで。追加ロケーションは1件あたり $20/月です。",
    "プラン上限を超えるロケーションは1件あたり",
    "$20",
    "/月 の追加料金です。",
    "このプランを選択する",
  ]) {
    assert.ok(text.includes(s), `「${s}」が無い\n${text.join("\n")}`);
  }
});

test("料金プラン（自社用・開発ストア）の日本語の文", async () => {
  const inhouse = visibleText(
    await renderPlan({
      ...LITE_CAN_CHOOSE,
      planLabel: "自社用（無制限）",
      planLabelKey: "home.plan.inhouse",
      isInhouse: true,
      fullAccess: true,
      canChoosePlan: false,
      trialDaysLeft: null,
      memberCardEnabled: true,
    }),
  );
  assert.ok(inhouse.includes("自社用（無制限）"));
  assert.ok(inhouse.includes("自社用のため料金はかかりません。すべての機能を使えます。"));
  assert.ok(inhouse.includes("月額の定額です。Shopify の請求にまとめてお支払いいただきます。"));
  assert.ok(!inhouse.includes("Proプランにアップグレード"), "選べないときはボタンを出さない");

  const dev = visibleText(
    await renderPlan({
      ...LITE_CAN_CHOOSE,
      planLabel: "開発ストア（全機能・テスト課金）",
      planLabelKey: "home.plan.devStore",
      fullAccess: true,
      devStore: true,
    }),
  );
  assert.ok(dev.includes("開発ストア（全機能・テスト課金）"));
  assert.ok(dev.includes("開発ストアのため、すべての機能を無料で使えます。プランを選ぶとテスト課金になり、請求はされません。"));
  assert.ok(!dev.includes("この店は、すべての機能を無料で使えます。"));
});
