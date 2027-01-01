/**
 * 売上サマリーの日次の数え直しを、同じ店・同じ日でまとめる（orders/updated のキュー用）。
 *
 * 数え直しは Shopify から今の注文を読み直すので、その注文の自動の反映と返金計上店 gid を
 * 書き終えたあとに始まった数え直しが一度でも成功していれば、その注文のための数え直しは要らない。
 * 年末などで Webhook が多いと 1 件ずつ数え直してキューが何十時間も詰まるため（2026-12-31 Ciara）、
 * 「gid などを書き終えた時刻より後に始まって成功した数え直し」がある日は飛ばす（#204 見直し P1）。
 *
 * 返金計上店（pos.refund_aggregation_location_gid）の書き込みと会計前・返金前の自動の反映は
 * 注文ごとに要るので、ここでは飛ばさない（呼び出し側で毎回行う）。
 *
 * プロセスの中だけで覚える。再起動すると忘れるが、そのときは数え直すだけで数字は変わらない。
 */
export class SalesSummaryRecomputeCoalescer {
  private readonly lastSuccessStartedAt = new Map<string, number>();

  private key(shopId: string, date: string): string {
    return `${shopId}|${date}`;
  }

  /** 書き終えた時刻（syncedAt）のあとに始まった成功済みの数え直しが無い日だけ返す */
  datesNeedingRecompute(shopId: string, dates: string[], syncedAt: Date | null | undefined): string[] {
    const t = syncedAt instanceof Date ? syncedAt.getTime() : NaN;
    if (!Number.isFinite(t)) return [...dates];
    return dates.filter((d) => {
      const started = this.lastSuccessStartedAt.get(this.key(shopId, d));
      return started === undefined || started <= t;
    });
  }

  /** 数え直しが成功したら、始めた時刻で覚える（失敗したときは呼ばない） */
  markRecomputed(shopId: string, dates: string[], startedAt: Date): void {
    const s = startedAt.getTime();
    for (const d of dates) {
      const k = this.key(shopId, d);
      const prev = this.lastSuccessStartedAt.get(k);
      if (prev === undefined || s > prev) this.lastSuccessStartedAt.set(k, s);
    }
    // 古い日が溜まりすぎないよう、上限を超えたら古い順に捨てる
    if (this.lastSuccessStartedAt.size > 5000) {
      const drop = this.lastSuccessStartedAt.size - 4000;
      let i = 0;
      for (const k of this.lastSuccessStartedAt.keys()) {
        if (i++ >= drop) break;
        this.lastSuccessStartedAt.delete(k);
      }
    }
  }
}
