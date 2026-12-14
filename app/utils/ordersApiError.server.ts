import {
  isThrottledError,
  SETTLEMENT_THROTTLED_USER_MESSAGE,
  ThrottledExhaustedError,
} from "../lib/shopifyGraphqlThrottle.server";

/**
 * POS の注文 API（注文の詳細・注文の一覧）の例外を、返す番号と中身にする（CORS は呼ぶ側の corsErrorJson で付ける）。
 * - Shopify の Throttled（混雑）・HTTP 429 を待っても読めなかったとき → 503「混雑しています…」（POS もこの文を出す）
 * - ほか → 500。どちらも記録（ログ）に 1 行残す（前は何も残らない 500 だった。2026-12-14 18:00 の 500）。
 * 記録には例外の種類だけを出し、注文やお客様の値・エラーの文は出さない。
 */
export function ordersApiError(
  err: unknown,
  label: string,
): { status: number; body: { ok: false; error: string; code?: string } } {
  if (err instanceof ThrottledExhaustedError || isThrottledError(err) || isHttpThrottling(err)) {
    console.warn(`[${label}] Throttled: Shopify が混雑していて読めませんでした（503 を返します）`);
    return { status: 503, body: { ok: false, error: SETTLEMENT_THROTTLED_USER_MESSAGE, code: "THROTTLED" } };
  }
  console.error(`[${label}] 500 kind=${errorKind(err)}`);
  const message = err instanceof Error ? err.message : "Unknown error";
  return { status: 500, body: { ok: false, error: message } };
}

/** POS の注文の画面で、混雑の待ちを見切る時刻（今から 12 秒。やり直しを合わせて 10〜15 秒で 503 を返す） */
export const ORDERS_API_THROTTLE_BUDGET_MS = 12_000;
export function ordersApiDeadline(now: number = Date.now()): { deadlineAt: number } {
  return { deadlineAt: now + ORDERS_API_THROTTLE_BUDGET_MS };
}

/** HTTP 429（@shopify/shopify-api の HttpThrottlingError・使い切りの HttpMaxRetriesError）も混雑として扱う */
function isHttpThrottling(err: unknown): boolean {
  try {
    // shopify-api の例外は name が "Error" のままなので、クラスの名前と HTTP の番号で見る
    const name = (err as { constructor?: { name?: unknown } })?.constructor?.name;
    const code = (err as { response?: { code?: unknown } })?.response?.code;
    return name === "HttpThrottlingError" || name === "HttpMaxRetriesError" || code === 429;
  } catch {
    return false;
  }
}

/** GraphQL の errors が返ったときの記録（code だけ。message は出さない） */
export function logGraphqlErrors(label: string, errors: unknown): void {
  const codes = Array.isArray(errors)
    ? errors
        .slice(0, 10)
        .map((e) => String((e as { extensions?: { code?: unknown } })?.extensions?.code ?? "OTHER"))
        .map((c) => (/^[A-Z][A-Z0-9_]{1,39}$/.test(c) ? c : "OTHER"))
    : [];
  console.error(`[${label}] GraphQL errors codes=${codes.join(",") || "none"}`);
}

function errorKind(err: unknown): string {
  try {
    const name = err instanceof Error ? err.name : typeof err;
    return /^[A-Za-z0-9_]{1,40}$/.test(name) ? name : "unknown";
  } catch {
    return "unknown";
  }
}
