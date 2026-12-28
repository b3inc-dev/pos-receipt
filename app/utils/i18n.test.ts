import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createTranslator,
  dictionaryKeys,
  localeFromCookieHeader,
  localeFromRequest,
  localeFromRequestUrl,
  resolveLocale,
} from "./i18n";
import ja from "../i18n/ja.json";
import { ADMIN_NAV_ITEMS } from "./adminNav";
import { homePlanLabelKey } from "./homePlanLabel";

describe("resolveLocale（スタッフの言語）", () => {
  it("ja / ja-JP は日本語、en / en-US は英語", () => {
    assert.equal(resolveLocale("ja"), "ja");
    assert.equal(resolveLocale("ja-JP"), "ja");
    assert.equal(resolveLocale("en"), "en");
    assert.equal(resolveLocale("en-US"), "en");
    assert.equal(resolveLocale("EN_gb"), "en");
  });
  it("無い・空・読めないは日本語（①）", () => {
    assert.equal(resolveLocale(undefined), "ja");
    assert.equal(resolveLocale(""), "ja");
    assert.equal(resolveLocale("??"), "ja");
  });
  it("ja・en 以外の言語は英語（②）", () => {
    assert.equal(resolveLocale("fr"), "en");
    assert.equal(resolveLocale("zh-CN"), "en");
  });
  it("URL に locale が無ければ、保っている cookie の言語（⑤）", () => {
    assert.equal(localeFromRequest("https://x.test/app?shop=a", "a=1; pos_receipt_locale=en"), "en");
    assert.equal(localeFromRequest("https://x.test/app?shop=a&locale=ja", "pos_receipt_locale=en"), "ja");
    assert.equal(localeFromRequest("https://x.test/app?shop=a", "a=1"), "ja");
    assert.equal(localeFromCookieHeader("pos_receipt_locale="), null);
    assert.equal(localeFromCookieHeader("pos_receipt_locale=%E3"), null);
    assert.equal(localeFromRequest("https://x.test/app", "pos_receipt_locale=%E3"), "ja");
  });
  it("埋め込みの URL の locale を読む", () => {
    assert.equal(localeFromRequestUrl("https://x.test/app?shop=a&locale=en-US"), "en");
    assert.equal(localeFromRequestUrl("https://x.test/app?shop=a"), "ja");
    assert.equal(localeFromRequestUrl("not a url"), "ja");
  });
});

