/**
 * 会員証の表づくり（夜中の作り直し・起動したときの作り始め）の決まりごと。DB・Shopify に触らない部分。
 */

/** 表を DB に残す・夜中に作り直す・起動したときに作り始めるのを止める環境変数（#199 見直し P3②）。既定は動かす */
export const MEMBER_CARD_INDEX_PERSIST_ENV = "MEMBER_CARD_INDEX_PERSIST";

/** "off" / "false" / "0" / "no" なら止める（大文字・小文字・前後の空白は見ない）。無い・ほかの値は動かす */
export function memberCardIndexPersistEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env[MEMBER_CARD_INDEX_PERSIST_ENV]?.trim().toLowerCase();
  return !(v === "off" || v === "false" || v === "0" || v === "no");
}

/** 会員証が使える（LINE とのつなぎ込みが済んでいる）か。会員証の管理画面の「使えます」と同じ条件 */
export function memberCardConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return (
    Boolean(env.LIFF_ID?.trim()) &&
    Boolean(env.LINE_CHANNEL_ID?.trim()) &&
    Boolean(env.LINE_CHANNEL_SECRET?.trim())
  );
}

/** 作り直しの結果のうち、うまくいかなかったもの（作れた・前の表を残した・定義が無いので見ないと決めた、以外。定義を読めなかった unknown・DB に残せなかった not saved は失敗） */
export function failedRebuildOutcomes(results: Array<{ field: string; outcome: string }>): Array<{ field: string; outcome: string }> {
  const ok = (outcome: string) =>
    (outcome.startsWith("built ") && !outcome.includes("(not saved")) ||
    outcome.startsWith("kept previous ") ||
    (outcome.startsWith("skipped (") && outcome !== "skipped (unknown)");
  return results.filter((r) => !ok(r.outcome));
}

/** 管理画面に残す、最後の作り直しの結果 */
export type MemberCardIndexRebuildRun = {
  /** 終わった時刻（ISO） */
  at: string;
  ok: boolean;
  /** 夜中の作り直し（nightly）か、起動したときの作り始め（startup）か */
  trigger: "nightly" | "startup";
  /** 記録用（項目: 結果）。画面には出さない */
  detail: string;
};

export const MEMBER_CARD_INDEX_REBUILD_RUN_KEY = "member_card_index_rebuild_run";

/** 会員証の管理画面に出す文（うまくいかなかったときだけ。日本時間） */
export function memberCardRebuildNotice(run: MemberCardIndexRebuildRun | null | undefined): string | null {
  if (!run || run.ok) return null;
  const d = new Date(run.at);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const when = `${get("month")}/${get("day")} ${get("hour")}:${get("minute")}`;
  const what = run.trigger === "startup" ? "サーバーを入れ直したあとの会員証の準備" : "夜中の会員証の準備";
  return `${when} の${what}が、うまくいきませんでした。LINE から会員証を開いたときに、時間がかかったり「混雑しています」と出たりすることがあります。開発の担当の人に見てもらってください。`;
}
