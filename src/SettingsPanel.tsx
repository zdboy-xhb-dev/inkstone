import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react';
import { AlertCircle, Check, ChevronRight, Download, FileText, Hash, Image, LoaderCircle, Palette, RotateCcw, Search, Settings2, TextCursor, X } from 'lucide-react';
import { THEME_OPTIONS, UI_LANGUAGE_OPTIONS, type PreferenceOption, type Preferences, type PreferenceSection } from './preferences';
import { useI18n } from './i18n';
import { keepTabInDialog } from './dialog-focus';
import './settings-panel.css';

type Props = {
  preferences: Preferences;
  onChange: (patch: Partial<Preferences>) => void;
  onClose: () => void;
  onReset: () => void;
  status: 'saving' | 'saved' | 'error';
  error?: string;
  initialSection?: PreferenceSection;
};
type Field = {
  key: keyof Preferences;
  labelKey: string;
  detailKey: string;
  kind: 'toggle' | 'select' | 'number' | 'text';
  group: string;
  options?: readonly PreferenceOption[];
  min?: number;
  max?: number;
  step?: number;
  unitKey?: string;
  factor?: number;
  disabled?: (preferences: Preferences) => boolean;
};
type Section = { id: PreferenceSection; labelKey: string; icon: typeof FileText; fields: Field[]; noteKey?: string };

const option = (group: string, value: string | number): PreferenceOption => ({ value, labelKey: `settings.option.${group}.${value}` });
const field = (key: keyof Preferences, kind: Field['kind'], group: string, extra: Partial<Field> = {}): Field => ({
  key, kind, group, labelKey: `settings.field.${key}.label`, detailKey: `settings.field.${key}.detail`, ...extra,
});

