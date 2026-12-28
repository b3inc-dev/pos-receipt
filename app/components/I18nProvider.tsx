/**
 * 管理画面の言葉（app/utils/i18n.ts）を画面で使うための入れ物。
 * 言語は埋め込みの URL の locale（スタッフの言語）だけで決める。URL に locale が無い画面の移動では、
 * 前の画面の言語をそのまま使う（⑤。ブラウザの中だけで保つ）。最初から分からなければ ja（①）。
 * App Bridge の shopify.config.locale では変えず、cookie にも書かない（#193 見直し:
 * App Bridge が既定の en-US を返すと、URL が ja でも日本語のスタッフのメニューが英語になるため）。
 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { createTranslator, DEFAULT_LOCALE, type AppLocale, type Translate } from "../utils/i18n";

type I18nValue = { locale: AppLocale; t: Translate };

const I18nContext = createContext<I18nValue>({ locale: DEFAULT_LOCALE, t: createTranslator(DEFAULT_LOCALE) });

/** URL の locale が来たときだけ言語を変え、来ないときは今の言語を保つ */
export function nextLocale(current: AppLocale, urlLocale: AppLocale | null): AppLocale {
  return urlLocale ?? current;
}

export function I18nProvider({ urlLocale, children }: { urlLocale: AppLocale | null; children: ReactNode }) {
  const [locale, setLocale] = useState<AppLocale>(urlLocale ?? DEFAULT_LOCALE);
  useEffect(() => {
    setLocale((current) => nextLocale(current, urlLocale));
  }, [urlLocale]);
  const value = useMemo(() => ({ locale, t: createTranslator(locale) }), [locale]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/** 画面の言葉を出す関数 t と、今の言語 */
export function useI18n(): I18nValue {
  return useContext(I18nContext);
}
