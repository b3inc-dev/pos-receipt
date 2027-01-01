/**
 * 標準のレシートの「発送予定日」「スタッフ一覧」（docs/STANDARD_RECEIPT_EXTRAS.md）
 * 会計の完了で、注文のメタフィールドに書くようサーバーに知らせる。店の設定がオフなら知らせない。
 */
import { getAppUrl } from "./appUrl.js";

/** 使っているかを覚えておく時間（設定を変えてから POS に届くまで、最長この時間） */
export const ENABLED_CACHE_MS = 10 * 60 * 1000;

/** 知らせる会計か: 販売で、注文の番号があるとき（返品・交換・刷り直しは知らせない） */
export function shouldNotify(event) {
  if (!event || event.transactionType !== "Sale") return null;
  const id = event.orderId;
  if (id === null || id === undefined) return null;
  const s = String(id).replace(/^gid:\/\/shopify\/Order\//, "");
  return /^\d{1,20}$/.test(s) ? s : null;
}

async function headers() {
  const h = { "Content-Type": "application/json" };
  try {
    const token = await globalThis?.shopify?.session?.getSessionToken?.();
    if (token) h["Authorization"] = `Bearer ${token}`;
  } catch {
    /* ignore */
  }
  return h;
}

function currentStaffId() {
  try {
    const s = globalThis?.shopify?.session?.currentSession;
    const id = s?.staffMemberId ?? s?.userId;
    return id === null || id === undefined || id === 0 ? undefined : id;
  } catch {
    return undefined;
  }
}

/** 使っているか（取れなければ false。知らせない側に倒す。注文の更新の知らせで拾い直す） */
export async function fetchEnabled() {
  try {
    const res = await fetch(`${getAppUrl()}/api/receipt-extras/sync`, { headers: await headers() });
    if (!res.ok) return false;
    const j = await res.json();
    return j?.enabled === true;
  } catch {
    return false;
  }
}

export async function notifySale(orderId) {
  const res = await fetch(`${getAppUrl()}/api/receipt-extras/sync`, {
    method: "POST",
    headers: await headers(),
    body: JSON.stringify({ orderId, staffMemberId: currentStaffId() }),
  });
  return res.ok;
}