const SECTIONS: Section[] = [
  {
    id: 'files', labelKey: 'settings.section.files', icon: FileText,
    fields: [
      field('autoSave', 'toggle', 'settings.group.save'),
      field('autoSaveDelay', 'number', 'settings.group.save', { min: 1, max: 60, step: 0.1, unitKey: 'settings.unit.seconds', factor: 1000, disabled: p => !p.autoSave }),
      field('saveOnSwitch', 'toggle', 'settings.group.save'),
      field('lineEnding', 'select', 'settings.group.save', { options: ['preserve', 'lf', 'crlf'].map(value => option('lineEnding', value)) }),
      field('restoreLastFile', 'toggle', 'settings.group.browse'),
      field('rememberRecent', 'toggle', 'settings.group.browse'),
      field('showHiddenFiles', 'toggle', 'settings.group.browse'),
    ],
  },
  {
    id: 'editor', labelKey: 'settings.section.editor', icon: TextCursor,
    fields: [
      field('arrowScrollStep', 'number', 'settings.group.reading', { min: 16, max: 240, step: 8, unitKey: 'settings.unit.pxPerStep' }),
      field('typewriter', 'toggle', 'settings.group.writing'),
      field('spellcheck', 'toggle', 'settings.group.writing'),
      field('markdownShortcuts', 'toggle', 'settings.group.writing'),
      field('pasteMarkdown', 'toggle', 'settings.group.writing'),
      field('autoPairBrackets', 'toggle', 'settings.group.input'),
      field('autoPairQuotes', 'toggle', 'settings.group.input'),
      field('smartPunctuation', 'toggle', 'settings.group.input'),
      field('sourceLineNumbers', 'toggle', 'settings.group.source'),
      field('sourceWordWrap', 'toggle', 'settings.group.source'),
      field('sourceFontSize', 'number', 'settings.group.source', { min: 10, max: 24, step: 1, unitKey: 'settings.unit.px' }),
      field('tabSize', 'select', 'settings.group.source', { options: [2, 4, 8].map(value => option('tabSize', value)) }),
      field('copyMarkdownByDefault', 'toggle', 'settings.group.copy'),
      field('lineWiseCopyCut', 'toggle', 'settings.group.copy'),
    ],
  },
  {
    id: 'images', labelKey: 'settings.section.images', icon: Image,
    fields: [
      field('imageInsertAction', 'select', 'settings.group.insert', { options: ['embed', 'copy'].map(value => option('imageInsertAction', value)) }),
      field('imageFolder', 'text', 'settings.group.insert', { disabled: p => p.imageInsertAction !== 'copy' }),
      field('preferRelativeImages', 'toggle', 'settings.group.insert', { disabled: p => p.imageInsertAction !== 'copy' }),
    ],
    noteKey: 'settings.note.images',
  },
  {
    id: 'markdown', labelKey: 'settings.section.markdown', icon: Hash,
    fields: [
      field('highlightEnabled', 'toggle', 'settings.group.syntax'),
      field('superscriptEnabled', 'toggle', 'settings.group.syntax'),
      field('subscriptEnabled', 'toggle', 'settings.group.syntax'),
      field('markdownBullet', 'select', 'settings.group.output', { options: ['-', '*', '+'].map(value => option('markdownBullet', value)) }),
    ],
    noteKey: 'settings.note.markdown',
  },
  {
    id: 'export', labelKey: 'settings.section.export', icon: Download,
    fields: [
      field('exportPageSize', 'select', 'settings.group.pdf', { options: ['A4', 'A5', 'Letter'].map(value => option('exportPageSize', value)) }),
      field('exportLandscape', 'toggle', 'settings.group.pdf'),
      field('exportMargin', 'number', 'settings.group.pdf', { min: 0, max: 50, step: 1, unitKey: 'settings.unit.millimeters' }),
      field('exportFontSize', 'number', 'settings.group.content', { min: 8, max: 24, step: 1, unitKey: 'settings.unit.points' }),
      field('exportPrintBackground', 'toggle', 'settings.group.content'),
      field('exportIncludeTitle', 'toggle', 'settings.group.content'),
      field('exportOpenAfter', 'toggle', 'settings.group.content'),
    ],
  },
  {
    id: 'appearance', labelKey: 'settings.section.appearance', icon: Palette,
    fields: [
      field('theme', 'select', 'settings.group.theme', { options: THEME_OPTIONS }),
      field('fontFamily', 'select', 'settings.group.theme', { options: ['serif', 'sans', 'system'].map(value => option('fontFamily', value)) }),
      field('fontSize', 'number', 'settings.group.theme', { min: 12, max: 32, step: 1, unitKey: 'settings.unit.px' }),
      field('lineHeight', 'number', 'settings.group.theme', { min: 1.2, max: 2.6, step: 0.1, unitKey: 'settings.unit.times' }),
      field('contentWidth', 'number', 'settings.group.theme', { min: 480, max: 1200, step: 10, unitKey: 'settings.unit.px' }),
      field('codeFontFamily', 'select', 'settings.group.code', { options: ['Cascadia Code', 'Consolas', 'Courier New'].map(value => option('codeFontFamily', value)) }),
      field('codeFontSize', 'number', 'settings.group.code', { min: 10, max: 24, step: 1, unitKey: 'settings.unit.px' }),
      field('underlineLinks', 'toggle', 'settings.group.details'),
      field('headingAutoNumber', 'toggle', 'settings.group.details'),
      field('showToolbar', 'toggle', 'settings.group.interface'),
      field('showOutline', 'toggle', 'settings.group.interface'),
      field('showStatusBar', 'toggle', 'settings.group.interface'),
      field('showWordCount', 'toggle', 'settings.group.interface'),
      field('wordsPerMinute', 'number', 'settings.group.interface', { min: 100, max: 1500, step: 50, unitKey: 'settings.unit.words' }),
    ],
  },
  {
    id: 'general', labelKey: 'settings.section.general', icon: Settings2,
    fields: [
      field('uiLanguage', 'select', 'settings.group.language', { options: UI_LANGUAGE_OPTIONS }),
      field('autoHideMenuBar', 'toggle', 'settings.group.window'),
      field('alwaysOnTop', 'toggle', 'settings.group.window'),
    ],
    noteKey: 'settings.note.general',
  },
];

