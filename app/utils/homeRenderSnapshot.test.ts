/**
 * ホーム（/app）を描いて、日本語の画面の文を固定する（言葉の切り替え ② の「移す前の HTML の固定」）。
 * 言葉を辞書に移しても、日本語のスタッフに見える文が 1 文字も変わらないことを確かめる。
 * Shopify・DB にはつながず、loader の値は試験で渡す（画面の部品だけを描く）。
 */
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createStaticHandler, createStaticRouter, StaticRouterProvider } from "react-router";

mock.module("../shopify.server", { namedExports: { authenticate: {} } });
mock.module("./devStore.server", { namedExports: { isDevelopmentStore: async () => false } });
mock.module("./shopResolver.server", { namedExports: { resolveShop: async () => ({}) } });
mock.module("./planFeatures.server", {
  namedExports: { planLabel: () => "", getFullAccess: async () => false, isInhouseMode: () => false },
});
mock.module("./appSettings.server", {
  namedExports: { getAppSetting: async () => null, GENERAL_SETTINGS_KEY: "general" },
});

/** 画面に出る文だけを取り出す（タグ・属性・空白の並びは見ない） */
function visibleText(html: string): string[] {
  return html
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, "\n")
    .split("\n")
    .map((s) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").trim())
    .filter(Boolean);
}

async function renderHome(data: Record<string, unknown>): Promise<string> {
  const { default: AppIndex } = await import("../routes/app._index");
  const routes = [{ path: "/app", Component: AppIndex, loader: () => data }];
  const handler = createStaticHandler(routes);
  const context = await handler.query(new Request("https://example.test/app"));
  if (context instanceof Response) throw new Error("redirect");
  const router = createStaticRouter(handler.dataRoutes, context);
  return renderToStaticMarkup(createElement(StaticRouterProvider, { router, context, hydrate: false }));
}

const LITE_PUBLIC = {
  planCode: "lite",
  planLabel: "Liteプラン",
  planLabelKey: "home.plan.lite",
  isInhouse: false,
  distribution: "public",
  privacyPolicyUrl: null,
  isDevStore: false,
};

test("ホーム（公開用・Lite・プライバシー URL なし）の日本語の文", async () => {
  const text = visibleText(await renderHome(LITE_PUBLIC));
  assert.deepEqual(text, [
    "ホーム。このページの準備が整いました", // Polaris の読み上げ用（画面には出ない）
    "ホーム",
    "現在のプラン",
    "Liteプラン",
    "情報", // Polaris のバッジの読み上げ用（画面には出ない）
    "公開用",
    "精算・特殊返金・領収書などは POS アプリのタイルから利用できます。",
    "プロプランにアップグレードすると売上サマリー・予算管理・入店数報告が利用できます。",
    "プロプランにアップグレード",
    "精算・点検",
    "日付、ロケーション、金額を履歴で比較します。",
    "精算履歴を開く",
    "調整履歴",
    "レシート",
    "販売・ギフト・領収書・精算／点検の基本設定とデザインを編集します。",
    "レシートのデザインを開く",
    "プリンター・印字設定",
    "領収書履歴",
    "売上サマリー",
    "日次・月次の売上実績を確認します。",
    "売上サマリーを開く",
    "サマリー設定",
    "チャネル管理",
    "予算",
    "店舗・販売チャネルの予算を登録・編集します。",
    "店舗予算",
    "チャネル予算",
    "予算設定",
    "店舗一覧",
    "店舗ごとの機能・表示名・並び順を設定します。",
    "設定を開く",
    "プロプランへ",
    "プライバシー",
    "プライバシーポリシー URL が未設定です。一般設定で設定してください。",
    "一般設定を開く",
  ]);
});

test("ホーム（自社用・全機能・開発ストア・プライバシー URL あり）の日本語の文", async () => {
  const text = visibleText(
    await renderHome({
      ...LITE_PUBLIC,
      planCode: "unlimited",
      planLabel: "自社用（無制限）",
      planLabelKey: "home.plan.inhouse",
      isInhouse: true,
      distribution: "inhouse",
      privacyPolicyUrl: "https://example.test/privacy",
      isDevStore: true,
    }),
  );
  assert.ok(text.includes("自社用（無制限）"));
  assert.ok(text.includes("自社用"));
  assert.ok(text.includes("全機能が利用可能です。"));
  assert.ok(text.includes("システム診断"));
  assert.ok(text.includes("接続中のショップ情報、直近のアクティビティ、必須環境変数の設定状態を確認します。"));
  assert.ok(text.includes("診断ページを開く"));
  assert.ok(text.includes("プライバシーポリシーを確認できます。"));
  assert.ok(text.includes("プライバシーポリシーを開く"));
  assert.ok(!text.includes("プロプランへ"), "自社用ではプランのボタンを出さない");
  assert.ok(!text.includes("プロプランにアップグレード"));
});
