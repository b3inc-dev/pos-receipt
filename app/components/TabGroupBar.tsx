/**
 * グループ内タブナビゲーション。
 * ロードマップ: レシート / 精算 / 店舗 / レポート / システム（高度はラベルで区別）
 * 設定項目は削らず再配置のみ。
 */
import { Tabs } from "@shopify/polaris";
import { useLocation } from "react-router";
import { useGuardedNavigate } from "./admin-ui";
import { useMemo } from "react";

export interface TabItem {
  path: string;
  label: string;
}

interface TabGroupBarProps {
  tabs: TabItem[];
}

export function TabGroupBar({ tabs }: TabGroupBarProps) {
  // 未保存の変更があるときは、移る前に Shopify の確認を出す（UI ルール v1.1 7章）
  const navigate = useGuardedNavigate();
  const location = useLocation();
  const search = location.search || "";

  const selected = useMemo(() => {
    // 下の階層（/app/receipt-layouts/sales など）でもそのタブを選択中にする
    const idx = tabs.findIndex((t) => t.path === location.pathname || location.pathname.startsWith(`${t.path}/`));
    return idx >= 0 ? idx : 0;
  }, [tabs, location.pathname]);

  return (
    <div className="Admin-group-tabs" style={{marginBottom:16}} aria-label="ページ内メニュー">
    <Tabs
      tabs={tabs.map((t, i) => ({ id: `tab-${i}`, content: t.label }))}
      selected={selected}
      onSelect={(index) => navigate(tabs[index].path + search)}
    />
    </div>
  );
}

/** 1. レシート */
export const RECEIPT_TABS: TabItem[] = [
  { path: "/app/receipt-layouts", label: "レシートのデザイン" },
  { path: "/app/receipt-history", label: "領収書履歴" },
  { path: "/app/customer-receipt", label: "マイページの領収書" },
  { path: "/app/print-settings", label: "印字設定" },
];

/** 2. 精算 */
export const SETTLEMENT_TABS: TabItem[] = [
  { path: "/app/settlement-settings", label: "精算設定" },
  { path: "/app/settlement-calc-settings", label: "精算の数え方" },
  { path: "/app/settlement-history", label: "精算履歴" },
  { path: "/app/settlement-date-shifts", label: "打ち直しの日付" },
  { path: "/app/special-refund-settings", label: "特殊返金設定" },
  { path: "/app/special-refund-history", label: "調整履歴" },
  { path: "/app/voucher-settings", label: "商品券設定" },
];

/** 3. 店舗 */
export const STORE_TABS: TabItem[] = [
  { path: "/app/settings", label: "店舗一覧" },
  { path: "/app/payment-methods", label: "支払方法マスタ" },
];

/** 4. レポート */
export const REPORTS_TABS: TabItem[] = [
  { path: "/app/sales-summary", label: "売上サマリー" },
  { path: "/app/sales-summary-settings", label: "サマリー設定" },
  { path: "/app/sales-channels", label: "チャネル管理" },
];

/** 予算 */
export const BUDGET_TABS: TabItem[] = [
  { path: "/app/budget-management", label: "店舗予算" },
  { path: "/app/channel-budget-management", label: "チャネル予算" },
  { path: "/app/budget-settings", label: "予算設定" },
];

/** 5. システム（日常タブのみ。diagnostics / backfill は SystemAdvancedNav） */
export function buildSystemTabs(memberCardEnabled: boolean): TabItem[] {
  const tabs: TabItem[] = [
    { path: "/app/general-settings", label: "一般設定" },
    { path: "/app/loyalty-settings", label: "ポイント/会員施策" },
    { path: "/app/plan", label: "料金プラン" },
  ];
  if (memberCardEnabled) {
    tabs.push({ path: "/app/member-card-admin", label: "会員証" });
  }
  return tabs;
}

/** 高度ページ判定（タブ選択フォールバック用） */
export function isSystemAdvancedPath(pathname: string): boolean {
  return pathname === "/app/diagnostics" || pathname === "/app/backfill";
}

/** @deprecated 旧「設定」タブ — 移行用。新規は RECEIPT/SETTLEMENT/STORE を使う */
export const SETTINGS_TABS: TabItem[] = [
  ...STORE_TABS,
  ...SETTLEMENT_TABS.filter((t) => t.path.includes("settings")),
  ...RECEIPT_TABS.filter((t) => t.path === "/app/print-settings"),
  ...BUDGET_TABS.filter((t) => t.path.includes("settings")),
  ...REPORTS_TABS.filter((t) => t.path.includes("settings") || t.path === "/app/sales-channels"),
  { path: "/app/loyalty-settings", label: "ポイント/会員施策" },
  { path: "/app/general-settings", label: "一般設定" },
];

/** @deprecated 旧マスタ — RECEIPT + STORE へ分割 */
export const MASTER_TABS: TabItem[] = [
  { path: "/app/receipt-layouts/receipt", label: "領収書のデザイン" },
  { path: "/app/payment-methods", label: "支払方法マスタ" },
];
