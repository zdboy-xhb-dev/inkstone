import { isChineseLocale } from './chinese-locale';
import { startup as en } from '../shared/locales/app.en.json';
import { startup as zhCN } from '../shared/locales/app.zh-CN.json';
import { primeStartupPreview } from './startup-preview';
import { warmTargetRenderer } from './startup-surface-modules';
import { startupSurface } from './startup-surface';
import { installTauriBridge, readStartupSnapshot } from './tauri-bridge';
import { markStartupTrace, startupTraceEnabled } from './startup-trace';
import type { StartupSnapshot as StartupState } from './startup-surface-protocol';

performance.mark('inkstone:bootstrap-start');
const root = document.getElementById('root')!;
const html = document.documentElement;
const systemLanguage = navigator.languages?.[0] || navigator.language;
let locale = isChineseLocale(systemLanguage) ? 'zh-CN' : 'en';
let theme = html.dataset.theme;
if (theme !== 'light' && theme !== 'dark') {
  theme = 'light';
  try { if (localStorage.getItem('inkstone:theme') === 'dark') theme = 'dark'; } catch { /* The native snapshot will set the theme. */ }
}

function paintTheme(value: string) {
  html.dataset.theme = value;
  try { localStorage.setItem('inkstone:theme', value); } catch { /* The theme is still applied to this window. */ }
}

function showStartupError(error: unknown) {
  const strings = locale === 'zh-CN' ? zhCN : en;
  const screen = document.createElement('main');
  screen.className = 'inkstone-bootstrap';
  screen.setAttribute('role', 'alert');
  const message = document.createElement('p');
  message.textContent = `${strings.errorTitle} ${error instanceof Error ? error.message : String(error)}`;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = strings.retry;
  retry.addEventListener('click', () => window.location.reload());
  screen.append(message, retry);
  root.replaceChildren(screen);
  return screen;
}

paintTheme(theme);
html.lang = locale;

const readStartup = async (): Promise<StartupState | undefined> => {
  const pending = readStartupSnapshot().catch(error => {
    // The editor can recover using the ordinary preferences and workspace APIs.
    console.error('startup_state', error);
    return undefined;
  });
  const [startup] = await Promise.all([pending.then((snapshot: StartupState | undefined) => {
    const target = snapshot?.requests[0] ?? snapshot?.lastDocument;
    if (target && snapshot?.startupFlow?.surface !== 'native') warmTargetRenderer(target.name, target.previewEligible);
    const language = snapshot?.preferences.uiLanguage;
    if (language === 'en' || language === 'zh-CN') locale = language;
    else if (snapshot?.systemLanguage) locale = snapshot.systemLanguage;
    paintTheme(snapshot?.theme ?? theme);
    html.lang = locale;
    return snapshot;
  }), installTauriBridge()]);
  if (startup) primeStartupPreview(startup);
  window.inkstone?.shellPainted?.();
  return startup;
};

if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) markStartupTrace('app_entry_import_start');
const applicationPromise = import('./app-entry');
if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) {
  void applicationPromise.then(
    () => markStartupTrace('app_entry_import_end', { outcome: 'success' }),
    () => markStartupTrace('app_entry_import_end', { outcome: 'error' }),
  );
}
const [application, startup] = await Promise.allSettled([applicationPromise, readStartup()]);
try {
  if (startup.status === 'rejected') throw startup.reason;
  if (application.status === 'rejected') throw application.reason;
  performance.mark('inkstone:editor-bundle-ready');
  application.value.mountApp(root, startup.value);
} catch (error) {
  const target = showStartupError(error);
  const flow = startup.status === 'fulfilled' ? startup.value?.startupFlow : undefined;
  const recovery = startupSurface(window.inkstone ?? {}, flow, failure => console.error('window_ready', failure));
  void recovery.present({ stage: 'recovery', target });
}