function imageFolderErrorKey(value: string): string | null {
  const normalized = value.trim().replace(/\\/g, '/');
  if (!normalized) return 'folderEmpty';
  if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized) || /[<>:"|?*\u0000-\u001f]/.test(normalized)) return 'folderRelative';
  if (normalized.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) return 'folderSegments';
  return null;
}

function NumberControl({ field, value, onCommit, disabled, id, descriptionId }: { field: Field; value: number; onCommit(value: number): void; disabled: boolean; id: string; descriptionId: string }) {
  const { t, formatNumber } = useI18n();
  const factor = field.factor || 1;
  const [text, setText] = useState(String(value / factor));
  const [error, setError] = useState<{ kind: 'integer' | 'number'; min: number; max: number } | null>(null);
  const editing = useRef(false);
  useEffect(() => { if (!editing.current) { setText(String(value / factor)); setError(null); } }, [value, factor]);
  const unit = field.unitKey ? t(field.unitKey) : '';
  const errorText = error ? t(error.kind === 'integer' ? 'settings.error.integer' : 'settings.error.number', {
    min: formatNumber(error.min), max: formatNumber(error.max), unit: unit ? ` ${unit}` : '',
  }) : '';
  const commit = () => {
    editing.current = false;
    const numeric = text.trim() ? Number(text) : NaN;
    if (!Number.isFinite(numeric) || numeric < field.min! || numeric > field.max! || (field.step! >= 1 && !Number.isInteger(numeric))) {
      setError({ kind: field.step! >= 1 ? 'integer' : 'number', min: field.min!, max: field.max! });
      return;
    }
    setError(null);
    const normalized = factor === 1000 ? Math.round(numeric * factor) : Math.round(numeric * 1000) / 1000;
    if (normalized !== value) onCommit(normalized);
  };
  return <div className="pref-control-stack">
    <div className={`pref-number-control ${error ? 'pref-control-error' : ''}`}><input id={id} type="number" inputMode="decimal" min={field.min} max={field.max} step={field.step} value={text} disabled={disabled} aria-describedby={`${descriptionId}${error ? ` ${id}-error` : ''}`} aria-invalid={Boolean(error)} onFocus={() => { editing.current = true; }} onChange={event => { setText(event.target.value); setError(null); }} onBlur={commit} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur(); } }} /><span>{unit}</span></div>
    {error && <span className="pref-field-error" id={`${id}-error`} role="alert">{errorText}</span>}
  </div>;
}

function FolderControl({ value, onCommit, disabled, id, descriptionId }: { value: string; onCommit(value: string): void; disabled: boolean; id: string; descriptionId: string }) {
  const { t } = useI18n();
  const [text, setText] = useState(value);
  const [errorKey, setErrorKey] = useState('');
  const editing = useRef(false);
  useEffect(() => { if (!editing.current) { setText(value); setErrorKey(''); } }, [value]);
  const commit = () => {
    editing.current = false;
    const validation = imageFolderErrorKey(text);
    if (validation) { setErrorKey(validation); return; }
    const normalized = text.trim().replace(/\\/g, '/');
    setText(normalized);
    setErrorKey('');
    if (normalized !== value) onCommit(normalized);
  };
  return <div className="pref-control-stack pref-folder-control"><input id={id} className={`pref-text-input ${errorKey ? 'pref-control-error' : ''}`} type="text" spellCheck={false} value={text} placeholder="assets/images" disabled={disabled} aria-describedby={`${descriptionId}${errorKey ? ` ${id}-error` : ''}`} aria-invalid={Boolean(errorKey)} onFocus={() => { editing.current = true; }} onChange={event => { setText(event.target.value); setErrorKey(''); }} onBlur={commit} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur(); } }} />{errorKey && <span className="pref-field-error" id={`${id}-error`} role="alert">{t(`settings.error.${errorKey}`)}</span>}</div>;
}

