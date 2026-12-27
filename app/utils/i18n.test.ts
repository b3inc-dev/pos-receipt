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
