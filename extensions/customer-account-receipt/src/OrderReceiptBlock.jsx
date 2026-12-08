/**
 * マイページ（新しいお客様アカウント）の注文ページ: 「領収書を発行」
 * - ストアの App Proxy の画面を開くだけ。お客様の確かめ・発行・記録はアプリ側（app/services/customerReceiptProxy.server.ts）
 * - 店がこの機能を止めているときは、開いた画面に「このお店では発行できません」と出る
 */
import { render } from "preact";

export default async () => {
  render(<OrderReceiptBlock />, document.body);
};

/** 入口の名前（App Proxy のサブパス）。空なら pos-receipt。「apps/」や前後の「/」は外す */
export function proxySubpath(raw) {
  const s = String(raw ?? "").trim().replace(/^\/+|\/+$/g, "").replace(/^apps\//, "");
  return /^[A-Za-z0-9_-]+$/.test(s) ? s : "pos-receipt";
}

function OrderReceiptBlock() {
  const order = shopify.order.value;
  const storefront = String(shopify.shop?.storefrontUrl ?? "").replace(/\/$/, "");
  const orderId = String(order?.id ?? "").split("/").pop();
  if (!storefront || !/^\d+$/.test(orderId)) return null;
  const subpath = proxySubpath(shopify.settings.value?.proxy_subpath);
  const href = `${storefront}/apps/${subpath}/receipt?order=${orderId}`;
  return (
    <s-section heading="領収書">
      <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
        <s-text color="subdued">宛名・但し書きを入れて発行し、印刷や PDF で保存できます。</s-text>
        <s-button href={href}>領収書を発行</s-button>
      </s-stack>
    </s-section>
  );
}
