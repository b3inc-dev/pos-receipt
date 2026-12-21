/**
 * 売上サマリーで店（ロケーション）の集計に失敗したときの、画面に出す理由。
 * UI ルール 5 章: 理由を書く。Shopify 側の理由（混雑・権限）は分けて書く。英語の中身はそのまま出さない。
 * 中の理由はサーバーの記録に残す（呼ぶ側で console に出す）。
 */
export function salesSummaryFailureReason(err: unknown): string {
  const name = err && typeof err === "object" ? String((err as { name?: unknown }).name ?? "") : "";
  const ctor = err && typeof err === "object" ? String((err as object).constructor?.name ?? "") : "";
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const code = (err as { response?: { code?: unknown } } | null)?.response?.code;
  if (
    /Throttl/i.test(msg) ||
    /ThrottledExhausted|HttpThrottling|HttpMaxRetries/.test(`${name} ${ctor}`) ||
    code === 429
  ) {
    return "Shopify が混雑していました。しばらくしてから再読み込みしてください";
  }
  if (/\b401\b|\b403\b|access denied|Unauthorized|Forbidden/i.test(msg) || code === 401 || code === 403) {
    return "Shopify から読む権限がありませんでした";
  }
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|\b5\d\d\b/i.test(msg)) {
    return "Shopify から時間内に読めませんでした。しばらくしてから再読み込みしてください";
  }
  return "読み込めませんでした。しばらくしてから再読み込みしてください";
}
