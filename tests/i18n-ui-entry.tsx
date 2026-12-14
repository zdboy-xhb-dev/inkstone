import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../src/i18n';
import { SettingsPanel } from '../src/SettingsPanel';
import { DEFAULT_PREFERENCES, type Preferences } from '../src/preferences';

type Language = 'zh-CN' | 'en';

function Harness() {
  const initial = new URLSearchParams(location.search).get('lang') === 'en' ? 'en' : 'zh-CN';
  const [language, setLanguageState] = useState<Language>(initial);
  const [preferences, setPreferences] = useState<Preferences>({ ...DEFAULT_PREFERENCES, uiLanguage: initial });
  const setLanguage = (next: Language) => {
    setLanguageState(next);
    setPreferences(current => ({ ...current, uiLanguage: next }));
  };
  const change = (patch: Partial<Preferences>) => {
    setPreferences(current => ({ ...current, ...patch }));
    if (patch.uiLanguage === 'en' || patch.uiLanguage === 'zh-CN') setLanguageState(patch.uiLanguage);
  };
  Object.assign(window, {
    setLanguage,
    harnessState: () => ({ language, uiLanguage: preferences.uiLanguage }),
  });
  return <I18nProvider locale={language}>
    <SettingsPanel preferences={preferences} onChange={change} onClose={() => {}} onReset={() => {}} status="saved" initialSection="general" />
  </I18nProvider>;
}

createRoot(document.getElementById('root')!).render(<Harness />);
