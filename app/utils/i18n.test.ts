import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTranslator, dictionaryKeys, localeFromRequestUrl, resolveLocale } from "./i18n";
import ja from "../i18n/ja.json";

describe("resolveLocale（スタッフの言語）", () => {
  it("ja / ja-JP は日本語、en / en-US は英語", () => {
    assert.equal(resolveLocale("ja"), "ja");
    assert.equal(resolveLocale("ja-JP"), "ja");
    assert.equal(resolveLocale("en"), "en");
    assert.equal(resolveLocale("en-US"), "en");
    assert.equal(resolveLocale("EN_gb"), "en");
  });
  it("無い・ほかの言語は日本語（今までの表示を変えない）", () => {
    assert.equal(resolveLocale(undefined), "ja");
    assert.equal(resolveLocale(""), "ja");
    assert.equal(resolveLocale("fr"), "ja");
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
        updatedAt: "{time} 更新",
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
  it("{name} を置きかえる。足りない {name} はそのまま", () => {
    assert.equal(tJa("common.updatedAt", { time: "10:05" }), "10:05 更新");
    assert.equal(tEn("common.updatedAt", { time: "10:05" }), "Updated 10:05");
    assert.equal(tJa("common.updatedAt"), "{time} 更新");
  });
  it("無いキーはキーそのもの", () => {
    assert.equal(tEn("nothing.here"), "nothing.here");
  });
});