// Keep the popup in the modal's WebView, including when native picker windows
// cannot take focus. The trigger keeps DOM focus while the list is open.
function ChoiceControl({ field, value, disabled, id, descriptionId, onCommit }: {
  field: Field; value: string | number; disabled: boolean; id: string; descriptionId: string;
  onCommit(value: string | number): void;
}) {
  const { t } = useI18n();
  const options = field.options!;
  const selected = Math.max(0, options.findIndex(item => item.value === value));
  const [active, setActive] = useState<number | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const open = active !== null;
  const listId = id + '-list';

  useLayoutEffect(() => {
    if (!open) return;
    const button = trigger.current!;
    const popup = list.current!;
    const dialog = button.closest('dialog')!;
    function place() {
      const rect = button.getBoundingClientRect();
      const bounds = dialog.getBoundingClientRect();
      const viewport = button.closest('.pref-content')!.getBoundingClientRect();
      if (rect.bottom <= viewport.top || rect.top >= viewport.bottom) { setActive(null); return; }
      const below = bounds.bottom - rect.bottom - 10;
      const above = rect.top - bounds.top - 10;
      const up = below < popup.scrollHeight + 2 && above > below;
      Object.assign(popup.style, {
        width: rect.width + 'px', left: rect.left + 'px',
        maxHeight: Math.max(0, up ? above : below) + 'px',
        top: up ? 'auto' : rect.bottom + 4 + 'px',
        bottom: up ? window.innerHeight - rect.top + 4 + 'px' : 'auto',
      });
    }
    function dismiss(event: Event) {
      if (!button.parentElement?.contains(event.target as Node)) setActive(null);
    }
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    document.addEventListener('pointerdown', dismiss, true);
    return () => {
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
      document.removeEventListener('pointerdown', dismiss, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (active === null || !list.current) return;
    const popup = list.current;
    const option = popup.children[active] as HTMLElement;
    const bottom = option.offsetTop + option.offsetHeight;
    if (option.offsetTop < popup.scrollTop) popup.scrollTop = option.offsetTop;
    else if (bottom > popup.scrollTop + popup.clientHeight) popup.scrollTop = bottom - popup.clientHeight;
  }, [active]);

  function choose(index: number) {
    setActive(null);
    if (options[index].value !== value) onCommit(options[index].value);
  }

  return <div className="pref-select-wrap">
    <button type="button" ref={trigger} id={id} disabled={disabled} role="combobox"
      aria-expanded={open} aria-controls={open ? listId : undefined} aria-describedby={descriptionId}
      aria-activedescendant={open ? listId + '-' + active : undefined}
      onClick={() => setActive(open ? null : selected)} onBlur={() => setActive(null)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey) return;
        switch (event.key) {
          case 'Escape': if (!open) return; setActive(null); break;
          case 'Enter': case ' ': if (active === null) setActive(selected); else choose(active); break;
          case 'ArrowDown': setActive(active === null ? selected : Math.min(active + 1, options.length - 1)); break;
          case 'ArrowUp': setActive(active === null ? selected : Math.max(active - 1, 0)); break;
          case 'Home': setActive(0); break;
          case 'End': setActive(options.length - 1); break;
          default: return;
        }
        event.preventDefault();
        event.stopPropagation();
      }}>
      {t(options[selected].labelKey)}<ChevronRight aria-hidden="true" />
    </button>
    {open && <div ref={list} id={listId} role="listbox" aria-label={t(field.labelKey)}
      onMouseDown={event => event.preventDefault()}>
      {options.map((item, index) => <div key={item.value} id={listId + '-' + index}
        role="option" aria-selected={index === selected} data-value={item.value}
        className={active === index ? 'pref-active-option' : undefined}
        onClick={() => choose(index)}>
        {t(item.labelKey)}{index === selected && <Check aria-hidden="true" />}
      </div>)}
    </div>}
  </div>;
}

