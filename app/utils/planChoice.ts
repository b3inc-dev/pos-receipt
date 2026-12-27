/**
 * 料金プランの画面で「プランを選べるか」「課金をテストにするか」を決める（app.plan.tsx から使う）。
 *
 * - 自社用（APP_DISTRIBUTION=inhouse）: 課金しない。プランは選べない
 * - 開発ストア: 全機能は無料のまま、プランは選べる（審査の店で課金の流れを見せるため）。課金は必ずテスト
 * - CUSTOM_APP_STORE_IDS の店: 全機能無料。プランは選べない
 * - ふつうの店: プランを選べる。課金は本番（NODE_ENV=production 以外ではテスト）
 */
export type PlanPageMode = {
  /** プランのボタン・契約中の表示を出すか */
  canChoosePlan: boolean;
  /** 「全機能を無料で使える」の案内を出すか */
  freeFullAccess: boolean;
  /** 開発ストアの案内（テスト課金）を出すか */
  devStore: boolean;
};

export function planPageMode(input: { inhouse: boolean; fullAccess: boolean; devStore: boolean }): PlanPageMode {
  if (input.inhouse) return { canChoosePlan: false, freeFullAccess: true, devStore: false };
  if (input.devStore) return { canChoosePlan: true, freeFullAccess: true, devStore: true };
  if (input.fullAccess) return { canChoosePlan: false, freeFullAccess: true, devStore: false };
  return { canChoosePlan: true, freeFullAccess: false, devStore: false };
}

/**
 * appSubscriptionCreate の test。開発ストアは必ずテスト（請求されない）。
 * NODE_ENV が development / test のときもテスト。NODE_ENV が無いときは本番として扱う
 * （server.js も無いときは production。render.yaml に NODE_ENV が無く、無いとふつうの店までテスト課金になっていた。#185 見直し P3）。
 */
export function billingTestCharge(input: { devStore: boolean; nodeEnv: string | undefined }): boolean {
  if (input.devStore) return true;
  const env = (input.nodeEnv ?? "").trim().toLowerCase();
  return env === "development" || env === "test";
}

/**
 * 課金の承認から戻ったとき、保存してよいプランを返す。
 * URL の plan だけで決めず、Shopify の有効な契約（ACTIVE）の名前がそのプランと合うときだけ返す
 * （承認しなかった・URL を直に開いたときにプランが変わらないように）。合わなければ null。
 */
export function confirmedPlanFromSubscriptions(
  requested: string | null,
  subscriptions: ReadonlyArray<{ name?: string | null; status?: string | null; test?: boolean | null }>,
  planNames: { lite: string; pro: string },
  options: { devStore: boolean }
): "lite" | "pro" | null {
  const plan = requested === "pro" ? "pro" : requested === "lite" || requested === "standard" ? "lite" : null;
  if (!plan) return null;
  const want = planNames[plan];
  // テスト課金の契約は開発ストアでだけ認める（開発ストアでテストの Pro になった店が、ふつうの店に移ったあと無料で Pro のままにならないように。#185 見直し P2）
  const ok = subscriptions.some(
    (s) => s?.status === "ACTIVE" && s?.name === want && (options.devStore || s?.test === false)
  );
  return ok ? plan : null;
}

/**
 * 有効な契約から、いまのプランを決める（app_subscriptions/update の Webhook から使う）。
 * Pro と Lite の両方があれば Pro。テスト課金の契約は開発ストアでだけ数える。どれも無ければ null（契約なし）。
 */
export function planFromActiveSubscriptions(
  subscriptions: ReadonlyArray<{ name?: string | null; status?: string | null; test?: boolean | null }>,
  planNames: { lite: string; pro: string },
  options: { devStore: boolean }
): "lite" | "pro" | null {
  const counted = subscriptions.filter(
    (s) => s?.status === "ACTIVE" && (options.devStore || s?.test === false)
  );
  if (counted.some((s) => s?.name === planNames.pro)) return "pro";
  if (counted.some((s) => s?.name === planNames.lite)) return "lite";
  return null;
}

