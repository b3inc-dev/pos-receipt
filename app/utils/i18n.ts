/**
 * 管理画面の言葉の切り替え（T さんの決定 2026-12-27 8:12）
 *
 * - 管理画面はスタッフの言語（埋め込みアプリに Shopify が渡す locale）で自動。ボタンは作らない。
 * - 辞書は app/i18n/ja.json・en.json。新しいライブラリは入れない。
 * 全アプリ共通の決め方（とりまとめ 2026-12-27）:
 *   ① 言語が無い・空・読めない → ja ② ja・en 以外（fr など）→ en ③ 辞書に無いキー → 日本語
 *   ④ 差し込みは {{name}}（Shopify の locales と同じ） ⑤ 一度分かった言語は画面を移っても保つ（cookie）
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

/** 一度分かった言語を、画面を移っても保つための cookie の名前（⑤） */
export const LOCALE_COOKIE = "pos_receipt_locale";

/**
 * Shopify の locale（"ja", "ja-JP", "en-US", "fr" など）を、このアプリの言語にする。
 * 無い・空・読めない → ja（①）、ja・en 以外の言語 → en（②）。
 */
export function resolveLocale(raw: string | null | undefined): AppLocale {
  const base = String(raw ?? "").trim().toLowerCase().split(/[-_]/)[0];
  if (!/^[a-z]{2,3}$/.test(base)) return DEFAULT_LOCALE;
  return base === "ja" ? "ja" : "en";
}

/** cookie の文字列から、保っている言語を読む。無ければ null。 */
export function localeFromCookieHeader(cookieHeader: string | null | undefined): AppLocale | null {
  for (const part of String(cookieHeader ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === LOCALE_COOKIE) {
      let val: string;
      try {
        val = decodeURIComponent(v.join("=")).trim();
      } catch {
        // 壊れた cookie（%E3 だけなど）で画面全体をエラーにしない（#191 見直し P3）
        return null;
      }
      return val ? resolveLocale(val) : null;
    }
  }
  return null;
}

/** 言語の決め方: 埋め込みの URL の locale → 保っている cookie → ja */
export function localeFromRequest(url: string, cookieHeader?: string | null): AppLocale {
  let fromUrl: string | null = null;
  try {
    fromUrl = new URL(url).searchParams.get("locale");
  } catch {
    fromUrl = null;
  }
  if (fromUrl && fromUrl.trim()) return resolveLocale(fromUrl);
  return localeFromCookieHeader(cookieHeader) ?? DEFAULT_LOCALE;
}

/**
 * 埋め込みの URL に locale があるときだけ、その言語を返す（無ければ null）。
 * 管理画面はこれだけで決める。App Bridge の値や cookie では変えない（#193 見直し:
 * App Bridge が既定の en-US を返すと、日本語のスタッフのメニューが英語になるため）。
 */
export function localeFromUrlParam(url: string): AppLocale | null {
  let fromUrl: string | null = null;
  try {
    fromUrl = new URL(url).searchParams.get("locale");
  } catch {
    return null;
  }
  return fromUrl && fromUrl.trim() ? resolveLocale(fromUrl) : null;
}

/** 埋め込みアプリの URL の locale から言語を決める（cookie を見ない版） */
export function localeFromRequestUrl(url: string): AppLocale {
  return localeFromRequest(url, null);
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

/** {{name}} を vars で置きかえる（④）。vars に無い {{name}} はそのまま残す。 */
function interpolate(text: string, vars?: TranslateVars): string {
  if (!vars) return text;
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name: string) =>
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