function PreferenceField({ field, preferences, onChange }: { field: Field; preferences: Preferences; onChange: Props['onChange'] }) {
  const { t } = useI18n();
  const id = useId();
  const descriptionId = `${id}-description`;
  const disabled = field.disabled?.(preferences) || false;
  const value = preferences[field.key];
  const patch = (next: string | number | boolean) => onChange({ [field.key]: next } as Partial<Preferences>);
  return <div className={`pref-setting-row ${disabled ? 'pref-setting-disabled' : ''} ${field.kind === 'toggle' ? 'pref-toggle-row' : ''}`} data-preference={field.key}>
    <div className="pref-setting-copy"><label htmlFor={id} className="pref-setting-label">{t(field.labelKey)}</label><p id={descriptionId}>{t(field.detailKey)}</p></div>
    {field.kind === 'toggle' && <label className="pref-toggle"><input id={id} type="checkbox" checked={Boolean(value)} disabled={disabled} aria-describedby={descriptionId} onChange={event => patch(event.target.checked)} /><span className="pref-toggle-track" aria-hidden="true"><span /></span></label>}
    {field.kind === 'select' && <ChoiceControl field={field} value={value as string | number} disabled={disabled} id={id} descriptionId={descriptionId} onCommit={patch} />}
    {field.kind === 'number' && <NumberControl field={field} value={Number(value)} disabled={disabled} id={id} descriptionId={descriptionId} onCommit={patch} />}
    {field.kind === 'text' && <FolderControl value={String(value)} disabled={disabled} id={id} descriptionId={descriptionId} onCommit={patch} />}
  </div>;
}

