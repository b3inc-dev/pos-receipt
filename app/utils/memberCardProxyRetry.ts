/**
 * 会員証（App Proxy /apps/member-card）の 400 の直し（連絡帳 #39 12/15 1:44 の T さんの決定）。
 *
 * 起きていたこと: 前の LINE ログインで付いた値（code・state など）が残った URL をもう一度開くと、
 * LINE が新しい値を後ろに足すので、同じ名前の値が 2 組になる。Shopify は同じ名前の値を「,」でつないで署名するが、
 * @shopify/shopify-app-react-router の確かめは Object.fromEntries で後ろの 1 つしか見ないので、署名が合わずに 400 になる。
 *
 * 直し方: 署名の確かめは弱めない。確かめが通らず、しかも同じ名前の値が重なっているときだけ、
 * 値を取りのぞいた /apps/member-card に 1 回だけ開き直させる（印 mc_retry=<開き直した時刻（秒）> を付け、
 * 5 分以内の印があるときは開き直さない。古い印は無視するので、印が URL に残っても、あとで同じお客様に 400 が続かない）。
 * ページでは、URL に残った LINE の値と印を消す（ログイン済み・LIFF の初期化の失敗のどちらでも）。
 * ログインに進むときも、先に値を消してから liff.login() を呼ぶ（戻り先は値を消した今の URL になり、LINE が値を足しても重ならない）。
 */

/** 開き直しの印（開き直した時刻（秒）。この時間内の印があるときは、もう開き直さない） */
export const MEMBER_CARD_RETRY_MARK = "mc_retry";
export const MEMBER_CARD_RETRY_WINDOW_SEC = 300;

/** 開き直す先（お店のドメインからの道。もとの URL の値は何も引き継がない） */
export function memberCardCleanLocation(nowMs: number = Date.now()): string {
  return `/apps/member-card?${MEMBER_CARD_RETRY_MARK}=${Math.floor(nowMs / 1000)}`;
}

/** ページが開けたあとに URL から消す値（LINE のログイン・LIFF が付けるもの＋開き直しの印） */
export const MEMBER_CARD_STRIP_KEYS = [
  "code",
  "state",
  "liffClientId",
  "liffRedirectUri",
  "liff.state",
  "liff.referrer",
  "friendship_status_changed",
  "error",
  "error_description",
  MEMBER_CARD_RETRY_MARK,
] as const;

/** 同じ名前の値が 2 つ以上あるか */
export function hasDuplicatedQueryKeys(search: URLSearchParams): boolean {
  const seen = new Set<string>();
  for (const key of search.keys()) {
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/** 5 分以内に開き直した印があるか（数字でない・先の時刻・古い印は「無い」とみなす） */
export function hasRecentRetryMark(search: URLSearchParams, nowMs: number = Date.now()): boolean {
  const nowSec = Math.floor(nowMs / 1000);
  return search.getAll(MEMBER_CARD_RETRY_MARK).some((v) => {
    if (!/^\d{1,12}$/.test(v)) return false;
    const age = nowSec - Number(v);
    return age >= 0 && age < MEMBER_CARD_RETRY_WINDOW_SEC;
  });
}

/**
 * 署名の確かめが通らなかったときに、きれいな URL へ開き直させるか。
 * 同じ名前の値が重なっていて、5 分以内に開き直していない（新しい印が無い）ときだけ true。
 */
export function shouldRedirectToCleanMemberCard(url: URL, nowMs: number = Date.now()): boolean {
  if (hasRecentRetryMark(url.searchParams, nowMs)) return false;
  return hasDuplicatedQueryKeys(url.searchParams);
}
