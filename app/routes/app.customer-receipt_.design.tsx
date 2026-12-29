/**
 * /app/customer-receipt/design — マイページの領収書（A4）のデザイン
 *
 * 表題・文字・出す項目・ロゴ・印の枠・いちばん下の文・CSS を直し、右（スマホでは下）のプレビューで確かめて保存する。
 * プレビューはお客様に出す画面と同じ関数（renderA4ReceiptPage）で作る。
 * 会社名・住所・登録番号は「レシートのデザイン」の領収書の発行者、但し書きの初めの文・「様」・「再発行」の文字は領収書の設定のまま。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useLocation, useNavigate, useNavigation } from "react-router";
import { Page } from "@shopify/polaris";
import { authenticate } from "../shopify.server";
import { resolveShop } from "../utils/shopResolver.server";
import { setAppSetting } from "../utils/appSettings.server";
import { isInhouseMode } from "../utils/planFeatures.server";
import { PolarisPageWrapper } from "../components/PolarisPageWrapper";
import { StoreBody } from "../components/StoreBody";
import { AdminBlock, SaveBar, StatusBanner, SuccessToast, UnitInput } from "../components/admin-ui";
import { getCustomerReceiptDesign, receiptDesign } from "../services/customerReceipt.server";
import {
  CUSTOMER_RECEIPT_DESIGN_KEY,
  DEFAULT_CUSTOMER_RECEIPT_DESIGN,
  DESIGN_LIMITS,
  designProblems,
  normalizeCustomerReceiptDesign,
  renderA4ReceiptPage,
  SAMPLE_A4_INPUT,
  type CustomerReceiptDesign,
} from "../utils/customerReceipt";

export async function loader({ request }: LoaderFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);
  const shopName = await admin
    .graphql(`#graphql
      query { shop { name } }`)
    .then((r) => r.json() as Promise<{ data?: { shop?: { name?: string } } }>)
    .then((j) => j.data?.shop?.name ?? "")
    .catch(() => "");
  const [design, source] = await Promise.all([getCustomerReceiptDesign(shop.id), receiptDesign(shop.id, shopName)]);
  return {
    design,
    issuer: source.issuer,
    recipientSuffix: source.templateData.defaultRecipientSuffix || "様",
    reissueLabel: source.templateData.reissueLabel || "再発行",
    proviso: source.templateData.defaultProviso || "お買上品代として",
    inhouse: isInhouseMode(),
  };
}

function readForm(form: FormData): Record<string, unknown> {
  const str = (k: string) => String(form.get(k) ?? "");
  return {
    title: str("title"),
    fontFamily: str("fontFamily"),
    fontSizePt: Number(str("fontSizePt")),
    amountSuffix: str("amountSuffix"),
    provisoPrefix: str("provisoPrefix"),
    receivedText: str("receivedText"),
    showTax: form.get("showTax") === "on",
    showOrderName: form.get("showOrderName") === "on",
    showOrderDate: form.get("showOrderDate") === "on",
    showLocation: form.get("showLocation") === "on",
    logoUrl: str("logoUrl").trim(),
    logoWidthMm: Number(str("logoWidthMm")),
    issuerAlign: str("issuerAlign"),
    showStamp: form.get("showStamp") === "on",
    stampLabel: str("stampLabel"),
    footerNote: str("footerNote"),
    reissueColor: str("reissueColor"),
    customCss: form.has("customCss") ? str("customCss") : undefined,
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const shop = await resolveShop(session.shop, admin);
  const raw = readForm(await request.formData());
  const problems = designProblems(raw);
  if (problems.length) return { ok: false as const, errors: problems };
  // 販売用では CSS の欄を出さないので、今の値を残す
  if (raw.customCss === undefined) raw.customCss = (await getCustomerReceiptDesign(shop.id)).customCss;
  const design = normalizeCustomerReceiptDesign(raw);
  try {
    await setAppSetting(shop.id, CUSTOMER_RECEIPT_DESIGN_KEY, design);
  } catch (error) {
    console.error("[customer-receipt-design] save failed", error instanceof Error ? error.message : String(error));
    return { ok: false as const, errors: ["保存できませんでした。少し待ってからもう一度保存してください。"] };
  }
  return { ok: true as const, design, at: Date.now() };
}

export default function CustomerReceiptDesignPage() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const navigate = useNavigate();
  const q = useLocation().search || "";
  const busy = navigation.state === "submitting";
  const saved = result?.ok ? result.design : data.design;
  return (
    <PolarisPageWrapper wide>
      <Page
        fullWidth
        title="マイページの領収書のデザイン"
        subtitle="お客様がマイページから発行する A4 の領収書です。右のプレビューで確かめて保存します。"
        backAction={{ content: "マイページの領収書", onAction: () => navigate("/app/customer-receipt" + q) }}
      >
        <StoreBody>
          <SuccessToast trigger={result} message={result?.ok ? "保存しました" : null} />
          {!busy && result && !result.ok ? (
            <StatusBanner tone="critical" heading="保存できませんでした">
              <ul style={{ margin: 0, paddingLeft: 20 }}>{result.errors.map((e) => <li key={e}>{e}</li>)}</ul>
            </StatusBanner>
          ) : null}
          <DesignForm key={result?.ok ? result.at : "initial"} data={data} saved={saved} failed={!busy && Boolean(result && !result.ok)} />
        </StoreBody>
      </Page>
    </PolarisPageWrapper>
  );
}

type LoaderData = ReturnType<typeof useLoaderData<typeof loader>>;

function DesignForm({ data, saved, failed }: { data: LoaderData; saved: CustomerReceiptDesign; failed: boolean }) {
  const [d, setD] = useState<CustomerReceiptDesign>(saved);
  const set = <K extends keyof CustomerReceiptDesign>(key: K, value: CustomerReceiptDesign[K]) => setD((prev) => ({ ...prev, [key]: value }));
  const text = (key: keyof CustomerReceiptDesign) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set(key, e.currentTarget.value as never);
  const check = (key: keyof CustomerReceiptDesign) => (e: React.ChangeEvent<HTMLInputElement>) => set(key, e.currentTarget.checked as never);
  const html = useMemo(
    () =>
      renderA4ReceiptPage({
        ...SAMPLE_A4_INPUT,
        issuer: data.issuer,
        recipientSuffix: data.recipientSuffix,
        reissueLabel: data.reissueLabel,
        proviso: data.proviso,
        design: normalizeCustomerReceiptDesign(d),
        preview: true,
      }),
    [d, data],
  );
  return (
    <Form method="post">
      <div style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-start" }}>
        <div style={{ flex: "1 1 420px", minWidth: 0 }}>
          <AdminBlock title="表題と文字" description="領収書のいちばん上の表題と、文字の形・大きさです。">
            <label>表題<input className="Admin-input" type="text" name="title" value={d.title} maxLength={DESIGN_LIMITS.text} onChange={text("title")} /></label>
            <fieldset style={{ border: 0, padding: 0, margin: "8px 0" }}>
              <legend>文字の形</legend>
              <label><input type="radio" name="fontFamily" value="serif" checked={d.fontFamily === "serif"} onChange={() => set("fontFamily", "serif")} /> <span>明朝</span></label>
              <label><input type="radio" name="fontFamily" value="sans" checked={d.fontFamily === "sans"} onChange={() => set("fontFamily", "sans")} /> <span>ゴシック</span></label>
            </fieldset>
            <p>本文の文字の大きさ</p>
            <UnitInput label="本文の文字の大きさ" unit="pt" type="number" name="fontSizePt" min={DESIGN_LIMITS.fontSizePt.min} max={DESIGN_LIMITS.fontSizePt.max} step={0.5} value={d.fontSizePt} onChange={(e) => set("fontSizePt", Number(e.currentTarget.value))} />
          </AdminBlock>
          <AdminBlock title="金額と但し書き" description="金額の前後と、金額の下の文です。">
            <label>金額のあとの文字<input className="Admin-input" type="text" name="amountSuffix" value={d.amountSuffix} maxLength={10} onChange={text("amountSuffix")} /></label>
            <p className="Admin-note">「−」「-」「也」など。空にすると何も付けません。</p>
            <label>但し書きの前の文字<input className="Admin-input" type="text" name="provisoPrefix" value={d.provisoPrefix} maxLength={10} onChange={text("provisoPrefix")} /></label>
            <label>金額の下の文<input className="Admin-input" type="text" name="receivedText" value={d.receivedText} maxLength={DESIGN_LIMITS.text} onChange={text("receivedText")} /></label>
            <p className="Admin-note">但し書きの初めの文・宛名のあとの「様」・「再発行」の文字は、「レシートのデザイン」の領収書の設定を使います。</p>
          </AdminBlock>
          <AdminBlock title="出す項目" description="左下に出す内訳と注文の情報です。">
            <label><input type="checkbox" name="showTax" checked={d.showTax} onChange={check("showTax")} /> <span>税率ごとの金額と消費税</span></label>
            <label><input type="checkbox" name="showOrderName" checked={d.showOrderName} onChange={check("showOrderName")} /> <span>注文番号</span></label>
            <label><input type="checkbox" name="showOrderDate" checked={d.showOrderDate} onChange={check("showOrderDate")} /> <span>ご購入日</span></label>
            <label><input type="checkbox" name="showLocation" checked={d.showLocation} onChange={check("showLocation")} /> <span>ご購入店</span></label>
            <p className="Admin-note">インボイスの領収書にするときは、税率ごとの金額と消費税、登録番号を出します。</p>
          </AdminBlock>
          <AdminBlock title="発行者" description="会社名・住所・登録番号は「レシートのデザイン」の領収書の発行者の設定です。">
            <fieldset style={{ border: 0, padding: 0, margin: "0 0 8px" }}>
              <legend>置く場所</legend>
              <label><input type="radio" name="issuerAlign" value="right" checked={d.issuerAlign === "right"} onChange={() => set("issuerAlign", "right")} /> <span>右下</span></label>
              <label><input type="radio" name="issuerAlign" value="left" checked={d.issuerAlign === "left"} onChange={() => set("issuerAlign", "left")} /> <span>左下</span></label>
            </fieldset>
            <label>ロゴの画像の URL<input className="Admin-input" type="url" name="logoUrl" value={d.logoUrl} placeholder="https://" onChange={text("logoUrl")} /></label>
            <p className="Admin-note">https:// で始まる画像の URL です。Shopify の「コンテンツ → ファイル」に置いた画像の URL を使えます。空なら出しません。</p>
            <p>ロゴの幅</p>
            <UnitInput label="ロゴの幅" unit="mm" type="number" name="logoWidthMm" min={DESIGN_LIMITS.logoWidthMm.min} max={DESIGN_LIMITS.logoWidthMm.max} value={d.logoWidthMm} onChange={(e) => set("logoWidthMm", Number(e.currentTarget.value))} />
            <label><input type="checkbox" name="showStamp" checked={d.showStamp} onChange={check("showStamp")} /> <span>発行者の横に印の枠を出す</span></label>
            {d.showStamp ? <label>枠の中の文字<input className="Admin-input" type="text" name="stampLabel" value={d.stampLabel} maxLength={10} onChange={text("stampLabel")} /></label> : <input type="hidden" name="stampLabel" value={d.stampLabel} />}
          </AdminBlock>
          <AdminBlock title="そのほか" description="再発行の印の色と、いちばん下の小さい文です。">
            <fieldset style={{ border: 0, padding: 0, margin: "0 0 8px" }}>
              <legend>再発行の印の色</legend>
              <label><input type="radio" name="reissueColor" value="red" checked={d.reissueColor === "red"} onChange={() => set("reissueColor", "red")} /> <span>赤</span></label>
              <label><input type="radio" name="reissueColor" value="black" checked={d.reissueColor === "black"} onChange={() => set("reissueColor", "black")} /> <span>黒</span></label>
            </fieldset>
            <label>いちばん下の文<textarea className="Admin-input" name="footerNote" rows={3} maxLength={DESIGN_LIMITS.footerNote} value={d.footerNote} onChange={text("footerNote")} /></label>
            <p className="Admin-note">お問い合わせ先など。空なら出しません。</p>
          </AdminBlock>
          {data.inhouse ? (
            <AdminBlock title="詳しい設定" description="開発の担当の人向けです。ふだんは開かなくてかまいません。">
              <details>
                <summary>開く</summary>
                <label>CSS<textarea className="Admin-input" name="customCss" rows={6} maxLength={DESIGN_LIMITS.customCss} value={d.customCss} onChange={text("customCss")} style={{ fontFamily: "monospace" }} /></label>
                <p className="Admin-note">見た目の細かい直しに使います。外のファイルの読み込み（url()・@import）は書けません。</p>
              </details>
            </AdminBlock>
          ) : null}
          <p>
            <button type="button" className="Admin-secondary" onClick={() => setD(DEFAULT_CUSTOMER_RECEIPT_DESIGN)}>はじめの形に戻す</button>
          </p>
        </div>
        <div style={{ flex: "1 1 420px", minWidth: 0, position: "sticky", top: 16 }}>
          <AdminBlock wide title="プレビュー" description="見本の注文で出しています。再発行の印も見本として出しています。">
            <A4Preview html={html} />
          </AdminBlock>
        </div>
      </div>
      <SaveBar failed={failed} hasChanges={JSON.stringify(normalizeCustomerReceiptDesign(d)) !== JSON.stringify(saved)} onDiscard={() => setD(saved)} />
    </Form>
  );
}

/** A4（210mm ≒ 794px）を枠の幅に縮めて出す。スクリプトは動かさない */
function A4Preview({ html }: { html: string }) {
  const box = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(0.6);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const update = () => setScale(Math.min(1, el.clientWidth / 820));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={box} style={{ width: "100%", height: Math.round(1000 * scale), overflow: "hidden" }}>
      <iframe
        title="領収書のプレビュー"
        sandbox=""
        srcDoc={html}
        style={{ width: 820, height: 1000, border: 0, transform: `scale(${scale})`, transformOrigin: "top left", background: "#f4f5f7" }}
      />
    </div>
  );
}
