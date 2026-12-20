/**
 * マイページの領収書: 発行のフォームの合言葉（サーバーだけ。node:crypto を使うので画面の側から読まない）
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { numericId } from "./customerReceipt";

// ── 合言葉（送信の取り違え・よそのページからの送信を止める） ─────────────

const FORM_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;

function sign(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

/** 発行のフォームに入れる合言葉（店・お客様・注文・時刻で作る。2 時間有効） */
export function makeFormToken(secret: string, input: { shop: string; customerId: string; orderId: string }, now = Date.now()): string {
  const ts = String(now);
  return `${ts}.${sign(secret, `${input.shop}|${numericId(input.customerId)}|${numericId(input.orderId)}|${ts}`)}`;
}

export function verifyFormToken(
  secret: string,
  token: unknown,
  input: { shop: string; customerId: string; orderId: string },
  now = Date.now(),
): boolean {
  const [ts, mac] = String(token ?? "").split(".");
  if (!ts || !mac || !/^\d+$/.test(ts)) return false;
  const age = now - Number(ts);
  if (age < 0 || age > FORM_TOKEN_TTL_MS) return false;
  const want = Buffer.from(sign(secret, `${input.shop}|${numericId(input.customerId)}|${numericId(input.orderId)}|${ts}`));
  const got = Buffer.from(mac);
  return want.length === got.length && timingSafeEqual(want, got);
}
