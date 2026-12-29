import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Outlet, useLoaderData, useNavigation, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import "@shopify/polaris/build/esm/styles.css";
import "../styles/admin-chrome.css";
import { authenticate } from "../shopify.server";
import { LoadingIndicator } from "../components/admin-ui";
import { AppNavBar } from "../components/AppNavBar";
import { isInhouseMode } from "../utils/planFeatures.server";
import { localeFromUrlParam } from "../utils/i18n";
import { I18nProvider, useI18n } from "../components/I18nProvider";
import { ADMIN_NAV_ITEMS } from "../utils/adminNav";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  return {
    shop: new URL(request.url).searchParams.get("shop") ?? "",
    apiKey: process.env.SHOPIFY_API_KEY ?? "",
    memberCardEnabled: isInhouseMode(),
    // スタッフの言語は埋め込みの URL の locale だけで決める（無ければ null → 前の画面の言語のまま、最初は ja）。
    // 辞書に移した言葉だけが切りかわる（T さんの決定 12/27）。cookie・App Bridge の値は見ない（#193 見直し）
    urlLocale: localeFromUrlParam(request.url),
  };
};

export const headers: HeadersFunction = (args) => boundary.headers(args);

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

/**
 * レイアウトは POS Stock / location-stock-indicator と同一構成にする。
 * - AppProvider のみ（PolarisAppProvider は各ページ内でラップ）
 * - s-app-nav は AppProvider の直下
 * - 上部メニュー（AppNavBar）は s-app-nav の直下
 * - meta[shopify-api-key] は使わない（他アプリ同様。AppProvider が data-api-key で script に渡す）
 */
/** 左のサイドメニュー（言葉は辞書の nav.*。I18nProvider の中で描く） */
function AppSideNav() {
  const { t } = useI18n();
  return (
    // @ts-expect-error s-app-nav / s-link は polaris.js の Web コンポーネント
    <s-app-nav>
      {ADMIN_NAV_ITEMS.map((item) => (
        // @ts-expect-error s-link は polaris.js の Web コンポーネント
        <s-link key={item.path} href={item.path} {...(item.path === "/app" ? { rel: "home" } : {})}>
          {t(item.labelKey)}
        </s-link>
      ))}
    </s-app-nav>
  );
}

export default function AppLayout() {
  const { apiKey, memberCardEnabled, urlLocale } = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const isLoading = navigation.state === "loading";

  return (
    <AppProvider embedded apiKey={apiKey}>
      <I18nProvider urlLocale={urlLocale}>
      <LoadingIndicator loading={isLoading} />
      {/* 左サイドバー用（管理画面でアプリ選択時に下部などに出すメニュー）※他アプリ同様 href はパスのみ */}
      <AppSideNav />
      {/* 上部メニュー（s-app-nav が表示されない環境用・常に表示） */}
      <AppNavBar />
      <Outlet />
      </I18nProvider>
    </AppProvider>
  );
}
