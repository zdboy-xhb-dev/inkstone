import defaults from '../shared/preferences.json';
export type Preferences = typeof defaults;
export const DEFAULT_PREFERENCES: Preferences = defaults;
export type PreferenceSection = 'files' | 'general' | 'appearance' | 'editor' | 'images' | 'markdown' | 'export';

export const THEME_VALUES = ['paper', 'github', 'newsprint', 'night', 'pixyll', 'whitey', 'system'] as const;
export type Theme = (typeof THEME_VALUES)[number];

export const UI_LANGUAGE_VALUES = ['system', 'zh-CN', 'en'] as const;
export type UiLanguage = (typeof UI_LANGUAGE_VALUES)[number];
export const DEFAULT_UI_LANGUAGE: UiLanguage = 'system';

export function isUiLanguage(value: unknown): value is UiLanguage {
  return (UI_LANGUAGE_VALUES as readonly unknown[]).includes(value);
}

export type PreferenceOption = { value: string | number; labelKey: string };

/** Theme choices; labels live in `themes.*` of the shared UI catalog. */
export const THEME_OPTIONS: readonly PreferenceOption[] = THEME_VALUES.map(value => ({ value, labelKey: `themes.${value}` }));

/** Interface language choices; labels live in `languages.*` of the shared UI catalog. */
export const UI_LANGUAGE_OPTIONS: readonly PreferenceOption[] = UI_LANGUAGE_VALUES.map(value => ({ value, labelKey: `languages.${value}` }));
