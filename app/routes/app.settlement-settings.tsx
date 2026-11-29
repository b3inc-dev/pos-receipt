/**
 * /app/settlement-settings — 精算設定（要件 §5）
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useActionData, useLoaderData, useSubmit, useLocation } from "react-router";
import {
  Page,
  Layout,
  Card,
  Text,
  TextField,
  Checkbox,
  BlockStack,
  InlineStack,
  Select,
} from "@shopify/polaris";
import { useState } from "react";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { resolveShop } from "../utils/shopResolver.server";
import {
  getAppSetting,
  setAppSetting,
  SETTLEMENT_SETTINGS_KEY,
  DEFAULT_SETTLEMENT_SETTINGS,
  type SettlementSettings,
} from "../utils/appSettings.server";
import { PolarisPageWrapper } from "../components/PolarisPageWrapper";
import { AdminIntro, SuccessToast, useGuardedNavigate } from "../components/admin-ui";
import { StateSaveForm } from "../components/StateSaveForm";
import { isInhouseMode } from "../utils/planFeatures.server";
import { TabGroupBar, SETTLEMENT_TABS } from "../components/TabGroupBar";

const LOCATIONS_QUERY = `#graphql
  query Locations {
    locations(first: 50, includeLegacy: false) {
      nodes { id name isActive }
    }
  }
`;

const TAX_DISPLAY_OPTIONS = [
  { label: "税込のみ", value: "inclusive_only" },
  { label: "税込＋監査用", value: "inclusive_and_audit" },
];
const TAX_ROUNDING_OPTIONS = [
  { label: "四捨五入", value: "round" },
  { label: "切り捨て", value: "floor" },
  { label: "切り上げ", value: "ceil" },
];
const REFUND_AGGREGATION_MODE_OPTIONS = [
  {
    label: "注文を売ったロケーションに載せる（初めの設定）",
    value: "order_transaction",
  },
  {
    label: "返金した POS のロケーションに載せる（ほかの店で売った商品の返品は、返品を受けたロケーションに載せる）",
    value: "refund_transaction_pos_location",
  },
];
const NON_POS_REFUND_FALLBACK_OPTIONS = [
  {
    label: "注文を売ったロケーションに載せる",
    value: "order_retail_location",
  },
  {
    label: "どのロケーションの精算にも載せない",
    value: "exclude",
  },
];

export async function loader({ request }: LoaderFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);
  const saved = await getAppSetting<Partial<SettlementSettings>>(shop.id, SETTLEMENT_SETTINGS_KEY);
  const settings: SettlementSettings = { ...DEFAULT_SETTLEMENT_SETTINGS, ...saved };
  if (typeof settings.taxRatePercent !== "number" || !Number.isFinite(settings.taxRatePercent)) {
    settings.taxRatePercent = 10;
  }

  const locRes = await admin.graphql(LOCATIONS_QUERY);
  const locJson = await locRes.json() as {
    data?: { locations?: { nodes?: { id: string; name: string; isActive: boolean }[] } };
  };
  const locations = (locJson.data?.locations?.nodes ?? [])
    .filter((l) => l.isActive)
    .map((l) => ({ id: l.id, name: l.name }));

  const nonPosLoc = await prisma.location.findFirst({
    where: { shopId: shop.id, nonPosRefundAttributionEnabled: true },
    select: { shopifyLocationGid: true },
  });
  const nonPosRefundTargetLocationGid = nonPosLoc?.shopifyLocationGid ?? "";

  // 開発向けの欄（項目の並び順・前のギフトカードの数え方）は、自社用では「詳しい設定」に畳み、公開アプリでは出さない。
  // ただし公開アプリでも初めの値から変えてある店には出す（戻せなくならないように）。送る中身は同じ
  const showAdvanced =
    isInhouseMode() ||
    settings.legacyGiftCardAggregationEnabled === true ||
    (settings.settlementFieldOrderJson ?? "[]") !== "[]" ||
    (settings.paymentSectionOrderJson ?? "[]") !== "[]";

  return { settings, locations, nonPosRefundTargetLocationGid, showAdvanced };
}

export async function action({ request }: ActionFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);
  const formData = await request.formData();
  const get = (k: string) => formData.get(k);
  const str = (k: string, d: string) => String(get(k) ?? d).trim();
  const bool = (k: string, def: boolean) => get(k) === "true" || (def && get(k) !== "false");
  const num = (k: string, d: number) => {
    const v = get(k);
    if (v == null || v === "") return d;
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };

  const nonPosTargetGid = str("nonPosRefundTargetLocationGid", "");
  const nonPosTargetName = str("nonPosRefundTargetLocationName", "");
  if (nonPosTargetGid) {
    await prisma.location.updateMany({
      where: { shopId: shop.id, shopifyLocationGid: { not: nonPosTargetGid } },
      data: { nonPosRefundAttributionEnabled: false },
    });
    await prisma.location.upsert({
      where: { shopId_shopifyLocationGid: { shopId: shop.id, shopifyLocationGid: nonPosTargetGid } },
      update: { nonPosRefundAttributionEnabled: true },
      create: {
        shopId: shop.id,
        shopifyLocationGid: nonPosTargetGid,
        name: nonPosTargetName || nonPosTargetGid,
        nonPosRefundAttributionEnabled: true,
      },
    });
  } else {
    await prisma.location.updateMany({
      where: { shopId: shop.id, nonPosRefundAttributionEnabled: true },
      data: { nonPosRefundAttributionEnabled: false },
    });
  }

  const settings: SettlementSettings = {
    ...DEFAULT_SETTLEMENT_SETTINGS,
    settlementReceiptTitle: str("settlementReceiptTitle", "精算レシート"),
    inspectionReceiptTitle: str("inspectionReceiptTitle", "点検レシート"),
    defaultSettlementNote: str("defaultSettlementNote", ""),
    defaultInspectionNote: str("defaultInspectionNote", ""),
    showTotal: bool("showTotal", true),
    showNetSales: bool("showNetSales", true),
    showTax: bool("showTax", true),
    showDiscounts: bool("showDiscounts", true),
    showLoyaltyUsage: bool("showLoyaltyUsage", true),
    showOrderCount: bool("showOrderCount", true),
    showRefundCount: bool("showRefundCount", true),
    showItemCount: bool("showItemCount", true),
    showPaymentSections: bool("showPaymentSections", true),
    showVoucherChange: bool("showVoucherChange", true),
    showAsOf: bool("showAsOf", true),
    showPeriodLabel: bool("showPeriodLabel", true),
    showLocationLabel: bool("showLocationLabel", true),
    labelTotal: str("labelTotal", "合計"),
    labelNetSales: str("labelNetSales", "売上"),
    labelTax: str("labelTax", "税"),
    labelDiscounts: str("labelDiscounts", "値引"),
    labelLoyaltyUsage: str("labelLoyaltyUsage", "ポイント利用額"),
    labelOrderCount: str("labelOrderCount", "注文数"),
    labelRefundCount: str("labelRefundCount", "返品数"),
    labelItemCount: str("labelItemCount", "商品数"),
    labelVoucherChange: str("labelVoucherChange", "商品券おつり"),
    settlementFieldOrderJson: str("settlementFieldOrderJson", "[]"),
    paymentSectionOrderJson: str("paymentSectionOrderJson", "[]"),
    taxDisplayMode: (get("taxDisplayMode") as SettlementSettings["taxDisplayMode"]) || "inclusive_only",
    taxRoundingMode: (get("taxRoundingMode") as SettlementSettings["taxRoundingMode"]) || "round",
    taxRatePercent: Math.min(100, Math.max(0, num("taxRatePercent", 10))),
    allowRecalculateLatestSettlement: bool("allowRecalculateLatestSettlement", true),
    allowReprintSettlement: bool("allowReprintSettlement", true),
    allowManualTargetDate: bool("allowManualTargetDate", true),
    orderBasedCreateSettlementOrderEnabled: false,
    orderBasedAttachMetafieldsEnabled: false,
    orderBasedAttachNoteEnabled: false,
    legacyGiftCardAggregationEnabled: bool("legacyGiftCardAggregationEnabled", false),
    refundAggregationLocationMode:
      (get("refundAggregationLocationMode") as SettlementSettings["refundAggregationLocationMode"]) ||
      "order_transaction",
    nonPosRefundFallbackMode:
      (get("nonPosRefundFallbackMode") as SettlementSettings["nonPosRefundFallbackMode"]) ||
      "order_retail_location",
  };
  await setAppSetting(shop.id, SETTLEMENT_SETTINGS_KEY, settings);
  return Response.json({ ok: true });
}

export default function SettlementSettingsPage() {
  const { settings: initial, locations, nonPosRefundTargetLocationGid: initialTarget, showAdvanced } =
    useLoaderData<typeof loader>();
  const submit = useSubmit();
  const actionData = useActionData<{ ok?: boolean }>();
  const location = useLocation();
  // 「←」とタブは、未保存の変更があれば Shopify の確認を出してから移る（UI ルール v1.1 7章）
  const navigate = useGuardedNavigate();
  const q = location.search || "";
  const [form, setForm] = useState<SettlementSettings>({ ...initial });
  const [nonPosTargetGid, setNonPosTargetGid] = useState(initialTarget);

  const nonPosLocationOptions = [
    { label: "選ばない（下の決まりに従う）", value: "" },
    ...locations.map((l) => ({ label: l.name, value: l.id })),
  ];

  const handleSave = () => {
    const fd = new FormData();
    Object.entries(form).forEach(([k, v]) => {
      fd.set(k, typeof v === "boolean" ? (v ? "true" : "false") : String(v));
    });
    fd.set("nonPosRefundTargetLocationGid", nonPosTargetGid);
    const targetLoc = locations.find((l) => l.id === nonPosTargetGid);
    fd.set("nonPosRefundTargetLocationName", targetLoc?.name ?? "");
    submit(fd, { method: "post" });
  };

  const set = <K extends keyof SettlementSettings>(key: K, value: SettlementSettings[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  return (
    <PolarisPageWrapper>
      <Page
        title="精算設定"
        backAction={{ content: "ホーム", onAction: () => navigate("/app" + q) }}
      >
        <TabGroupBar tabs={SETTLEMENT_TABS} />
        {/* 保存は Shopify の保存の帯（値が保存したときと違うときだけ「破棄」「保存」）。画面の中に保存ボタンを置かない（UI ルール v1.1 7章）。
            返金を載せるロケーション（nonPosTargetGid）も同じ帯で一緒に保存する */}
        <StateSaveForm values={{ form, nonPosTargetGid }} onSave={handleSave} onDiscard={(saved) => {
            setForm(saved.form);
            setNonPosTargetGid(saved.nonPosTargetGid);
          }}
          result={actionData}
        >
          <Layout>
            {/* 保存の成功はトーストで出し、保存のたびに出す（UI ルール v1.1 7章） */}
            <SuccessToast message={actionData?.ok ? "保存しました" : null} trigger={actionData} />
            <Layout.Section>
              <AdminIntro><p>精算レシート・点検レシートの表題、出す項目と名前、税の出し方、返金をどのロケーションの精算に載せるかを決めます。</p></AdminIntro>
            </Layout.Section>

            <Layout.AnnotatedSection title="表題とメモ" description="レシートのいちばん上の表題と、初めから入れておくメモです。">
              <Card>
                <BlockStack gap="400">
                  <TextField label="精算レシートの表題" value={form.settlementReceiptTitle} onChange={(v) => set("settlementReceiptTitle", v)} autoComplete="off" />
                  <TextField label="点検レシートの表題" value={form.inspectionReceiptTitle} onChange={(v) => set("inspectionReceiptTitle", v)} autoComplete="off" />
                  <TextField label="精算のメモ（初めの値）" value={form.defaultSettlementNote} onChange={(v) => set("defaultSettlementNote", v)} autoComplete="off" />
                  <TextField label="点検のメモ（初めの値）" value={form.defaultInspectionNote} onChange={(v) => set("defaultInspectionNote", v)} autoComplete="off" />
                </BlockStack>
              </Card>
            </Layout.AnnotatedSection>

            <Layout.AnnotatedSection title="レシートに出す項目" description="チェックを外した項目は、精算・点検レシートに出しません。">
              <Card>
                <BlockStack gap="200">
                  <InlineStack gap="400" wrap>
                    <Checkbox label="合計" checked={form.showTotal} onChange={(v) => set("showTotal", v)} />
                    <Checkbox label="売上" checked={form.showNetSales} onChange={(v) => set("showNetSales", v)} />
                    <Checkbox label="税" checked={form.showTax} onChange={(v) => set("showTax", v)} />
                    <Checkbox label="値引" checked={form.showDiscounts} onChange={(v) => set("showDiscounts", v)} />
                    <Checkbox label="ポイント利用額" checked={form.showLoyaltyUsage} onChange={(v) => set("showLoyaltyUsage", v)} />
                    <Checkbox label="注文数" checked={form.showOrderCount} onChange={(v) => set("showOrderCount", v)} />
                    <Checkbox label="返品数" checked={form.showRefundCount} onChange={(v) => set("showRefundCount", v)} />
                    <Checkbox label="商品数" checked={form.showItemCount} onChange={(v) => set("showItemCount", v)} />
                    <Checkbox label="支払方法ごとの欄" checked={form.showPaymentSections} onChange={(v) => set("showPaymentSections", v)} />
                    <Checkbox label="商品券釣銭" checked={form.showVoucherChange} onChange={(v) => set("showVoucherChange", v)} />
                    <Checkbox label="基準日時" checked={form.showAsOf} onChange={(v) => set("showAsOf", v)} />
                    <Checkbox label="期間" checked={form.showPeriodLabel} onChange={(v) => set("showPeriodLabel", v)} />
                    <Checkbox label="ロケーション名" checked={form.showLocationLabel} onChange={(v) => set("showLocationLabel", v)} />
                  </InlineStack>
                </BlockStack>
              </Card>
            </Layout.AnnotatedSection>

            <Layout.AnnotatedSection title="項目の名前" description="レシートに出す項目の名前を変えられます。">
              <Card>
                <BlockStack gap="400">
                  <TextField label="合計" value={form.labelTotal} onChange={(v) => set("labelTotal", v)} autoComplete="off" />
                  <TextField label="売上" value={form.labelNetSales} onChange={(v) => set("labelNetSales", v)} autoComplete="off" />
                  <TextField label="税" value={form.labelTax} onChange={(v) => set("labelTax", v)} autoComplete="off" />
                  <TextField label="値引" value={form.labelDiscounts} onChange={(v) => set("labelDiscounts", v)} autoComplete="off" />
                  <TextField label="ポイント利用額" value={form.labelLoyaltyUsage} onChange={(v) => set("labelLoyaltyUsage", v)} autoComplete="off" />
                  <TextField label="注文数" value={form.labelOrderCount} onChange={(v) => set("labelOrderCount", v)} autoComplete="off" />
                  <TextField label="返品数" value={form.labelRefundCount} onChange={(v) => set("labelRefundCount", v)} autoComplete="off" />
                  <TextField label="商品数" value={form.labelItemCount} onChange={(v) => set("labelItemCount", v)} autoComplete="off" />
                  <TextField label="商品券釣銭" value={form.labelVoucherChange} onChange={(v) => set("labelVoucherChange", v)} autoComplete="off" />
                </BlockStack>
              </Card>
            </Layout.AnnotatedSection>

            <Layout.AnnotatedSection
              title="返金を載せるロケーション"
              description="日次精算で、返金をどのロケーションの精算に載せるかを決めます。"
            >
              <Card>
                <BlockStack gap="400">
                  <Select
                    label="返金の載せ方"
                    options={REFUND_AGGREGATION_MODE_OPTIONS}
                    value={form.refundAggregationLocationMode}
                    onChange={(v) =>
                      set("refundAggregationLocationMode", v as SettlementSettings["refundAggregationLocationMode"])
                    }
                  />
                  <Select
                    label="POS 以外の返金を載せるロケーション"
                    options={nonPosLocationOptions}
                    value={nonPosTargetGid}
                    onChange={setNonPosTargetGid}
                    helpText="管理画面からの返金など、POS のロケーションが付かない返金を載せるロケーションです。選べるのは 1 つだけです。"
                  />
                  <Select
                    label="POS 以外の返金で、上のロケーションを選んでいないとき"
                    options={NON_POS_REFUND_FALLBACK_OPTIONS}
                    value={form.nonPosRefundFallbackMode}
                    onChange={(v) =>
                      set("nonPosRefundFallbackMode", v as SettlementSettings["nonPosRefundFallbackMode"])
                    }
                  />
                </BlockStack>
              </Card>
            </Layout.AnnotatedSection>

            <Layout.AnnotatedSection title="税と精算のやり直し" description="税の出し方と、精算をやり直したり印刷し直したりできるかを決めます。">
              <Card>
                <BlockStack gap="400">
                  <Select label="税の表示" options={TAX_DISPLAY_OPTIONS} value={form.taxDisplayMode} onChange={(v) => set("taxDisplayMode", v as SettlementSettings["taxDisplayMode"])} />
                  <Select label="税の端数" options={TAX_ROUNDING_OPTIONS} value={form.taxRoundingMode} onChange={(v) => set("taxRoundingMode", v as SettlementSettings["taxRoundingMode"])} />
                  <TextField
                    label="消費税率（%）"
                    type="number"
                    value={String(form.taxRatePercent ?? 10)}
                    onChange={(v) => set("taxRatePercent", Math.min(100, Math.max(0, Number(v) || 10)))}
                    autoComplete="off"
                    helpText="精算の税と純売上の計算に使います。例: 10"
                  />
                  <Checkbox label="最新の精算を計算し直せる" checked={form.allowRecalculateLatestSettlement} onChange={(v) => set("allowRecalculateLatestSettlement", v)} />
                  <Checkbox label="精算を印刷し直せる" checked={form.allowReprintSettlement} onChange={(v) => set("allowReprintSettlement", v)} />
                  <Checkbox label="精算する日を選べる" checked={form.allowManualTargetDate} onChange={(v) => set("allowManualTargetDate", v)} />
                  <Text as="p" tone="subdued">
                    精算・点検のために Shopify に注文は作りません。印刷し直すときは、発行したときの金額を使います。
                  </Text>
                </BlockStack>
              </Card>
            </Layout.AnnotatedSection>

            {/* 開発向けの欄。自社用では「詳しい設定」に畳み、公開アプリでは（初めの値のままなら）出さない。
                画面に出さないときも値は form に残り、今までどおり送る */}
            {showAdvanced ? (
              <Layout.AnnotatedSection title="詳しい設定" description="ふつうは変えなくてかまいません。">
                <Card>
                  <BlockStack gap="400">
                    <TextField label="項目の並び順（JSON）" value={form.settlementFieldOrderJson} onChange={(v) => set("settlementFieldOrderJson", v)} autoComplete="off" />
                    <TextField label="支払方法の欄の並び順（JSON）" value={form.paymentSectionOrderJson} onChange={(v) => set("paymentSectionOrderJson", v)} autoComplete="off" />
                    {/* この名前はエラーの文（settlementUpstreamPage.server.ts・settlementCalcSettings.ts）からも呼んでいるので変えない */}
                    <Checkbox
                      label="旧ギフトカード API 集計（検証用・既定 OFF）"
                      checked={form.legacyGiftCardAggregationEnabled === true}
                      onChange={(v) => set("legacyGiftCardAggregationEnabled", v)}
                      helpText="オンにすると、その日に作られたギフトカードのうち、その日の POS の注文に載っていない分を「商品券」に足します。注文に紐づかないカードは、ギフトカードのメモに「LOC:店名」が要ります。ふだんはオフのままにします。"
                    />
                  </BlockStack>
                </Card>
              </Layout.AnnotatedSection>
            ) : null}
          </Layout>
        </StateSaveForm>
      </Page>
    </PolarisPageWrapper>
  );
}