describe("辞書", () => {
  it("ja と en のキーがそろっている", () => {
    assert.deepEqual(dictionaryKeys("en"), dictionaryKeys("ja"));
  });
  it("日本語の表示を固定する（辞書に移しても 1 文字も変えない）", () => {
    // ja.json の中身そのものを固定する。日本語の言葉を変えるときは、この試験も一緒に変える
    assert.deepEqual(ja, {
      common: {
        loading: "読み込み中…",
        reload: "再読み込み",
        cancel: "キャンセル",
        save: "保存",
        back: "戻る",
        close: "閉じる",
        updatedAt: "{{time}} 更新",
      },
      nav: {
        home: "ホーム",
        receipts: "レシート",
        settlement: "精算",
        stores: "店舗",
        salesSummary: "売上サマリー",
        budget: "予算",
        system: "システム",
      },
      home: {
        plan: {
          heading: "現在のプラン",
          inhouse: "自社用（無制限）",
          full: "全機能利用可能",
          pro: "Proプラン",
          unlimited: "アンリミテッド",
          lite: "Liteプラン",
          devStore: "開発ストア（全機能・テスト課金）",
          badgeInhouse: "自社用",
          badgePublic: "公開用",
          posHint: "精算・特殊返金・領収書などは POS アプリのタイルから利用できます。",
          upgradeHint: "プロプランにアップグレードすると売上サマリー・予算管理・入店数報告が利用できます。",
          upgrade: "プロプランにアップグレード",
          allFeatures: "全機能が利用可能です。",
        },
        settlement: {
          title: "精算・点検",
          description: "日付、ロケーション、金額を履歴で比較します。",
          history: "精算履歴を開く",
          adjustments: "調整履歴",
        },
        receipts: {
          title: "レシート",
          description: "販売・ギフト・領収書・精算／点検の基本設定とデザインを編集します。",
          design: "レシートのデザインを開く",
          printer: "プリンター・印字設定",
          history: "領収書履歴",
        },
        salesSummary: {
          title: "売上サマリー",
          description: "日次・月次の売上実績を確認します。",
          open: "売上サマリーを開く",
          settings: "サマリー設定",
          channels: "チャネル管理",
        },
        budget: {
          title: "予算",
          description: "店舗・販売チャネルの予算を登録・編集します。",
          store: "店舗予算",
          channel: "チャネル予算",
          settings: "予算設定",
        },
        stores: {
          title: "店舗一覧",
          description: "店舗ごとの機能・表示名・並び順を設定します。",
          open: "設定を開く",
          planDetail: "プラン詳細",
          toPro: "プロプランへ",
        },
        diagnostics: {
          title: "システム診断",
          description: "接続中のショップ情報、直近のアクティビティ、必須環境変数の設定状態を確認します。",
          open: "診断ページを開く",
        },
        privacy: {
          title: "プライバシー",
          descriptionSet: "プライバシーポリシーを確認できます。",
          descriptionUnset: "プライバシーポリシー URL が未設定です。一般設定で設定してください。",
          open: "プライバシーポリシーを開く",
          openGeneral: "一般設定を開く",
        },
      },
      plan: {
        title: "料金プラン",
        current: {
          title: "現在のプラン",
          description: "ご契約中のプランと次回更新日を確認できます。",
          label: "プラン",
          inhouse: "自社用のため料金はかかりません。すべての機能を使えます。",
          free: "この店は、すべての機能を無料で使えます。",
          devStore: "開発ストアのため、すべての機能を無料で使えます。プランを選ぶとテスト課金になり、請求はされません。",
          subscription: "{{name}}（{{status}}）- 次回更新: {{date}}",
          none: "有効なサブスクリプションがありません。下記からプランを選択してください。",
        },
        pricing: {
          title: "料金プラン",
          descriptionUsage: "Lite は{{lite}}ロケーションまで、Pro は{{pro}}ロケーションまで。追加ロケーションは1件あたり ${{price}}/月です。",
          descriptionFlat: "月額の定額です。{{trial}}Shopify の請求にまとめてお支払いいただきます。",
        },
        trial: {
          full: "はじめの {{days}} 日間は無料です。",
          left: "無料期間は残り {{days}} 日です（プランを変えても日数は戻りません）。",
          ended: "無料期間は終わっています。",
        },
        card: {
          priceSummary: "${{amount}}/月",
          priceDetail: "{{note}}（${{amount}}）",
          proSummary: "全機能（売上サマリー・入店数報告・予算管理 含む）",
        listSeparator: "・",
          current: "現在のプラン",
          using: "このプランを利用中です。",
          upgradePro: "Proプランにアップグレード",
          choose: "このプランを選択する",
        },
        extra: {
          before: "プラン上限を超えるロケーションは1件あたり ",
          price: "${{price}}",
          after: "/月 の追加料金です。",
        },
        locationGuide: "ロケーション数の目安は Lite {{lite}} / Pro {{pro}} です。",
        features: {
          lite: "Lite プランで利用可能な機能",
          pro: "Pro プランで利用可能な機能",
          proBadge: "Pro",
        },
      },
    });
  });
});

describe("createTranslator", () => {
  const tJa = createTranslator("ja");
  const tEn = createTranslator("en");
  it("言語ごとに出す", () => {
    assert.equal(tJa("common.cancel"), "キャンセル");
    assert.equal(tEn("common.cancel"), "Cancel");
  });
  it("{{name}} を置きかえる（④）。足りない {{name}} はそのまま", () => {
    assert.equal(tJa("common.updatedAt", { time: "10:05" }), "10:05 更新");
    assert.equal(tEn("common.updatedAt", { time: "10:05" }), "Updated 10:05");
    assert.equal(tJa("common.updatedAt"), "{{time}} 更新");
  });
  it("無いキーはキーそのもの", () => {
    assert.equal(tEn("nothing.here"), "nothing.here");
  });
});