export type ActiveSubscriptionRow = { name?: string | null; status?: string | null; test?: boolean | null };

/**
 * activeSubscriptions の応答から契約の一覧を取り出す。
 * GraphQL の errors がある・data が無い・currentAppInstallation が無い・一覧が配列でないときは null
 * （「読めなかった」。契約なしの [] とは分ける。null のときはプランを変えない — #186 見直し P2）。
 */
export function readActiveSubscriptions(json: unknown): ActiveSubscriptionRow[] | null {
  if (!json || typeof json !== "object") return null;
  const j = json as {
    errors?: unknown;
    data?: { currentAppInstallation?: { activeSubscriptions?: unknown } | null } | null;
  };
  if (Array.isArray(j.errors) ? j.errors.length > 0 : j.errors != null) return null;
  const subs = j.data?.currentAppInstallation?.activeSubscriptions;
  return Array.isArray(subs) ? (subs as ActiveSubscriptionRow[]) : null;
}

/** 無料期間を数えはじめる契約（承認された契約）。DECLINED・PENDING は承認されていないので数えない。 */
const TRIAL_COUNTED_STATUSES = new Set(["ACTIVE", "ACCEPTED", "CANCELLED", "EXPIRED", "FROZEN"]);

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 残りの無料日数（T さんの決定 2026-12-26 18:13）。
 * Lite↔Pro を行き来しても 14 日が付き直らないよう、最初に承認された契約の日から数えた残りの日数を返す。
 * 承認された契約がまだ無ければ totalDays。残りが無ければ 0（trialDays を付けない）。
 */
export function remainingTrialDays(
  subs: Array<{ status?: string | null; createdAt?: string | null; test?: boolean | null }>,
  now: Date,
  totalDays: number,
  opts: { devStore?: boolean } = {}
): number {
  let first: number | null = null;
  for (const s of subs) {
    // 本当の店では、テスト課金の契約は数えない（confirmedPlanFromSubscriptions と同じ考え方。#185 見直し P3）
    if (s.test === true && !opts.devStore) continue;
    if (!s.status || !TRIAL_COUNTED_STATUSES.has(s.status) || !s.createdAt) continue;
    const t = Date.parse(s.createdAt);
    if (Number.isNaN(t)) continue;
    if (first === null || t < first) first = t;
  }
  if (first === null) return totalDays;
  const elapsed = Math.floor((now.getTime() - first) / DAY_MS);
  return Math.max(0, Math.min(totalDays, totalDays - elapsed));
}

/**
 * 契約が変わった通知（app_subscriptions/update）で planCode をどうするか。
 * - 手で unlimited にした店は触らない（#186 見直し P3）
 * - 契約の一覧を読めない（null）ときは変えない（#186 見直し P2）
 * - テスト課金の契約があるのに開発ストアか分からない（読めない）ときは変えない（#186 見直し P3）
 * - それ以外は有効な契約から決める（無ければ null）。今と同じなら変えない
 */
export function planCodeAfterSubscriptionUpdate(input: {
  current: string | null | undefined;
  subs: ActiveSubscriptionRow[] | null;
  /** 開発ストアか（読めないときは "unknown"） */
  devStore: "yes" | "no" | "unknown";
  planNames: { lite: string; pro: string };
}): { change: false; reason: string } | { change: true; plan: "lite" | "pro" | null } {
  if (input.current === "unlimited") return { change: false, reason: "unlimited の店は触らない" };
  if (input.subs === null) return { change: false, reason: "契約の一覧を読めない" };
  if (input.devStore === "unknown" && input.subs.some((s) => s.test === true)) {
    return { change: false, reason: "テスト課金の契約があり、開発ストアか分からない" };
  }
  // 開発ストアでない店のテスト課金は数えない（planFromActiveSubscriptions の決まり）
  const plan = planFromActiveSubscriptions(input.subs, input.planNames, { devStore: input.devStore === "yes" });
  const current = input.current === "standard" ? "lite" : (input.current ?? null);
  return current === plan ? { change: false, reason: "今と同じ" } : { change: true, plan };
}
