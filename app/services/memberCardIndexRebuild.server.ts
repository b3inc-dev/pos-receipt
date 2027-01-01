/**
 * 会員証の表の夜中の作り直し（T さんの決定 2026-12-29：毎日 4:00・日本時間）。
 * 精算の無い時間に全件を見て表を作り直し、DB に残す。朝、タグの無い人が来ても全件を読み直さない。
 * 対象は会員証を使っている店（LINE とのつなぎ込みが済んだ自社用の店と、表を残している店）。
 * 精算・売上の読み込みが動けば、ページの合間で待つ。
 *
 * 起動したとき、DB に表が無い店はすぐ作り始める（#199 見直し P2②。出した直後に表が空で、
 * 最初にタグの無い人が来たときに全件読みが始まり、終わるまで 503 が続いた。1/1 は 9:09〜11:15）。
 */
import { createCiaraSyncScheduler } from "./ciaraSyncScheduler.server";
import {
  failedRebuildOutcomes,
  memberCardConfigured,
  memberCardIndexPersistEnabled,
  MEMBER_CARD_INDEX_REBUILD_RUN_KEY,
  type MemberCardIndexRebuildRun,
} from "../utils/memberCardIndexRun";

/** 自社用か（planFeatures.server の isInhouseMode と同じ。DB を読み込まないようここで見る） */
function isInhouse(): boolean {
  return (process.env.APP_DISTRIBUTION ?? "").trim().toLowerCase() === "inhouse";
}

export const MEMBER_CARD_INDEX_REBUILD_QUEUE = "member-card-index-rebuild";
/** 毎日 4:00（Asia/Tokyo） */
export const MEMBER_CARD_INDEX_REBUILD_CRON = "0 4 * * *";
/** 起動してから作り始めるまでの間（起動直後の読み込みと重ねない） */
export const MEMBER_CARD_STARTUP_WARM_DELAY_MS = 30_000;

/** 試験で差しかえる部分 */
export type MemberCardRebuildDeps = {
  listShops: () => Promise<string[]>;
  hasIndex: (shop: string) => Promise<boolean>;
  rebuild: (shop: string) => Promise<Array<{ field: string; outcome: string }>>;
  saveRun: (shop: string, run: MemberCardIndexRebuildRun) => Promise<void>;
  now?: () => Date;
};

async function defaultDeps(): Promise<MemberCardRebuildDeps> {
  const [{ unauthenticated }, store, { rebuildMemberCardLineIndex }, { default: prisma }, settings, plan] = await Promise.all([
    import("../shopify.server"),
    import("../lib/memberCardLineIndexStore.server"),
    import("../lib/customer.server"),
    import("../db.server"),
    import("../utils/appSettings.server"),
    import("../utils/planFeatures.server"),
  ]);
  return {
    listShops: () => store.memberCardShops({ inhouse: plan.isInhouseMode(), configured: memberCardConfigured() }),
    hasIndex: store.hasMemberCardIndex,
    rebuild: async (shop) => {
      const { admin } = await unauthenticated.admin(shop);
      return rebuildMemberCardLineIndex(admin, {
        shop,
        indexStore: store.prismaLineIndexStore,
        // 25 分以上かかることがあるので、途中で鍵を取り直す（12/22 の途中 401）
        freshAdmin: async () => (await unauthenticated.admin(shop)).admin,
      });
    },
    saveRun: async (shop, run) => {
      const row = await prisma.shop.findFirst({ where: { shopDomain: shop }, select: { id: true } });
      if (row) await settings.setAppSetting(row.id, MEMBER_CARD_INDEX_REBUILD_RUN_KEY, run);
    },
  };
}

/**
 * 店ごとに作り直す。うまくいかなかったら、記録に [ALERT] を付けて出し、会員証の管理画面に出す結果を残す（#199 見直し P2③）。
 * onlyMissing: 起動したとき。DB に表がある店は飛ばす（表は最初の問い合わせで DB から読む）。
 */
export async function runMemberCardIndexRebuild(
  { trigger = "nightly", onlyMissing = false }: { trigger?: MemberCardIndexRebuildRun["trigger"]; onlyMissing?: boolean } = {},
  deps?: MemberCardRebuildDeps
): Promise<void> {
  const d = deps ?? (await defaultDeps());
  const now = d.now ?? (() => new Date());
  const shops = await d.listShops();
  for (const shop of shops) {
    const started = now().getTime();
    let run: MemberCardIndexRebuildRun;
    try {
      if (onlyMissing && (await d.hasIndex(shop))) {
        console.log(`[member-card-index-rebuild] shop=${shop} ${trigger}: index already in DB. Skip.`);
        continue;
      }
      const results = await d.rebuild(shop);
      const detail = results.map((r) => `${r.field}: ${r.outcome}`).join(", ");
      const failed = failedRebuildOutcomes(results);
      const seconds = Math.round((now().getTime() - started) / 1000);
      if (failed.length > 0) {
        console.error(`[ALERT] [member-card-index-rebuild] shop=${shop} ${trigger} failed:`, detail, `${seconds}s`);
      } else {
        console.log(`[member-card-index-rebuild] shop=${shop} ${trigger}`, detail, `${seconds}s`);
      }
      run = { at: now().toISOString(), ok: failed.length === 0, trigger, detail };
    } catch (e) {
      console.error(`[ALERT] [member-card-index-rebuild] shop=${shop} ${trigger} failed`, e);
      run = { at: now().toISOString(), ok: false, trigger, detail: e instanceof Error ? e.message : String(e) };
    }
    await d.saveRun(shop, run).catch((e) => console.warn(`[member-card-index-rebuild] shop=${shop} could not save run`, e));
  }
}

const scheduler = createCiaraSyncScheduler({
  tag: "member-card-index-rebuild",
  queue: MEMBER_CARD_INDEX_REBUILD_QUEUE,
  cron: MEMBER_CARD_INDEX_REBUILD_CRON,
  // 会員証は自社用だけ。公開用では 4:00 の仕組みを立てない（#199 見直し P3③）
  ready: () => Boolean(process.env.DATABASE_URL?.trim()) && memberCardIndexPersistEnabled() && isInhouse(),
  work: () => runMemberCardIndexRebuild({ trigger: "nightly" }),
  // 全件を見るのに 30 分〜2 時間ほどかかる（12/27 は 28 分、1/1 の朝は精算を待って 2 時間）。pg-boss の既定（15 分）で打ち切られないよう長めにする
  queueOptions: { expireInSeconds: 3 * 60 * 60 },
});

let startupWarm: ReturnType<typeof setTimeout> | null = null;

/** 夜中の作り直しを始め、DB に表が無い店の表を作り始める（サーバーが動き出したとき） */
export function ensureMemberCardIndexRebuildScheduler() {
  if (memberCardIndexPersistEnabled() && isInhouse() && process.env.DATABASE_URL?.trim() && !startupWarm) {
    startupWarm = setTimeout(() => {
      void runMemberCardIndexRebuild({ trigger: "startup", onlyMissing: true }).catch((e) =>
        console.error("[ALERT] [member-card-index-rebuild] startup failed", e)
      );
    }, MEMBER_CARD_STARTUP_WARM_DELAY_MS);
    startupWarm.unref?.();
  }
  return scheduler.ensure();
}
