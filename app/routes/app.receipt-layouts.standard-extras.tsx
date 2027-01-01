/**
 * /app/receipt-layouts/standard-extras — Shopify の標準のレシートに足す文（発送予定日・スタッフ一覧）
 *
 * 新しいレシートのエディタのカスタム Liquid では営業日の計算ができないため、POS Receipt が会計のときに注文へ
 * 「出す文そのもの」を書き、カスタム Liquid はそれを出すだけにする（docs/STANDARD_RECEIPT_EXTRAS.md）。
 * 保存先: AppSetting（standard_receipt_extras_v1）。既定オフ。保存は Shopify の保存の帯。
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useLocation, useNavigate, useNavigation } from "react-router";
import { BlockStack, Button, Card, Checkbox, InlineStack, Layout, Page, Text, TextField } from "@shopify/polaris";
import { useCallback, useEffect, useRef, useState } from "react";
import { authenticate } from "../shopify.server";
import { resolveShop } from "../utils/shopResolver.server";
import { getAppSetting, setAppSetting } from "../utils/appSettings.server";
import { PolarisPageWrapper } from "../components/PolarisPageWrapper";
import { AdminIntro, SaveBar, StatusBanner, SuccessToast, markFormDirty } from "../components/admin-ui";
import {
  footerLiquidSnippet,
  JP_HOLIDAYS_2026_2027,
  normalizeStandardReceiptExtras,
  shipEstimateText,
  STANDARD_RECEIPT_EXTRAS_SETTING_KEY,
  staffListText,
  type StandardReceiptExtrasSettings,
} from "../services/standardReceiptExtras";

export async function loader({ request }: LoaderFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);
  const raw = await getAppSetting<unknown>(shop.id, STANDARD_RECEIPT_EXTRAS_SETTING_KEY);
  return { values: normalizeStandardReceiptExtras(raw) };
}

type ActionData = { ok: true; values: StandardReceiptExtrasSettings; savedAt: number } | { ok: false; errors: string[] };

export async function action({ request }: ActionFunctionArgs): Promise<ActionData> {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);
  const form = await request.formData();
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(String(form.get("values") ?? "")) as Record<string, unknown>;
  } catch {
    return { ok: false, errors: ["設定を読み取れませんでした。画面を開き直してください。"] };
  }
  const errors: string[] = [];
  const tpl = String(raw.shipTemplate ?? "");
  if (raw.showShipEstimate === true && (!tpl.includes("{from}") || !tpl.includes("{to}"))) {
    errors.push("発送予定日の文言に {from} と {to} を入れてください。");
  }
  const start = Number(raw.startDays);
  const end = Number(raw.endDays);
  if (Number.isFinite(start) && Number.isFinite(end) && end < start) {
    errors.push("「何営業日あとまで」は「何営業日あとから」と同じか、それより大きくしてください。");
  }
  if (errors.length) return { ok: false, errors };
  const values = normalizeStandardReceiptExtras(raw);
  await setAppSetting(shop.id, STANDARD_RECEIPT_EXTRAS_SETTING_KEY, values);
  return { ok: true, values, savedAt: Date.now() };
}

/** 1 行に 1 つの入力。打っている途中の空の行を消さないよう、文字のまま持つ */
function ListField({ label, helpText, value, onChange, rows = 3 }: {
  label: string;
  helpText?: string;
  value: string[];
  onChange: (v: string[]) => void;
  rows?: number;
}) {
  const [text, setText] = useState(value.join("\n"));
  const last = useRef(value);
  useEffect(() => {
    if (value !== last.current) {
      last.current = value;
      setText(value.join("\n"));
    }
  }, [value]);
  return (
    <TextField
      label={label}
      helpText={helpText}
      value={text}
      multiline={rows}
      autoComplete="off"
      onChange={(t) => {
        setText(t);
        const next = t.split(/\r?\n/);
        last.current = next;
        onChange(next);
      }}
    />
  );
}

/** 見本の注文（今日の配送の注文・明細にスタッフ 2 人） */
function sampleFacts() {
  const now = new Date();
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return {
    createdYmd: ymd,
    hasShipping: true,
    hasRefund: false,
    lineProperties: [[{ key: "スタッフ", value: "山田" }], [{ key: "担当スタッフ", value: "佐藤" }], [{ key: "スタッフ", value: "山田" }]],
    posStaffName: "鈴木",
  };
}

