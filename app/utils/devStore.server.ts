/**
 * 開発ストアかどうか（Shopify の shop.plan.partnerDevelopment）
 *
 * T さんの決定（2026-11-22）: 一般設定の「デバッグモード」「診断パネル」「詳細計算ログ」
 * 「プラン（表示用）」「有効機能 JSON（表示用）」の欄と、システム診断（店舗設定・ホームの枠と
 * /app/diagnostics の画面）は開発ストアだけに出し、客先の店（Ciara を含む）には出さない。
 *
 * - 店の名前はコードに書かない。Shopify が返す partnerDevelopment だけで決める
 *   （line-crm #44・Shop Point と同じ読み方）。
 * - 自社用（APP_DISTRIBUTION=inhouse）や CUSTOM_APP_STORE_IDS は、本番の Ciara も入るので使わない
 *   （planFeatures.server.ts の getFullAccess とは目的が違う）。
 * - 読めない・失敗した・true でないときは「開発ストアではない」として出さない。
 */

export const DEV_STORE_PLAN_QUERY = `#graphql
  query DevStorePlan { shop { plan { partnerDevelopment } } }
`;

type AdminGraphql = { graphql: (query: string) => Promise<Response> };

/** 開発ストアのときだけ true。失敗・読めないときは false。 */
export async function isDevelopmentStore(admin: AdminGraphql): Promise<boolean> {
  return (await developmentStoreState(admin)) === "yes";
}

/**
 * 開発ストアかを「はい・いいえ・分からない」で返す。読めない・失敗したときは "unknown"。
 * 分からないときに止めたい所（課金の通知など）で使う。
 */
export async function developmentStoreState(admin: AdminGraphql): Promise<"yes" | "no" | "unknown"> {
  try {
    const res = await admin.graphql(DEV_STORE_PLAN_QUERY);
    const json = (await res.json()) as {
      errors?: unknown;
      data?: { shop?: { plan?: { partnerDevelopment?: unknown } | null } | null } | null;
    };
    // 応答に errors があるときは、data が一部あっても「分からない」にする（#186 見直し P3）
    if (Array.isArray(json?.errors) ? json.errors.length > 0 : json?.errors != null) return "unknown";
    const plan = json?.data?.shop?.plan;
    if (plan?.partnerDevelopment === true) return "yes";
    if (plan?.partnerDevelopment === false) return "no";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * 開発ストアだけに出す一般設定の欄。
 * 2026-11-22 追記（T さんの決定）: 「プラン（表示用）」「有効機能 JSON（表示用）」も開発ストアだけ。
 */
export const DEV_ONLY_GENERAL_SETTING_KEYS = [
  "debugModeEnabled",
  "diagnosticsPanelEnabled",
  "verboseCalcLogEnabled",
  "currentPlanCode",
  "enabledFeaturesJson",
] as const;

export type DevOnlyGeneralSettingKey = (typeof DEV_ONLY_GENERAL_SETTING_KEYS)[number];

/**
 * 開発ストアだけの画面（/app/diagnostics など）の入口で使う。開発ストアでなければ 404 を投げる。
 * 読めない・失敗したときも 404（出さない側に倒す）。
 */
export async function requireDevelopmentStore(admin: AdminGraphql): Promise<void> {
  if (!(await isDevelopmentStore(admin))) {
    throw new Response("Not Found", { status: 404 });
  }
}

/**
 * 開発ストアでない店から保存が来たときは、開発ストアだけの欄を保存済みの値のままにする
 * （画面に出していない欄を、送られてきた値で書きかえない）。
 */
export function keepDevOnlySettings<T extends Record<DevOnlyGeneralSettingKey, unknown>>(
  next: T,
  saved: T,
  isDevStore: boolean
): T {
  if (isDevStore) return next;
  const result: T = { ...next };
  for (const key of DEV_ONLY_GENERAL_SETTING_KEYS) {
    result[key] = saved[key];
  }
  return result;
}
