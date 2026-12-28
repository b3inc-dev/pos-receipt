/**
 * ホームの「現在のプラン」の言葉のキー（言葉の切り替え ②）。
 * 前は loader が日本語の文を返していた（planLabel と「自社用（無制限）」「全機能利用可能」）。
 * 決め方は同じまま、辞書のキーを返す。
 */
export type HomePlanLabelKey =
  | "home.plan.inhouse"
  | "home.plan.full"
  | "home.plan.pro"
  | "home.plan.unlimited"
  | "home.plan.lite"
  | "home.plan.devStore";

export function homePlanLabelKey(opts: {
  fullAccess: boolean;
  inhouse: boolean;
  planCode: string | null;
}): HomePlanLabelKey {
  if (opts.fullAccess) return opts.inhouse ? "home.plan.inhouse" : "home.plan.full";
  // planFeatures.server.ts の planLabel と同じ並び
  if (opts.inhouse) return "home.plan.inhouse";
  switch (opts.planCode) {
    case "pro":
      return "home.plan.pro";
    case "unlimited":
      return "home.plan.unlimited";
    default:
      return "home.plan.lite"; // lite・standard（旧名称）・未設定
  }
}
