import type { Translate } from "./i18n";

/** 料金プランの説明に入れる無料期間の文。プランを変えても付き直らない（T さんの決定 12/26 18:13）。 */
export function trialText(t: Translate, total: number, left: number | null): string {
  // 読めなかったとき（または全機能を無料で使える店）は、無料の日数を書かない（#185 見直し P3）
  if (left === null) return "";
  if (left >= total) return t("plan.trial.full", { days: total });
  if (left > 0) return t("plan.trial.left", { days: left });
  return t("plan.trial.ended");
}
