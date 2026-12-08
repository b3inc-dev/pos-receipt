/**
 * /app/customer-receipt — マイページの領収書（T さん 2026-12-06）
 *
 * お客様がマイページの購入履歴から、自分の注文の領収書を出せるようにする設定。
 * - 入口: 従来のマイページはテーマの注文ページのリンク、新しいマイページは注文の「…」メニュー（拡張）
 * - 発行の記録は「領収書履歴」に「マイページ（お客様）」で残る。発行済みは店と共通で、2 回目からは「再発行」が入る
 * 詳しくは docs/CUSTOMER_ACCOUNT_RECEIPT.md
 */
import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigate, useNavigation, useLocation } from "react-router";
import { Page } from "@shopify/polaris";
import { authenticate } from "../shopify.server";
import { resolveShop } from "../utils/shopResolver.server";
import { setAppSetting } from "../utils/appSettings.server";
import { isInhouseMode } from "../utils/planFeatures.server";
import { PolarisPageWrapper } from "../components/PolarisPageWrapper";
import { StoreBody } from "../components/StoreBody";
import { TabGroupBar, RECEIPT_TABS } from "../components/TabGroupBar";
import { AdminBlock, AdminIntro, SaveBar, SecondaryLink, StateBadge, StatusBanner, SuccessToast } from "../components/admin-ui";
import { getCustomerReceiptSettings } from "../services/customerReceipt.server";
import { CUSTOMER_RECEIPT_SETTINGS_KEY, type CustomerReceiptSettings } from "../utils/customerReceipt";

/** ストア側の入口（自社用は会員証と同じ入口） */
function proxySubpath(): string {
  return isInhouseMode() ? "member-card" : "pos-receipt";
}

export async function loader({ request }: LoaderFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);
  const settings = await getCustomerReceiptSettings(shop.id);
  const subpath = proxySubpath();
  return {
    settings,
    linkPath: `/apps/${subpath}/receipt?order=`,
    themeSnippet: `<a href="/apps/${subpath}/receipt?order={{ order.id }}" class="button">領収書を発行</a>`,
    inhouse: isInhouseMode(),
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);
  const form = await request.formData();
  const next: CustomerReceiptSettings = {
    enabled: form.get("enabled") === "on",
    allowRecipient: form.get("allowRecipient") === "on",
    allowProviso: form.get("allowProviso") === "on",
  };
  try {
    await setAppSetting(shop.id, CUSTOMER_RECEIPT_SETTINGS_KEY, next);
  } catch (error) {
    console.error("[customer-receipt] save failed", error instanceof Error ? error.message : String(error));
    return { ok: false as const, error: "保存できませんでした。少し待ってからもう一度保存してください。" };
  }
  return { ok: true as const, at: Date.now(), settings: next };
}

