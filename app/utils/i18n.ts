/**
 * 管理画面の言葉の切り替え（T さんの決定 2026-12-27 8:12）
 *
 * - 管理画面はスタッフの言語（埋め込みアプリに Shopify が渡す locale）で自動。ボタンは作らない。
 * - 辞書は app/i18n/ja.json・en.json。新しいライブラリは入れない。
 * - 日本語が基準。英語に無いキーは日本語、どちらにも無いキーはキーそのものを出す。
 * - ja / en 以外の言語は、今は日本語（今までの表示を変えないため）。
 *
 * POS（POS UI extension の i18n）とテーマ（locales）は別の PR で同じキーの考え方にそろえる。
 */
import ja from "../i18n/ja.json";
import en from "../i18n/en.json";

export const SUPPORTED_LOCALES = ["ja", "en"] as const;
export type AppLocale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: AppLocale = "ja";

type Dict = { [key: string]: string | Dict };

const DICTIONARIES: Record<AppLocale, Dict> = { ja: ja as Dict, en: en as Dict };

/** Shopify の locale（"ja", "ja-JP", "en-US" など）を、このアプリの言語にする。分からなければ日本語。 */
export function resolveLocale(raw: string | null | undefined): AppLocale {
  const base = String(raw ?? "").trim().toLowerCase().split(/[-_]/)[0];
  return (SUPPORTED_LOCALES as readonly string[]).includes(base) ? (base as AppLocale) : DEFAULT_LOCALE;
}

/** 埋め込みアプリの URL の locale から言語を決める（無ければ日本語） */
export function localeFromRequestUrl(url: string): AppLocale {
  try {
    return resolveLocale(new URL(url).searchParams.get("locale"));
  } catch {
    return DEFAULT_LOCALE;
  }
}

function lookup(dict: Dict, key: string): string | undefined {
  let cur: string | Dict | undefined = dict;
  for (const part of key.split(".")) {
    if (cur == null || typeof cur === "string") return undefined;
    cur = cur[part];
  }
  return typeof cur === "string" ? cur : undefined;
}

export type TranslateVars = Record<string, string | number>;

/** {name} を vars で置きかえる。vars に無い {name} はそのまま残す。 */
function interpolate(text: string, vars?: TranslateVars): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (m, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : m,
  );
}

export type Translate = (key: string, vars?: TranslateVars) => string;

export function createTranslator(locale: AppLocale): Translate {
  const dict = DICTIONARIES[locale] ?? DICTIONARIES[DEFAULT_LOCALE];
  return (key, vars) => {
    const text = lookup(dict, key) ?? lookup(DICTIONARIES[DEFAULT_LOCALE], key) ?? key;
    return interpolate(text, vars);
  };
}

/** 辞書のキーの一覧（"common.loading" の形）。ja と en で同じキーがあるかの試験に使う。 */
export function dictionaryKeys(locale: AppLocale): string[] {
  const out: string[] = [];
  const walk = (d: Dict, prefix: string) => {
    for (const [k, v] of Object.entries(d)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (typeof v === "string") out.push(key);
      else walk(v, key);
    }
  };
  walk(DICTIONARIES[locale], "");
  return out.sort();
}
