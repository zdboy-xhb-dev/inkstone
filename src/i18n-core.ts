import zhCN from '../shared/locales/ui.zh-CN.json';
import en from '../shared/locales/ui.en.json';

export type Locale = 'zh-CN' | 'en';
export type UiLanguage = 'system' | Locale;
export type Catalog = { [key: string]: string | Catalog };
export type TranslationParams = Record<string, string | number>;

export const LOCALES: readonly Locale[] = ['zh-CN', 'en'];
export const DEFAULT_LOCALE: Locale = 'zh-CN';
/** Unsupported system languages fall back to English per the product spec. */
export const SYSTEM_FALLBACK_LOCALE: Locale = 'en';
export const LOCALE_NAMES: Record<Locale, string> = { 'zh-CN': '简体中文', en: 'English' };
export const UI_LANGUAGES: readonly UiLanguage[] = ['system', 'zh-CN', 'en'];

const catalogs: Record<Locale, Catalog> = {
  'zh-CN': zhCN as Catalog,
  en: en as Catalog,
};

function isCatalog(value: unknown): value is Catalog {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeCatalog(target: Catalog, source: Catalog): void {
  for (const [key, value] of Object.entries(source)) {
    if (isCatalog(value)) {
      const current = target[key];
      if (isCatalog(current)) mergeCatalog(current, value);
      else target[key] = cloneCatalog(value);
    } else if (typeof value === 'string') {
      target[key] = value;
    }
  }
}

function cloneCatalog(catalog: Catalog): Catalog {
  return Object.fromEntries(Object.entries(catalog).map(([key, value]) => [key, isCatalog(value) ? cloneCatalog(value) : value]));
}

/**
 * Adds or overrides translations for a locale. The App catalog is registered
 * automatically under the `app.*` namespace; other callers can register extra
 * namespaces without touching the provider.
 */
export function registerCatalog(locale: Locale, catalog: Catalog): void {
  mergeCatalog(catalogs[locale], catalog);
}

export function registerCatalogs(catalogsByLocale: Partial<Record<Locale, Catalog>>): void {
  for (const locale of LOCALES) {
    const catalog = catalogsByLocale[locale];
    if (catalog) registerCatalog(locale, catalog);
  }
}

/**
 * Parses a BCP-47 style language tag. Chinese variants normalize to zh-CN and
 * English variants to en; every other language returns null.
 */
export function normalizeLocale(tag: string | null | undefined): Locale | null {
  if (typeof tag !== 'string') return null;
  const normalized = tag.trim().replace(/_/g, '-').toLowerCase();
  if (!normalized) return null;
  if (normalized === 'zh' || normalized.startsWith('zh-')) return 'zh-CN';
  if (normalized === 'en' || normalized.startsWith('en-')) return 'en';
  return null;
}

/**
 * Resolves the stored preference against the OS language reported by the Rust
 * host (or navigator.language). Explicit zh-CN/en wins; `system` follows the
 * system and unsupported systems fall back to English. A missing value is a
 * legacy profile and keeps simplified Chinese, per the migration contract.
 */
export function resolveLocale(language?: string | null, systemLanguage?: string | null): Locale {
  if (language === 'zh-CN' || language === 'en') return language;
  if (language === 'system') return normalizeLocale(systemLanguage) ?? SYSTEM_FALLBACK_LOCALE;
  return normalizeLocale(language) ?? DEFAULT_LOCALE;
}

function lookup(catalog: Catalog, key: string): string | undefined {
  let node: string | Catalog | undefined = catalog;
  for (const segment of key.split('.')) {
    if (!isCatalog(node)) return undefined;
    node = node[segment];
  }
  return typeof node === 'string' ? node : undefined;
}

function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => Object.hasOwn(params, name) ? String(params[name]) : match);
}

/** Looks up a dotted key in the active locale, then the other locale, then returns the key. */
export function translate(locale: Locale, key: string, params?: TranslationParams): string {
  const order: Locale[] = locale === 'zh-CN' ? ['zh-CN', 'en'] : ['en', 'zh-CN'];
  for (const candidate of order) {
    const value = lookup(catalogs[candidate], key);
    if (value !== undefined) return interpolate(value, params);
  }
  return key;
}

export function hasTranslation(locale: Locale, key: string): boolean {
  return lookup(catalogs[locale], key) !== undefined;
}

/**
 * Every available translation for a key, used by settings search so a query
 * matches both the active interface language and the other shipped language.
 */
export function translateAll(key: string, params?: TranslationParams): string[] {
  const values: string[] = [];
  for (const locale of LOCALES) {
    const value = lookup(catalogs[locale], key);
    if (value === undefined) continue;
    const text = interpolate(value, params);
    if (!values.includes(text)) values.push(text);
  }
  return values;
}

export function catalogKeyCount(locale: Locale): number {
  let count = 0;
  const visit = (node: Catalog) => {
    for (const value of Object.values(node)) {
      if (isCatalog(value)) visit(value);
      else count++;
    }
  };
  visit(catalogs[locale]);
  return count;
}

export function formatNumber(locale: Locale, value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale, options).format(value);
}