export default function StandardReceiptExtrasPage() {
  const { values: loaded } = useLoaderData<typeof loader>();
  const actionData = useActionData<ActionData>();
  const navigation = useNavigation();
  const navigate = useNavigate();
  const q = useLocation().search;

  const [baseline, setBaseline] = useState<StandardReceiptExtrasSettings>(loaded);
  const [values, setValues] = useState<StandardReceiptExtrasSettings>(loaded);
  const hidden = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (actionData?.ok) {
      setBaseline(actionData.values);
      setValues(actionData.values);
    }
  }, [actionData]);
  const [errorsDismissed, setErrorsDismissed] = useState(false);
  useEffect(() => setErrorsDismissed(false), [actionData]);
  const [copied, setCopied] = useState(false);

  const set = useCallback((patch: Partial<StandardReceiptExtrasSettings>) => {
    setValues((v) => ({ ...v, ...patch }));
    window.setTimeout(() => markFormDirty(hidden.current), 0);
  }, []);
  const onDiscard = useCallback(() => {
    setErrorsDismissed(true);
    setValues(baseline);
  }, [baseline]);

  const saving = navigation.state === "submitting";
  const errors = actionData && !actionData.ok && !errorsDismissed ? actionData.errors : null;
  const preview = normalizeStandardReceiptExtras({ ...values, enabled: true });
  const facts = sampleFacts();
  const previewShip = shipEstimateText(preview, facts);
  const previewStaff = staffListText(preview, facts);
  const snippet = footerLiquidSnippet();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <PolarisPageWrapper>
      <Page
        title="標準のレシートに足す文"
        backAction={{ content: "レシートのデザイン", onAction: () => navigate("/app/receipt-layouts" + q) }}
      >
        <Form method="post">
          <input ref={hidden} type="hidden" name="values" value={JSON.stringify(values)} readOnly />
          <SuccessToast message={actionData?.ok ? "保存しました" : null} trigger={actionData} />
          <SaveBar failed={Boolean(errors) && !saving} tone={errors ? "critical" : "success"} onDiscard={onDiscard} />
          <Layout>
            <Layout.Section>
              <AdminIntro>
                Shopify の標準の販売レシート（新しいレシートのエディタ）の下に、発送予定日とスタッフの名前を出します。会計が終わると、POS Receipt が注文にその文を書きます。レシートのエディタのフッターに、下の「貼る文」を入れてください。
              </AdminIntro>
            </Layout.Section>
            {errors ? (
              <Layout.Section>
                <StatusBanner tone="critical" heading="保存できませんでした">
                  <ul style={{ margin: 0, paddingLeft: 20 }}>
                    {errors.map((e) => (
                      <li key={e}>{e}</li>
                    ))}
                  </ul>
                </StatusBanner>
              </Layout.Section>
            ) : null}

            <Layout.Section>
              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">使う</Text>
                  <Checkbox
                    label="会計のときに、注文へ発送予定日とスタッフの名前を書く"
                    helpText="オフの間は何も書きません。POS の販売の注文だけが対象です。"
                    checked={values.enabled}
                    onChange={(v) => set({ enabled: v })}
                  />
                </BlockStack>
              </Card>
            </Layout.Section>

            <Layout.Section>
              <Card>
                <BlockStack gap="400">
                  <Text as="h2" variant="headingMd">発送予定日</Text>
                  <Checkbox
                    label="発送予定日を出す"
                    helpText="配送先がある注文だけに出します。返金がある注文には出しません。"
                    checked={values.showShipEstimate}
                    onChange={(v) => set({ showShipEstimate: v })}
                  />
                  <InlineStack gap="400" wrap>
                    <TextField
                      label="何営業日あとから"
                      type="number"
                      min={1}
                      max={30}
                      value={String(values.startDays)}
                      autoComplete="off"
                      suffix="営業日"
                      onChange={(v) => set({ startDays: Math.max(1, Math.min(30, Math.round(Number(v) || 1))) })}
                    />
                    <TextField
                      label="何営業日あとまで"
                      type="number"
                      min={1}
                      max={30}
                      value={String(values.endDays)}
                      autoComplete="off"
                      suffix="営業日"
                      onChange={(v) => set({ endDays: Math.max(1, Math.min(30, Math.round(Number(v) || 1))) })}
                    />
                  </InlineStack>
                  <Text as="p" tone="subdued">注文の次の日から数え、土日と下の休みの日は数えません。</Text>
                  <TextField
                    label="文言"
                    helpText="{from} と {to} に「2027年01月08日」の形の日付が入ります。"
                    value={values.shipTemplate}
                    autoComplete="off"
                    onChange={(v) => set({ shipTemplate: v })}
                  />
                  <ListField
                    label="休みの日（土日のほか・1 行に 1 つ）"
                    helpText="2027-01-11 の形で書きます。祝日のほか、年末年始などのお店の休みも入れます。"
                    value={values.holidays}
                    rows={6}
                    onChange={(v) => set({ holidays: v })}
                  />
                  <InlineStack>
                    <Button onClick={() => set({ holidays: [...new Set([...values.holidays.map((h) => h.trim()).filter(Boolean), ...JP_HOLIDAYS_2026_2027])].sort() })}>
                      2026・2027 年の祝日を入れる
                    </Button>
                  </InlineStack>
                </BlockStack>
              </Card>
            </Layout.Section>

            <Layout.Section>
              <Card>
                <BlockStack gap="400">
                  <Text as="h2" variant="headingMd">スタッフの名前</Text>
                  <Checkbox label="スタッフの名前を出す" checked={values.showStaffList} onChange={(v) => set({ showStaffList: v })} />
                  <TextField
                    label="名前の前の文字"
                    value={values.staffPrefix}
                    autoComplete="off"
                    onChange={(v) => set({ staffPrefix: v })}
                  />
                  <TextField
                    label="2 人以上のときのつなぎ"
                    value={values.staffSeparator}
                    autoComplete="off"
                    onChange={(v) => set({ staffSeparator: v })}
                  />
                  <ListField
                    label="スタッフの名前を探す明細のプロパティ名（1 行に 1 つ）"
                    helpText="明細のプロパティから名前を集め、同じ名前は 1 回にしてつなぎます。大文字と小文字は区別しません。"
                    value={values.staffPropertyKeys}
                    onChange={(v) => set({ staffPropertyKeys: v })}
                  />
                  <Checkbox
                    label="明細に名前が無いときは、POS のスタッフを出す"
                    helpText="名前は「スタッフ名」の画面に登録した名前です。登録が無いスタッフは出しません。"
                    checked={values.fallbackToPosStaff}
                    onChange={(v) => set({ fallbackToPosStaff: v })}
                  />
                </BlockStack>
              </Card>
            </Layout.Section>

            <Layout.Section>
              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">見本</Text>
                  <Text as="p" tone="subdued">今日の配送の注文で、明細に「山田」「佐藤」「山田」と入っているときの出方です。</Text>
                  <div style={{ fontFamily: "monospace", border: "1px solid var(--p-color-border)", borderRadius: 8, padding: 12, textAlign: "center" }}>
                    {previewShip ? <p style={{ margin: 0 }}>{previewShip}</p> : null}
                    {previewStaff ? <p style={{ margin: 0 }}>{previewStaff}</p> : null}
                    {!previewShip && !previewStaff ? <p style={{ margin: 0 }}>何も出しません</p> : null}
                  </div>
                </BlockStack>
              </Card>
            </Layout.Section>

            <Layout.Section>
              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">レシートのエディタに貼る文</Text>
                  <Text as="p" tone="subdued">
                    Shopify の管理画面の「販売チャネル → Point of Sale → 設定 → 印刷用レシート」で販売レシートを開き、フッターに「カスタム Liquid」を足して、下の文をそのまま貼ります。
                  </Text>
                  <TextField label="貼る文" labelHidden value={snippet} multiline={3} readOnly autoComplete="off" />
                  <InlineStack>
                    <Button onClick={() => void copy()}>{copied ? "コピーしました" : "貼る文をコピー"}</Button>
                  </InlineStack>
                  <Text as="p" tone="subdued">
                    レシートのエディタのプレビューには注文の値が出ません。店のプリンターで刷って確かめてください。通信が切れているときの会計では、この文は出ません。
                  </Text>
                </BlockStack>
              </Card>
            </Layout.Section>
          </Layout>
        </Form>
      </Page>
    </PolarisPageWrapper>
  );
}