describe("メニュー（言葉の切り替え ②）", () => {
  it("日本語のメニューは辞書に移す前と 1 文字も変わらない（並びも同じ）", () => {
    const t = createTranslator("ja");
    assert.deepEqual(
      ADMIN_NAV_ITEMS.map((i) => [i.path, t(i.labelKey)]),
      [
        ["/app", "ホーム"],
        ["/app/receipt-layouts", "レシート"],
        ["/app/settlement-settings", "精算"],
        ["/app/settings", "店舗"],
        ["/app/sales-summary", "売上サマリー"],
        ["/app/budget-management", "予算"],
        ["/app/general-settings", "システム"],
      ],
    );
  });
  it("英語のメニューはキーのまま出ない", () => {
    const t = createTranslator("en");
    for (const i of ADMIN_NAV_ITEMS) assert.notEqual(t(i.labelKey), i.labelKey);
  });
});

describe("ホームの「現在のプラン」（言葉の切り替え ②）", () => {
  const tja = createTranslator("ja");
  const label = (fullAccess: boolean, inhouse: boolean, planCode: string | null) =>
    tja(homePlanLabelKey({ fullAccess, inhouse, planCode }));
  it("移す前と同じ日本語になる", () => {
    assert.equal(label(true, true, null), "自社用（無制限）");
    assert.equal(label(true, false, "lite"), "全機能利用可能");
    assert.equal(label(false, true, "pro"), "自社用（無制限）");
    assert.equal(label(false, false, "pro"), "Proプラン");
    assert.equal(label(false, false, "unlimited"), "アンリミテッド");
    assert.equal(label(false, false, "lite"), "Liteプラン");
    assert.equal(label(false, false, "standard"), "Liteプラン");
    assert.equal(label(false, false, null), "Liteプラン");
  });
  it("英語でもキーのまま出ない", () => {
    const ten = createTranslator("en");
    for (const k of ["home.plan.inhouse", "home.plan.full", "home.plan.pro", "home.plan.unlimited", "home.plan.lite"]) {
      assert.notEqual(ten(k), k);
    }
  });
});

describe("planLabel もホームと同じ辞書の名前を使う（#195 見直し P3）", () => {
  it("移す前と同じ日本語", async () => {
    const { planLabel } = await import("./planFeatures.server");
    const saved = process.env.APP_DISTRIBUTION;
    try {
      delete process.env.APP_DISTRIBUTION;
      assert.equal(planLabel("pro"), "Proプラン");
      assert.equal(planLabel("unlimited"), "アンリミテッド");
      assert.equal(planLabel("lite"), "Liteプラン");
      assert.equal(planLabel("standard"), "Liteプラン");
      assert.equal(planLabel(null), "Liteプラン");
      process.env.APP_DISTRIBUTION = "inhouse";
      assert.equal(planLabel("pro"), "自社用（無制限）");
    } finally {
      if (saved === undefined) delete process.env.APP_DISTRIBUTION;
      else process.env.APP_DISTRIBUTION = saved;
    }
  });
});

