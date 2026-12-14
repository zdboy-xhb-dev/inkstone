import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from 'react';
import appEn from '../shared/locales/app.en.json';
import appZhCN from '../shared/locales/app.zh-CN.json';
import {
  DEFAULT_LOCALE,
  LOCALES,
  LOCALE_NAMES,
  SYSTEM_FALLBACK_LOCALE,
  UI_LANGUAGES,
  formatNumber,
  hasTranslation,
  normalizeLocale,
  registerCatalog,
  registerCatalogs,
  resolveLocale,
  translate,
  translateAll,
  type Catalog,
  type Locale,
  type TranslationParams,
  type UiLanguage,
} from './i18n-core';

export {
  DEFAULT_LOCALE,
  LOCALES,
  LOCALE_NAMES,
  SYSTEM_FALLBACK_LOCALE,
  UI_LANGUAGES,
  formatNumber,
  hasTranslation,
  normalizeLocale,
  registerCatalog,
  registerCatalogs,
  resolveLocale,
  translate,
  translateAll,
  type Catalog,
  type Locale,
  type TranslationParams,
  type UiLanguage,
};

// The App catalog is owned separately so App.tsx copy can grow without touching
// this provider. Its keys live under the `app.*` namespace.
registerCatalog('zh-CN', { app: appZhCN as Catalog });
registerCatalog('en', { app: appEn as Catalog });

export type I18nValue = {
  /** Resolved interface locale after applying the system-language preference. */
  locale: Locale;
  /** The stored preference value (`system`, `zh-CN`, or `en`). */
  language: string;
  /** OS language as reported by the Rust host or navigator, if known. */
  systemLanguage: string | null;
  /** Translate a dotted key in the active locale. */
  t: (key: string, params?: TranslationParams) => string;
  /** Translate a dotted key in a specific locale (used for cross-language search). */
  tFor: (locale: Locale, key: string, params?: TranslationParams) => string;
  /** All shipped translations for a key, used by cross-language settings search. */
  tAll: (key: string, params?: TranslationParams) => string[];
  /** Locale-aware number formatting for character counters and ranges. */
  formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
  /** Native display name for a locale (`简体中文` / `English`). */
  localeName: (locale: Locale) => string;
};

function createValue(locale: Locale, language: string, systemLanguage: string | null): I18nValue {
  return {
    locale,
    language,
    systemLanguage,
    t: (key, params) => translate(locale, key, params),
    tFor: (target, key, params) => translate(target, key, params),
    tAll: (key, params) => translateAll(key, params),
    formatNumber: (value, options) => formatNumber(locale, value, options),
    localeName: target => LOCALE_NAMES[target],
  };
}

function detectSystemLanguage(): string | null {
  try {
    return navigator.languages?.[0] || navigator.language || null;
  } catch {
    return null;
  }
}

// Components rendered outside the desktop provider (component tests, previews)
// keep the historic simplified-Chinese interface.
const I18nContext = createContext<I18nValue>(createValue(DEFAULT_LOCALE, 'zh-CN', null));

export function useI18n(): I18nValue {
  return useContext(I18nContext);
}

export type I18nProviderProps = {
  /** Resolved locale, for callers that already applied `resolveLocale`. */
  locale?: Locale;
  /** Stored `uiLanguage` preference. A missing value keeps the legacy zh-CN UI. */
  language?: string | null;
  /**
   * Canonical system language supplied by Rust (for example `zh-CN`).
   * Omit to use `navigator.languages` / `navigator.language`.
   */
  systemLanguage?: string | null;
  children: ReactNode;
};

export function I18nProvider({ locale: explicitLocale, language, systemLanguage, children }: I18nProviderProps) {
  const system = systemLanguage === undefined ? detectSystemLanguage() : systemLanguage;
  const locale = explicitLocale ?? resolveLocale(language, system);
  const value = useMemo(() => createValue(locale, language ?? locale, system ?? null), [locale, language, system]);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.lang = locale;
    root.dataset.locale = locale;
  }, [locale]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}
