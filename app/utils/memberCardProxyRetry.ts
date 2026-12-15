/**
 * 会員証（App Proxy /apps/member-card）の 400 の直し（連絡帳 #39 12/15 1:44 の T さんの決定）。
 *
 * 起きていたこと: 前の LINE ログインで付いた値（code・state など）が残った URL をもう一度開くと、
 * LINE が新しい値を後ろに足すので、同じ名前の値が 2 組になる。Shopify は同じ名前の値を「,」でつないで署名するが、
 * @shopify/shopify-app-react-router の確かめは Object.fromEntries で後ろの 1 つしか見ないので、署名が合わずに 400 になる。
 *
 * 直し方: 署名の確かめは弱めない。確かめが通らず、しかも同じ名前の値が重なっているときだけ、
 * 値を取りのぞいた /apps/member-card に 1 回だけ開き直させる（印 mc_retry=1 を付け、印があるときは開き直さない）。
 * ページが開けたら、URL に残った LINE の値と印を消す（同じ URL を開き直しても重ならないように）。
 */

/** 開き直しの印（この値があるときは、もう開き直さない） */
export const MEMBER_CARD_RETRY_MARK = "mc_retry";

/** 開き直す先（お店のドメインからの道。値は何も引き継がない） */
export const MEMBER_CARD_CLEAN_LOCATION = `/apps/member-card?${MEMBER_CARD_RETRY_MARK}=1`;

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

/**
 * 署名の確かめが通らなかったときに、きれいな URL へ開き直させるか。
 * 同じ名前の値が重なっていて、まだ開き直していない（印が無い）ときだけ true。
 */
export function shouldRedirectToCleanMemberCard(url: URL): boolean {
  if (url.searchParams.has(MEMBER_CARD_RETRY_MARK)) return false;
  return hasDuplicatedQueryKeys(url.searchParams);
}