describe("プランの名前は辞書の 1 か所だけ（#195 見直し P3）", () => {
  // planFeatures.server.ts の BILLING_PLANS の name は Shopify の契約の名前なので対象にしない。
  // "…"・'…'・`…`・JSX の文のどれでも見つける（#196 見直し P3）。前後に言葉が続く別の文
  //（「Proプランにアップグレード」などのボタン）はプランの名前ではないので、その画面を移すときに辞書へ移す
  const NAMES = ["自社用（無制限）", "全機能利用可能", "Proプラン", "アンリミテッド", "Liteプラン", "開発ストア（全機能・テスト課金）"];
  const WORD = "[ぁ-んァ-ヶー一-龥A-Za-z0-9]";
  const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  it("画面・API にプランの名前を直書きしない", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const files = ["app/routes", "app/components"].flatMap((dir) =>
      readdirSync(dir).filter((f) => /\.tsx?$/.test(f)).map((f) => `${dir}/${f}`),
    );
    for (const f of files) {
      const src = stripComments(readFileSync(f, "utf8"));
      for (const name of NAMES) {
        const re = new RegExp(`(?<!${WORD})${name.replace(/[()（）]/g, "\\$&")}(?!${WORD})`);
        assert.ok(!re.test(src), `${f} に「${name}」の直書き`);
      }
    }
  });
  it("見張りは JSX の文や '…'・`…` でも見つける", () => {
    const name = "Liteプラン";
    const re = new RegExp(`(?<!${WORD})${name}(?!${WORD})`);
    for (const src of ["<Badge>Liteプラン</Badge>", "x = 'Liteプラン'", "x = `Liteプラン`", 'x = "Liteプラン"']) {
      assert.ok(re.test(src), src);
    }
    assert.ok(!re.test("<Button>Liteプランにする</Button>"));
  });
});

describe("辞書に移した画面に日本語の直書きが残らない（#195 見直し P3）", () => {
  // かな・カナ・漢字に加え、・ー々（）「」も日本語の直書きとして見つける（#197 見直し P3）
  const JP = /[ぁ-んァ-ヶー一-龥・々（）「」]/;
  const stripComments = (src: string) =>
    src.replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  it("ホームとプランの画面の部品（loader・action を除く）", async () => {
    const { readFileSync } = await import("node:fs");
    for (const [file, from] of [
      ["app/routes/app._index.tsx", "export default function AppIndex"],
      ["app/routes/app.plan.tsx", "export default function PlanPage"],
    ] as const) {
      const src = readFileSync(file, "utf8");
      const at = src.indexOf(from);
      assert.ok(at > 0, `${file} に ${from} が無い`);
      const ui = stripComments(src.slice(at));
      const hit = ui.split("\n").find((line) => JP.test(line));
      assert.equal(hit, undefined, `${file} に日本語の直書き: ${hit}`);
    }
  });
});

describe("プランの画面の無料期間の文（言葉の切り替え ②-3）", () => {
  it("移す前と同じ日本語", async () => {
    const { trialText } = await import("./planTrialText");
    const t = createTranslator("ja");
    assert.equal(trialText(t, 14, null), "");
    assert.equal(trialText(t, 14, 14), "はじめの 14 日間は無料です。");
    assert.equal(trialText(t, 14, 20), "はじめの 14 日間は無料です。");
    assert.equal(trialText(t, 14, 3), "無料期間は残り 3 日です（プランを変えても日数は戻りません）。");
    assert.equal(trialText(t, 14, 0), "無料期間は終わっています。");
    assert.equal(
      t("plan.pricing.descriptionFlat", { trial: trialText(t, 14, 3) }),
      "月額の定額です。無料期間は残り 3 日です（プランを変えても日数は戻りません）。Shopify の請求にまとめてお支払いいただきます。",
    );
    assert.equal(t("plan.card.priceSummary", { amount: 9 }), "$9/月");
    assert.equal(t("plan.current.subscription", { name: "Pro", status: "ACTIVE", date: "2027-01-10" }), "Pro（ACTIVE）- 次回更新: 2027-01-10");
  });
});

describe("プランの画面の英語（#197 見直し P2）", () => {
  it("無料期間の残りが 1 日でも『1 days』にならない", () => {
    const en = createTranslator("en");
    const text = en("plan.trial.left", { days: 1 });
    assert.ok(!/\b1 days\b/.test(text), text);
  });
  it("機能の並べ方は日本語「・」、英語「, 」", () => {
    assert.equal(createTranslator("ja")("plan.card.listSeparator"), "・");
    assert.equal(createTranslator("en")("plan.card.listSeparator"), ", ");
  });
});