export default function CustomerReceiptPage() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const navigate = useNavigate();
  const q = useLocation().search || "";
  const busy = navigation.state === "submitting";
  const saved = result?.ok ? result.settings : data.settings;
  return (
    <PolarisPageWrapper>
      <Page title="マイページの領収書" backAction={{ content: "ホーム", onAction: () => navigate("/app" + q) }}>
        <TabGroupBar tabs={RECEIPT_TABS} />
        <StoreBody>
          <SuccessToast trigger={result} message={result?.ok ? "保存しました" : null} />
          {!busy && result && !result.ok ? <StatusBanner tone="critical" heading="保存できませんでした">{result.error}</StatusBanner> : null}
          <AdminIntro>
            <p>お客様がマイページの購入履歴から、ご自身の注文の領収書を発行できます。発行した領収書は「領収書履歴」に残り、店で出した分と合わせて 2 回目からは「再発行」と入ります。</p>
          </AdminIntro>
          <SettingsForm key={result?.ok ? result.at : "initial"} saved={saved} failed={!busy && Boolean(result && !result.ok)} />
          <AdminBlock title="今の状態">
            <p>{saved.enabled ? <StateBadge label="有効" tone="success" /> : <StateBadge label="停止中" tone="neutral" />}</p>
            <p className="Admin-note">
              {saved.enabled
                ? "お客様は、ログインしてご自身の注文を開くと発行できます。返品・返金があった注文は返金後の金額で、0 円の注文は発行できません。"
                : "今はお客様が発行できません。上の「マイページで発行できるようにする」を入れて保存すると始まります。"}
            </p>
          </AdminBlock>
          <AdminBlock
            title="領収書のデザイン"
            description="お客様に出す A4 の領収書の表題・文字・出す項目・ロゴなどを、プレビューを見ながら直します。"
            action={<SecondaryLink to={`/app/customer-receipt/design${q}`}>デザインを直す</SecondaryLink>}
          >
            <p className="Admin-note">会社名・住所・登録番号は「レシートのデザイン」の領収書の発行者の設定を使います。</p>
          </AdminBlock>
          <AdminBlock
            title="マイページへの置き方"
            description="マイページの種類で置き方が違います。どちらか分からないときは、Shopify の「設定 → お客様アカウント」で確かめます。"
          >
            <p><strong>新しいお客様アカウント</strong></p>
            <p className="Admin-note">注文の「…」のメニューに「領収書を発行」が出ます。テーマを直す必要はありません。</p>
            <p><strong>従来のお客様アカウント（テーマのアカウントページ）</strong></p>
            <p className="Admin-note">テーマの注文の詳細のページ（customers/order）に、次のリンクを置きます。テーマの編集は制作の担当の人にお願いしてください。</p>
            <p>
              <input
                readOnly
                data-not-form-value
                value={data.themeSnippet}
                aria-label="テーマに置くリンク"
                style={{ width: "100%" }}
                onFocus={(event) => event.currentTarget.select()}
              />
            </p>
          </AdminBlock>
          {data.inhouse ? (
            <AdminBlock title="詳しい設定" description="開発の担当の人向けです。ふだんは開かなくてかまいません。">
              <details>
                <summary>開く</summary>
                <ul>
                  <li>ストアの入口: {data.linkPath}&lt;注文の番号&gt;（会員証と同じアプリの入口）</li>
                  <li>お客様の確かめ方: Shopify がその入口に付けるログイン中のお客様の情報（署名つき）</li>
                  <li>手順と注意: docs/CUSTOMER_ACCOUNT_RECEIPT.md</li>
                </ul>
              </details>
            </AdminBlock>
          ) : null}
        </StoreBody>
      </Page>
    </PolarisPageWrapper>
  );
}

function SettingsForm({ saved, failed }: { saved: CustomerReceiptSettings; failed: boolean }) {
  const [values, setValues] = useState(saved);
  const set = (key: keyof CustomerReceiptSettings) => (event: React.ChangeEvent<HTMLInputElement>) => {
    const checked = event.currentTarget.checked;
    setValues((prev) => ({ ...prev, [key]: checked }));
  };
  return (
    <Form method="post">
      <AdminBlock title="発行のしかた" description="お客様が入れられる項目を決めます。">
        <label>
          <input type="checkbox" name="enabled" checked={values.enabled} onChange={set("enabled")} />
          <span>マイページで発行できるようにする</span>
        </label>
        <label>
          <input type="checkbox" name="allowRecipient" checked={values.allowRecipient} onChange={set("allowRecipient")} />
          <span>お客様が宛名を入れられる</span>
        </label>
        <label>
          <input type="checkbox" name="allowProviso" checked={values.allowProviso} onChange={set("allowProviso")} />
          <span>お客様が但し書きを入れられる</span>
        </label>
        <p className="Admin-note">但し書きの初めの文と会社名・登録番号は「レシートのデザイン」の領収書の設定を使います。</p>
      </AdminBlock>
      <SaveBar failed={failed} onDiscard={() => setValues(saved)} />
    </Form>
  );
}
