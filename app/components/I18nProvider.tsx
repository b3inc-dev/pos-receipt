/**
 * 管理画面の言葉（app/utils/i18n.ts）を画面で使うための入れ物。
 * サーバーは URL の locale → cookie で決め、ブラウザでは App Bridge の shopify.config.locale（スタッフの言語）に合わせる。
 * 分かった言語は cookie に残し、locale が来ない画面の移動・読み込み直しでも同じ言語で出す（⑤）。
 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  createTranslator,
  DEFAULT_LOCALE,
  LOCALE_COOKIE,
  resolveLocale,
  type AppLocale,
  type Translate,
} from "../utils/i18n";

type I18nValue = { locale: AppLocale; t: Translate };

const I18nContext = createContext<I18nValue>({ locale: DEFAULT_LOCALE, t: createTranslator(DEFAULT_LOCALE) });

export function I18nProvider({ initialLocale, children }: { initialLocale: AppLocale; children: ReactNode }) {
  const [locale, setLocale] = useState<AppLocale>(initialLocale);
  useEffect(() => {
    const fromAppBridge = (globalThis as { shopify?: { config?: { locale?: string } } }).shopify?.config?.locale;
    const next = fromAppBridge ? resolveLocale(fromAppBridge) : initialLocale;
    setLocale(next);
    try {
      // 埋め込み（別ドメインの iframe）でも残るよう SameSite=None・Secure・Partitioned。残らない環境では毎回 App Bridge に合わせる
      document.cookie = `${LOCALE_COOKIE}=${next}; Path=/; Max-Age=31536000; SameSite=None; Secure; Partitioned`;
    } catch {
      /* cookie が使えない環境 */
    }
  }, [initialLocale]);
  const value = useMemo(() => ({ locale, t: createTranslator(locale) }), [locale]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/** 画面の言葉を出す関数 t と、今の言語 */
export function useI18n(): I18nValue {
  return useContext(I18nContext);
}
