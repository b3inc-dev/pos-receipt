/**
 * 会員証の表の夜中の作り直し（T さんの決定 2026-12-29：毎日 4:00・日本時間）。
 * 精算の無い時間に全件を見て表を作り直し、DB に残す。朝、タグの無い人が来ても全件を読み直さない。
 * 対象は表を残している店（会員証を使っている店）だけ。精算・売上の読み込みが動けば、ページの合間で待つ。
 */
import { createCiaraSyncScheduler } from "./ciaraSyncScheduler.server";

export const MEMBER_CARD_INDEX_REBUILD_QUEUE = "member-card-index-rebuild";
/** 毎日 4:00（Asia/Tokyo） */
export const MEMBER_CARD_INDEX_REBUILD_CRON = "0 4 * * *";

export async function runMemberCardIndexRebuild(): Promise<void> {
  const [{ unauthenticated }, store, { rebuildMemberCardLineIndex }] = await Promise.all([
    import("../shopify.server"),
    import("../lib/memberCardLineIndexStore.server"),
    import("../lib/customer.server"),
  ]);
  const shops = await store.shopsWithMemberCardIndex();
  for (const shop of shops) {
    const started = Date.now();
    try {
      const { admin } = await unauthenticated.admin(shop);
      const results = await rebuildMemberCardLineIndex(admin, {
        shop,
        indexStore: store.prismaLineIndexStore,
        // 25 分以上かかることがあるので、途中で鍵を取り直す（12/22 の途中 401）
        freshAdmin: async () => (await unauthenticated.admin(shop)).admin,
      });
      console.log(
        `[member-card-index-rebuild] shop=${shop}`,
        results.map((r) => `${r.field}: ${r.outcome}`).join(", "),
        `${Math.round((Date.now() - started) / 1000)}s`
      );
    } catch (e) {
      console.error(`[member-card-index-rebuild] shop=${shop} failed`, e);
    }
  }
}

const scheduler = createCiaraSyncScheduler({
  tag: "member-card-index-rebuild",
  queue: MEMBER_CARD_INDEX_REBUILD_QUEUE,
  cron: MEMBER_CARD_INDEX_REBUILD_CRON,
  ready: () => Boolean(process.env.DATABASE_URL?.trim()),
  work: runMemberCardIndexRebuild,
  // 全件を見るのに 30 分ほどかかる（12/27 は 28 分）。pg-boss の既定（15 分）で打ち切られないよう長めにする
  queueOptions: { expireInSeconds: 3 * 60 * 60 },
});

/** 夜中の作り直しを始める（サーバーが動き出したとき） */
export function ensureMemberCardIndexRebuildScheduler() {
  return scheduler.ensure();
}
