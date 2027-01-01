/**
 * POS の裏で動く（pos.app.ready.data）。画面は出さない。
 * 販売の会計が終わったら、標準のレシートに出す「発送予定日」「スタッフ一覧」を注文に書くようサーバーに知らせる。
 * 店の設定がオフ（既定）なら知らせない。失敗しても、注文の更新の知らせでサーバーが拾い直す。
 */
import { ENABLED_CACHE_MS, fetchEnabled, notifySale, shouldNotify } from "../../common/receiptExtrasApi.js";

let cache = { enabled: false, at: 0 };

async function isEnabled() {
  const now = Date.now();
  if (now - cache.at < ENABLED_CACHE_MS) return cache.enabled;
  const enabled = await fetchEnabled();
  cache = { enabled, at: now };
  return enabled;
}

export default async () => {
  const api = globalThis?.shopify;
  if (!api?.addEventListener) return;
  api.addEventListener("transactioncomplete", async (event) => {
    const orderId = shouldNotify(event);
    if (!orderId) return;
    try {
      if (!(await isEnabled())) return;
      await notifySale(orderId);
    } catch {
      /* 注文の更新の知らせで拾い直す */
    }
  });
};
