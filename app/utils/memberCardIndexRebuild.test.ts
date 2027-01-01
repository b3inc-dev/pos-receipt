/**
 * #199 見直し P2②③・P3②: 起動したときに表の無い店だけ作り始める・うまくいかなければ知らせる・止める環境変数。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runMemberCardIndexRebuild, type MemberCardRebuildDeps } from "../services/memberCardIndexRebuild.server";
import {
  failedRebuildOutcomes,
  memberCardConfigured,
  memberCardIndexPersistEnabled,
  memberCardRebuildNotice,
  type MemberCardIndexRebuildRun,
} from "./memberCardIndexRun";

function deps(over: Partial<MemberCardRebuildDeps> & { indexed?: string[] } = {}) {
  const rebuilt: string[] = [];
  const runs: Array<[string, MemberCardIndexRebuildRun]> = [];
  const d: MemberCardRebuildDeps = {
    listShops: async () => ["a.myshopify.com", "b.myshopify.com"],
    hasIndex: async (shop) => (over.indexed ?? []).includes(shop),
    rebuild: async (shop) => {
      rebuilt.push(shop);
      return [
        { field: "line_crm.line_user_id", outcome: "skipped (no_definition)" },
        { field: "socialplus.line", outcome: "built 3 ids" },
      ];
    },
    saveRun: async (shop, run) => {
      runs.push([shop, run]);
    },
    now: () => new Date("2027-01-01T19:00:00Z"),
    ...over,
  };
  return { d, rebuilt, runs };
}

describe("会員証の表づくり（起動したとき・夜中）", () => {
  it("起動したときは、DB に表が無い店だけ作り始める（#199 見直し P2②）", async () => {
    const { d, rebuilt, runs } = deps({ indexed: ["a.myshopify.com"] });
    await runMemberCardIndexRebuild({ trigger: "startup", onlyMissing: true }, d);
    assert.deepEqual(rebuilt, ["b.myshopify.com"]);
    assert.deepEqual(runs.map(([s, r]) => [s, r.ok, r.trigger]), [["b.myshopify.com", true, "startup"]]);
  });

  it("夜中は表がある店も全部作り直す", async () => {
    const { d, rebuilt } = deps({ indexed: ["a.myshopify.com"] });
    await runMemberCardIndexRebuild({ trigger: "nightly" }, d);
    assert.deepEqual(rebuilt, ["a.myshopify.com", "b.myshopify.com"]);
  });

  it("うまくいかなければ [ALERT] を記録に出し、失敗を残す。ほかの店は続ける（#199 見直し P2③）", async () => {
    const errors: unknown[][] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      const { d, runs } = deps({
        rebuild: async (shop) => {
          if (shop === "a.myshopify.com") throw new Error("401");
          return [{ field: "socialplus.line", outcome: "throttled" }];
        },
      });
      await runMemberCardIndexRebuild({ trigger: "nightly" }, d);
      assert.deepEqual(runs.map(([s, r]) => [s, r.ok]), [["a.myshopify.com", false], ["b.myshopify.com", false]]);
      assert.equal(errors.length, 2);
      assert.ok(errors.every((e) => String(e[0]).startsWith("[ALERT]")));
    } finally {
      console.error = orig;
    }
  });

  it("うまくいかなかった結果の見分け（定義を読めなかった unknown も失敗）", () => {
    assert.deepEqual(
      failedRebuildOutcomes([
        { field: "x", outcome: "built 1 ids" },
        { field: "x", outcome: "kept previous 5 ids (full scan returned 0)" },
        { field: "x", outcome: "skipped (no_definition)" },
        { field: "y", outcome: "skipped (unknown)" },
        { field: "y", outcome: "failed" },
        { field: "y", outcome: "throttled" },
      ]).map((r) => r.outcome),
      ["skipped (unknown)", "failed", "throttled"]
    );
  });

  it("会員証の画面に出す文（うまくいかなかったときだけ・日本時間）", () => {
    assert.equal(memberCardRebuildNotice(null), null);
    assert.equal(memberCardRebuildNotice({ at: "2027-01-01T19:00:00Z", ok: true, trigger: "nightly", detail: "" }), null);
    assert.equal(
      memberCardRebuildNotice({ at: "2027-01-01T19:05:00Z", ok: false, trigger: "nightly", detail: "failed" }),
      "1/2 04:05 の夜中の会員証の準備が、うまくいきませんでした。LINE から会員証を開いたときに、時間がかかったり「混雑しています」と出たりすることがあります。開発の担当の人に見てもらってください。"
    );
    assert.match(
      memberCardRebuildNotice({ at: "2027-01-01T12:30:00Z", ok: false, trigger: "startup", detail: "x" }) ?? "",
      /^1\/1 21:30 のサーバーを入れ直したあとの会員証の準備が、/
    );
  });

  it("止める環境変数 MEMBER_CARD_INDEX_PERSIST（既定は動かす。#199 見直し P3②）", () => {
    assert.equal(memberCardIndexPersistEnabled({}), true);
    assert.equal(memberCardIndexPersistEnabled({ MEMBER_CARD_INDEX_PERSIST: "on" }), true);
    for (const v of ["off", " OFF ", "false", "0", "no"]) {
      assert.equal(memberCardIndexPersistEnabled({ MEMBER_CARD_INDEX_PERSIST: v }), false, v);
    }
  });

  it("会員証が使える条件は、会員証の画面の「使えます」と同じ（LIFF ID・LINE チャネルの ID と Secret）", () => {
    assert.equal(memberCardConfigured({ LIFF_ID: "x", LINE_CHANNEL_ID: "1", LINE_CHANNEL_SECRET: "s" }), true);
    assert.equal(memberCardConfigured({ LIFF_ID: "x", LINE_CHANNEL_ID: "1" }), false);
  });
});
