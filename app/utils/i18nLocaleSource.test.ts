import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { nextLocale } from "../components/I18nProvider";
import { localeFromUrlParam } from "./i18n";

describe("管理画面の言語は URL の locale だけで決める（#193 見直し）", () => {
  it("URL に locale があるときだけ、その言語にする", () => {
    assert.equal(localeFromUrlParam("https://x.test/app?locale=ja"), "ja");
    assert.equal(localeFromUrlParam("https://x.test/app?locale=en-US"), "en");
    assert.equal(localeFromUrlParam("https://x.test/app?locale=fr"), "en");
    assert.equal(localeFromUrlParam("https://x.test/app"), null);
    assert.equal(localeFromUrlParam("https://x.test/app?locale="), null);
    assert.equal(localeFromUrlParam("not a url"), null);
  });
  it("URL に locale が無い画面の移動では、前の画面の言語のまま（⑤）", () => {
    assert.equal(nextLocale("en", null), "en");
    assert.equal(nextLocale("ja", null), "ja");
    assert.equal(nextLocale("en", "ja"), "ja");
  });
  it("App Bridge の言語や cookie では変えない（既定の en-US で日本語のスタッフが英語にならない）", () => {
    const provider = readFileSync(new URL("../components/I18nProvider.tsx", import.meta.url), "utf8");
    const code = provider.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(code, /shopify\??\.config/);
    assert.doesNotMatch(code, /document\.cookie/);
    const app = readFileSync(new URL("../routes/app.tsx", import.meta.url), "utf8");
    assert.match(app, /localeFromUrlParam\(request\.url\)/);
    assert.doesNotMatch(app, /localeFromRequest\(/);
  });
});