export function SettingsPanel({ preferences, onChange, onClose, onReset, status, error, initialSection = 'files' }: Props): JSX.Element {
  const { t, tAll, formatNumber, locale } = useI18n();
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [section, setSection] = useState<PreferenceSection>(initialSection);
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const matchesText = (text: string) => text.toLowerCase().includes(query);
  const searchable = (field: Field) => [
    ...tAll(field.labelKey), ...tAll(field.detailKey), ...tAll(field.group), field.key,
    ...(field.options ?? []).flatMap(item => tAll(item.labelKey)),
    ...(field.unitKey ? tAll(field.unitKey) : []),
  ].join(' ').toLowerCase();
  const noteMatches = (item: Section) => Boolean(item.noteKey && tAll(item.noteKey).some(matchesText));
  const visible = useMemo(() => SECTIONS.map(item => ({ ...item, fields: item.fields.filter(field => !query || searchable(field).includes(query)) }))
    .filter(item => query ? item.fields.length > 0 || noteMatches(item) : item.id === section), [query, section, locale, tAll]);
  const resultCount = visible.reduce((sum, item) => sum + item.fields.length + (query && noteMatches(item) ? 1 : 0), 0);
  useLayoutEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    const previousFocus = panel.ownerDocument.activeElement;
    panel.showModal();
    searchInput.current?.focus({ preventScroll: true });
    return () => {
      panel.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => { setSection(initialSection); }, [initialSection]);
  useEffect(() => { content.current?.scrollTo({ top: 0 }); }, [section, query]);
  function selectSection(value: PreferenceSection) { setSection(value); setSearch(''); }
  function closePanel() {
    // Commit a valid number/directory edit before Escape unmounts the dialog.
    // Mouse-driven closing already blurs first; keyboard cancellation does not.
    const focusedElement = document.activeElement as HTMLElement | null;
    if (focusedElement && dialog.current?.contains(focusedElement)) focusedElement.blur();
    onClose();
  }
  const active = SECTIONS.find(item => item.id === section)!;
  return <dialog ref={dialog} className="pref-dialog" aria-labelledby={titleId} onKeyDown={keepTabInDialog} onCancel={event => { event.preventDefault(); closePanel(); }}>
    <div className="pref-shell">
      <header className="pref-header"><div className="pref-header-title"><Settings2 aria-hidden="true" /><h1 id={titleId}>{t('settings.title')}</h1></div><button type="button" className="pref-icon-button" title={t('settings.closeHint')} aria-label={t('settings.close')} onClick={closePanel}><X aria-hidden="true" /></button></header>
      {status === 'error' && <div className="pref-save-error pref-persistent-error" role="alert"><AlertCircle /><div><strong>{t('settings.saveError.title')}</strong><p>{error || t('settings.saveError.body')}</p></div></div>}
      <div className="pref-body">
        <aside className="pref-sidebar" aria-label={t('settings.navigation')}>
          <div className="pref-search">
            <Search aria-hidden="true" />
            <input ref={searchInput} type="search" aria-label={t('settings.search.label')} placeholder={t('settings.search.placeholder')} value={search} onChange={event => setSearch(event.target.value)} />
            {search && <button type="button" title={t('settings.search.clearHint')} aria-label={t('settings.search.clear')} onClick={() => { setSearch(''); searchInput.current?.focus(); }}><X aria-hidden="true" /></button>}
          </div>
          <nav className="pref-navigation" aria-label={t('settings.sectionsLabel')}>
            {SECTIONS.map(item => <button type="button" key={item.id} className={`pref-navigation-item ${section === item.id && !query ? 'pref-navigation-active' : ''}`} aria-current={section === item.id && !query ? 'page' : undefined} onClick={() => selectSection(item.id)}>
              <item.icon aria-hidden="true" /><span>{t(item.labelKey)}</span>
              {section === item.id && !query && <ChevronRight className="pref-navigation-arrow" aria-hidden="true" />}
            </button>)}
          </nav>
        </aside>
        <div className="pref-content" ref={content}>
          <div className="pref-page-heading">
            <h2>{query ? t('settings.search.heading') : t(active.labelKey)}</h2>
            {query && <p role="status">{t(resultCount === 1 ? 'settings.search.summaryOne' : 'settings.search.summaryMany', { query: search.trim(), count: formatNumber(resultCount) })}</p>}
          </div>
          {!visible.length && <div className="pref-empty"><Search /><h3>{t('settings.search.emptyTitle')}</h3><p>{t('settings.search.emptyBody')}</p><button type="button" className="pref-text-button" onClick={() => setSearch('')}>{t('settings.search.emptyAction')}</button></div>}
          {visible.map(item => {
            const groups = Array.from(new Set(item.fields.map(field => field.group)));
            const itemCount = item.fields.length + (query && noteMatches(item) ? 1 : 0);
            return <section key={item.id} className="pref-section" aria-label={t('settings.sectionAria', { section: t(item.labelKey) })}>
              {query && <h3 className="pref-search-section-title"><item.icon />{t(item.labelKey)}<span>{t(itemCount === 1 ? 'settings.search.sectionCountOne' : 'settings.search.sectionCountMany', { count: formatNumber(itemCount) })}</span></h3>}
              {groups.map(group => <section className="pref-group" key={group} aria-label={t(group)}><h3 className="pref-group-title">{t(group)}</h3><div className="pref-group-fields">{item.fields.filter(field => field.group === group).map(field => <PreferenceField key={field.key} field={field} preferences={preferences} onChange={onChange} />)}</div></section>)}
              {item.noteKey && (!query || noteMatches(item)) && <div className="pref-information"><AlertCircle /><p>{t(item.noteKey)}</p></div>}
            </section>;
          })}
        </div>
      </div>
      <footer className="pref-footer"><button type="button" className="pref-reset-button" onClick={onReset}><RotateCcw />{t('settings.footer.reset')}</button><div className={`pref-save-status pref-save-${status}`} role="status" aria-live="polite">{status === 'saving' ? <LoaderCircle className="pref-loading" /> : status === 'error' ? <AlertCircle /> : <Check />}<span>{t(status === 'saving' ? 'settings.footer.saving' : status === 'error' ? 'settings.footer.error' : 'settings.footer.saved')}</span></div><button type="button" className="pref-done-button" onClick={closePanel}>{t('settings.footer.done')}<span>{t('settings.footer.esc')}</span></button></footer>
    </div>
  </dialog>;
}
