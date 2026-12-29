/**
 * 管理画面用の常時表示ナビゲーション（6グループ）。
 * レシート / 精算 / 店舗 / 売上サマリー / 予算 / システム
 * 見た目は共通の部品（admin-ui.tsx の AppNavBarView）。選択中は灰色の角丸、スマホは1行の横スライド（UI ルール v1.1 3章）。
 * グループの中の画面でも親を選択中にする（match）。共通の CSS（AdminStyle）は、レイアウトで1回だけ描かれるこのメニューと一緒に描く（13章）。
 */
import { useLocation } from "react-router";
import { AdminStyle, AppNavBarView } from "./admin-ui";
import { useI18n } from "./I18nProvider";
import { ADMIN_NAV_ITEMS } from "../utils/adminNav";

/** グループに属するパス（アクティブ判定用） */
const GROUP_PATHS: Record<string, string[]> = {
  "/app/receipt-layouts": [
    "/app/sales-receipt-layout",
    "/app/receipt-layouts",
    "/app/sales-receipt-settings",
    "/app/receipt-template",
    "/app/receipt-print-layout",
    "/app/receipt-history",
    "/app/customer-receipt",
    "/app/print-settings",
  ],
  "/app/settlement-settings": [
    "/app/settlement-settings",
    "/app/settlement-calc-settings",
    "/app/settlement-print-layout",
    "/app/settlement-history",
    "/app/settlement-date-shifts",
    "/app/special-refund-settings",
    "/app/special-refund-history",
    "/app/voucher-settings",
  ],
  "/app/settings": [
    "/app/settings",
    "/app/location-profiles", // 前の「設定軸・一括反映」（店舗の一覧へ移す）
    "/app/payment-methods",
  ],
  "/app/sales-summary": [
    "/app/reports",
    "/app/sales-summary",
    "/app/sales-summary-settings",
    "/app/sales-channels",
  ],
  "/app/budget-management": [
    "/app/budget-management",
    "/app/budget-settings",
    "/app/budget-sync",
    "/app/channel-budget-management",
  ],
  "/app/general-settings": [
    "/app/plan",
    "/app/general-settings",
    "/app/loyalty-settings",
    "/app/diagnostics",
    "/app/backfill",
    "/app/member-card-admin",
  ],
};

export function AppNavBar() {
  const location = useLocation();
  const search = location.search || "";
  const { t } = useI18n();

  const items = ADMIN_NAV_ITEMS.map((item) => ({ path: item.path, label: t(item.labelKey), match: GROUP_PATHS[item.path] }));

  return (
    <>
      <AdminStyle />
      <AppNavBarView items={items} pathname={location.pathname} search={search} />
    </>
  );
}
