/**
 * 管理画面のメニュー（左のサイドメニュー s-app-nav と上部メニュー AppNavBar で同じ並び・同じ言葉）。
 * 言葉は辞書（app/i18n の nav.*）から出す（言葉の切り替え ②。T さんの決定 2026-12-27 8:12）。
 */
export const ADMIN_NAV_ITEMS = [
  { path: "/app", labelKey: "nav.home" },
  { path: "/app/receipt-layouts", labelKey: "nav.receipts" },
  { path: "/app/settlement-settings", labelKey: "nav.settlement" },
  { path: "/app/settings", labelKey: "nav.stores" },
  { path: "/app/sales-summary", labelKey: "nav.salesSummary" },
  { path: "/app/budget-management", labelKey: "nav.budget" },
  { path: "/app/general-settings", labelKey: "nav.system" },
] as const;
