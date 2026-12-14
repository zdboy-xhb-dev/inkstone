import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type CSSProperties } from 'react';
import { flushSync } from 'react-dom';
import brandMark from '../assets/inkstone-mark.svg';
import brandMarkReverse from '../assets/inkstone-mark-reverse.svg';
import type { Editor } from '@tiptap/react';
import type { SelectionBookmark } from '@tiptap/pm/state';
import type { Node as PMNode } from '@tiptap/pm/model';
import { appendAtBoundary, continuePrefix, type DocumentSegment, type SegmentReader } from './startup-surface-segments';
import { htmlRenderer, richRenderer, specialRenderer } from './startup-surface-modules';
import { readerNavigation } from './readerNavigation';
import { FileText, FolderOpen, Plus, Search, ChevronRight, ChevronDown, ArrowUp, ArrowDown, X, Save, Download, PanelLeft, Moon, Sun, Focus, BookOpen, Code2, RefreshCw, Folder, FilePlus2, Check, ArrowUpRight, ListTree, Link2, AlertCircle, Settings2 } from 'lucide-react';
import type { DocumentBodyProgress, DocumentData, DocumentPreview, DocumentViewMode, DocumentViewState, FsNode, MenuAction, OpenFileRequest, SettingsMenuAction, Workspace } from './types';
import type { RendererHost, StartupSnapshot as StartupState } from './startup-surface-protocol';
import { createPreviewAPI } from './demo';
import { takeStartupRead, usablePage } from './startup-preview';
import { physicalRect, startupSurface, tagFrame } from './startup-surface';
import type { NativeSource, NativeState } from './native-source';
import { markStartupFullCommit, markStartupTargetBody, startupTraceEnabled, updateStartupTraceDocument, type StartupTraceDocumentState } from './startup-trace';
import type { getHeadings } from './editor';
import { EditorPane } from './EditorPane';
import type { MermaidWorkspaceHandle } from './special-documents';
import type { PreparedMarkdown } from './markdown-buffer';
import { formatForPath } from './formats/types';
import type { FormatRenderOptions, XMindResult } from './formats';
import { classifyDraft, hasNativeDraftStorage, DraftSlot, type DraftRecovery } from './drafts';
import { DocumentEncoding } from './DocumentEncoding';
import { DocumentOutline } from './DocumentOutline';
import { DocumentScrollRail } from './DocumentScrollRail';
import { sidebarPathKey, useDocumentSiblings } from './document-siblings';
import { DEFAULT_PREFERENCES, type Preferences, type PreferenceSection } from './preferences';
import { keepTabInDialog } from './dialog-focus';
import { I18nProvider, formatNumber, resolveLocale, translate, useI18n, type TranslationParams } from './i18n';
import { captureSourceScroll, restoreSourceScroll, revealSourceRange, type SourceScrollAnchor } from './navigation';
import type { createSelectionMap, CaretRange } from './selection-map';
import './preferences-effects.css';
import { textOutline } from './text-outline';
import { DocumentTransition, useDocumentTransition, type DocumentTransitionRequest } from './DocumentTransition';

const SettingsPanel = lazy(() => import('./SettingsPanel').then(module => ({ default: module.SettingsPanel })));

type OpenDocument = Omit<DocumentData, 'path'> & { path: string | null };
type ModeBookmark = { document: number; markdown: string; richDoc: PMNode; richVersion: number; rich: CaretRange; source: CaretRange; bookmark: SelectionBookmark };
type ModeRestore = { document: number; sequence: number; range: CaretRange } & (
  { source: true } | { source: false; reuse?: ModeBookmark }
);
type DialogState = { kind: 'new' | 'link' | 'confirm'; afterPresentation?: boolean; title: string; body?: string; initial?: string; label?: string; confirm?: string; cancel?: string; comparison?: { label: string; text: string }[]; validate?: (text: string) => string | null; resolve: (value: string | null) => void };
type OpenFeedback = { path: string | null; surface: 'row' | 'open' };
const EMPTY: OpenDocument = { path: null, name: '未命名.md', markdown: '', revision: '' };
const quietOpen = (label: string) => ['opening', 'opening-document', 'opening-workspace', 'opening-reference', 'reloading', 'reopening-encoding'].includes(label);
const LARGE_TEXT = 1024 * 1024;
const hasDocumentText = (text: string) => /[^\p{White_Space}\uFEFF]/u.test(text);
const plainDocument = (name: string, text: string) => /\.txt$/i.test(name) || formatForPath(name) !== null || text.length > LARGE_TEXT;
const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) || '';
const sameDocumentPath = (left: string, right: string) => left.toLocaleLowerCase() === right.toLocaleLowerCase();
const countFiles = (nodes: FsNode[]): number => nodes.reduce((sum, node) => sum + (node.kind === 'file' ? 1 : countFiles(node.children || [])), 0);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');

function prepareMarkdownInWorker(source: string, signal?: AbortSignal): Promise<PreparedMarkdown | undefined> {
  // The worker has the same Markdown rules. Embedded HTML uses Tiptap's
  // browser-only DOM parser and takes the regular renderer path.
  if (source.length < 64 * 1024 || source.includes('<') || signal?.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./markdown-preparation.worker.ts', import.meta.url), { type: 'module' });
    const dispose = () => {
      worker.terminate();
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => { dispose(); resolve(undefined); };
    signal?.addEventListener('abort', abort, { once: true });
    worker.onerror = event => { event.preventDefault(); abort(); };
    worker.onmessage = ({ data }: MessageEvent<{ prepared: PreparedMarkdown } | { error: string }>) => {
      dispose();
      if ('error' in data) reject(new Error(data.error));
      else resolve(data.prepared);
    };
    worker.postMessage(source);
  });
}

async function readXMindRecord(record: OpenDocument, message: string): Promise<XMindResult> {
  try {
    if (record.binaryBase64) {
      const binary = atob(record.binaryBase64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
      return await (await import('./formats/xmind')).parseXMind(bytes);
    }
  } catch { /* The authorized ZIP payload could not be decoded. */ }
  return { ok: false, code: 'invalid-archive', message };
}

function ActionButton({ label, children, onClick, className = '', disabled = false, pressed }: { label: string; children: ReactNode; onClick(): void; className?: string; disabled?: boolean; pressed?: boolean }) {
  return <button type="button" className={`icon-button ${className}`} aria-label={label} title={label} onClick={onClick} disabled={disabled} aria-pressed={pressed}>{children}</button>;
}

function Modal({ value, onResolve }: { value: DialogState; onResolve(value: string | null): void }) {
  const { t: translateDialog } = useI18n();
  const t = (key: string) => translateDialog(`app.${key}`);
  const dialog = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState(value.initial || '');
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const prior = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => prior?.focus({ preventScroll: true });
  }, []);
  const submit = () => {
    const validation = value.validate?.(text);
    if (validation) { setError(validation); return; }
    onResolve(value.kind === 'confirm' ? 'confirm' : text.trim());
  };
  return <dialog ref={dialog} className="modal" aria-labelledby="modal-title" aria-describedby="modal-body" onKeyDown={keepTabInDialog} onCancel={event => { event.preventDefault(); onResolve(null); }}>
    <form onSubmit={event => { event.preventDefault(); submit(); }}>
      <div className="modal-heading"><span className="modal-symbol">{value.kind === 'new' ? <FilePlus2 /> : value.kind === 'link' ? <Link2 /> : <AlertCircle />}</span><ActionButton label={t('modal.close')} onClick={() => onResolve(null)}><X /></ActionButton></div>
      <h2 id="modal-title">{value.title}</h2>
      {value.body && <p id="modal-body">{value.body}</p>}
      {value.comparison && <div className="draft-comparison">{value.comparison.map(pane => <label className="modal-field" key={pane.label}>{pane.label}<textarea readOnly rows={5} value={pane.text} /></label>)}</div>}
      {value.kind !== 'confirm' && <label className="modal-field">{value.label}<input autoFocus value={text} onChange={event => { setText(event.target.value); setError(''); }} aria-invalid={Boolean(error)} aria-describedby={error ? 'modal-error' : undefined} /></label>}
      {error && <p className="field-error" id="modal-error" role="alert">{error}</p>}
      <div className="modal-actions"><button type="button" className="secondary-button" onClick={() => onResolve(null)} autoFocus={value.kind === 'confirm'}>{value.cancel || t('common.cancel')}</button><button type="submit" className="primary-button">{value.confirm || t('common.confirm')}</button></div>
    </form>
  </dialog>;
}

type FileTreeProps = {
  nodes: FsNode[];
  filter: string;
  searching?: boolean;
  current: string | null;
  onOpen(path: string, previewEligible: boolean): void;
  openPending?: string | null;
  fullName?: boolean;
  expanded?: ReadonlySet<string>;
  onFolderToggle(path: string): void;
  level?: number;
};

function FileTree({ nodes, filter, searching = Boolean(filter), current, onOpen, openPending, fullName = false, expanded, onFolderToggle, level = 0 }: FileTreeProps) {
  return <>{nodes.map(node => {
    if (node.kind === 'directory') {
      const matches = node.name.toLowerCase().includes(filter);
      const children = node.children || [];
      if (!matches && !hasFilteredFile(children, filter)) return null;
      return <details className="file-folder" key={node.path} open={searching || expanded?.has(node.path) || false}>
        <summary style={{ paddingLeft: 16 + level * 14 }} onClick={event => {
          event.preventDefault();
          if (!searching) onFolderToggle(node.path);
        }}><ChevronRight className="folder-chevron" /><Folder /><span>{node.name}</span></summary>
        <FileTree nodes={children} filter={matches ? '' : filter} searching={searching} current={current} onOpen={onOpen} openPending={openPending} expanded={expanded} onFolderToggle={onFolderToggle} level={level + 1} />
      </details>;
    }
    if (filter && !node.name.toLowerCase().includes(filter)) return null;
    const pending = Boolean(openPending && sameDocumentPath(node.path, openPending));
    return <button className={`file-row ${node.path === current ? 'selected' : ''} ${pending ? 'is-open-pending' : ''}`} style={{ paddingLeft: 30 + level * 14 }} key={node.path} title={node.relativePath} onClick={() => onOpen(node.path, Boolean(node.previewEligible))} aria-current={node.path === current ? 'page' : undefined}><FileText /><span>{fullName ? node.name : node.name.replace(/\.md(?:own)?$|\.markdown$/i, '')}</span>{node.path === current && <span className="file-current-dot" />}</button>;
  })}</>;
}
function hasFilteredFile(nodes: FsNode[], filter: string): boolean { return nodes.some(node => node.name.toLowerCase().includes(filter) || hasFilteredFile(node.children || [], filter)); }

function StartupTraceCommit({ onCommit }: { onCommit(): void }) {
  useLayoutEffect(onCommit);
  return null;
}

export default function App({ startup }: { startup?: StartupState } = {}) {
  const api = useMemo(() => window.inkstone || createPreviewAPI(), []);
  const native = useRef<NativeSource | null>(null);
  const hostGeneration = useRef(startup?.startupFlow?.generation ?? 0);
  const [nativeActive, setNativeActive] = useState(startup?.startupFlow?.surface === 'native');
  const [nativeState, setNativeState] = useState<NativeState | null>(null);
  const nativeReady = useRef(false);
  const nativeDiscard = useRef<number | null>(null);
  const nativeSlot = useRef<HTMLDivElement>(null);
  const [workspace, setWorkspace] = useState<Workspace>(() => ({ root: startup?.workspace.root ?? '', tree: [] }));
  const [doc, setDoc] = useState<OpenDocument>(EMPTY);
  const docRef = useRef<OpenDocument>(EMPTY);
  const [markdown, setMarkdown] = useState('');
  const markdownRef = useRef('');
  const hydrating = useRef(false);
  const [source, setSource] = useState(false);
  const sourceMode = useRef(false);
  const richMarkdown = useRef<string | null>(null);
  const documentGeneration = useRef(0);
  const [committedGeneration, setCommittedGeneration] = useState(0);
  const editRevision = useRef(0);
  const transition = useDocumentTransition();
  // A first page is an independent read-only snapshot. It is never installed
  // into doc/markdown, so drafts, autosave and saving cannot observe it.
  const [preview, setPreview] = useState<DocumentPreview | null>(null);
  const previewValue = useRef(preview);
  const previewToken = useRef(0);
  const previewHandoff = useRef<{ top: number; left: number; start: number; end: number; direction: HTMLTextAreaElement['selectionDirection']; offset: number } | null>(null);
  const beforePreview = useRef<DocumentViewState | null>(null);
  const sourceRef = useRef<HTMLTextAreaElement>(null);
  const pendingInitialView = useRef<DocumentViewState | null | undefined>(undefined);
  type PreparedSurface = { record: OpenDocument; view: DocumentViewState | null; editor: Editor | null; mindMap: XMindResult | null };
  const [stagedSurface, setStagedSurface] = useState<PreparedSurface | null>(null);
  const [initialViewAnchor, setInitialViewAnchor] = useState(0);
  const [startupDisplayReady, setStartupDisplayReady] = useState(false);
  const [startupWaiting, setStartupWaiting] = useState<{ name: string; request: DocumentTransitionRequest } | null>(null);
  // File-row feedback acknowledges the click. The loading ring describes the body.
  const [openFeedback, setOpenFeedback] = useState<OpenFeedback | null>(null);
  const openFeedbackSequence = useRef(0);
  const cancelOpen = useRef<(() => void) | null>(null);
  const openCommit = useRef<{ generation: number; resolve: () => void; request: DocumentTransitionRequest } | null>(null);
  useLayoutEffect(() => {
    const commit = openCommit.current;
    if (commit?.generation !== committedGeneration) return;
    openCommit.current = null;
    transition.finish(commit.request);
    // The receipt belongs to the body commit, not the later draft lookup or
    // recovery confirmation. Clear it in this layout round.
    setOpenFeedback(null);
    commit.resolve();
  }, [committedGeneration, transition.finish]);
  useLayoutEffect(() => {
    if (!committedGeneration) return;
    const view = pendingInitialView.current;
    pendingInitialView.current = undefined;
    const scroller = document.getElementById('document-scroll');
    if (view && view.mode === 'rich' && !plainDocument(docRef.current.name, markdownRef.current)) {
      if (scroller) scroller.scrollTo({ top: Math.max(0, view.scrollTop), behavior: 'instant' });
    } else {
      const target = sourceRef.current;
      if (target) {
        const anchor = view ? Math.max(0, Math.min(view.anchor, markdownRef.current.length)) : 0;
        const offset = Number(target.dataset.offset || 0);
        const handoff = previewHandoff.current;
        previewHandoff.current = null;
        // Reusing a textarea with an equal prefix can leave the previous
        // selection live even when its session proof was rejected. Collapse
        // before restoring scroll so a first edit cannot replace stale text.
        if (!handoff) {
          const caret = Math.max(0, Math.min(target.value.length, anchor - offset));
          target.setSelectionRange(caret, caret);
          target.scrollLeft = 0;
        }
        if (handoff) {
          const from = handoff.start - offset, to = handoff.end - offset;
          if (from >= 0 && to <= target.value.length) target.setSelectionRange(from, to, handoff.direction);
          if (handoff.offset === offset) target.scrollTop = handoff.top;
          else restoreSourceScroll(target, { index: anchor - offset, inset: view?.pageInset ?? 0, offset });
          target.scrollLeft = handoff.left;
        } else if (view?.pageInset !== undefined && anchor >= offset && anchor < offset + target.value.length) {
          restoreSourceScroll(target, { index: anchor - offset, inset: view.pageInset, offset });
        } else if (view && anchor > 0) revealInSource(target, anchor, anchor, 'start');
        else if (view && view.scrollTop > 0) target.scrollTop = view.scrollTop;
        else target.scrollTop = 0;
      }
      if (scroller) scroller.scrollTop = 0;
    }
    setStartupDisplayReady(true);
  }, [committedGeneration]);
  const richSelectionVersion = useRef(0);
  const modeBookmark = useRef<ModeBookmark | null>(null);
  const selectionMap = useRef<{ doc: PMNode; markdown: string; map: ReturnType<typeof createSelectionMap> } | null>(null);
  const modeRestore = useRef<ModeRestore | null>(null);
  const [modeRestoreTick, setModeRestoreTick] = useState(0);
  const [busy, setBusy] = useState('');
  useEffect(() => () => cancelOpen.current?.(), []);
  const busyRef = useRef(false);
  const busySequence = useRef(0);
  const pendingClose = useRef(false);
  const closing = useRef(false);
  const [closeTick, setCloseTick] = useState(0);
  const [openRequests, setOpenRequests] = useState<OpenFileRequest[]>(() => startup?.requests ?? []);
  const [activationReady, setActivationReady] = useState(false);
  const processingRequest = useRef(false);
  const requestRefresh = useRef(0);
  const [activationTick, setActivationTick] = useState(0);
  const [startupFailure, setStartupFailure] = useState<string | null>(null);
  const [startupContentReady, setStartupContentReady] = useState(false);
  const [startupAttempt, setStartupAttempt] = useState(0);
  const [presentationFailure, setPresentationFailure] = useState('');
  const [presented, setPresented] = useState(!api.windowReady);
  const startupRevealed = useRef(!api.windowReady);
  const startupComplete = useRef(false);
  const [presentation] = useState(() => startupSurface(api, startup?.startupFlow, error => setPresentationFailure(errorText(error))));
  useEffect(() => () => presentation.cancel(), [presentation]);
  const openedEditorFocus = useRef<{ path: string; generation: number } | null>(null);
  const editorInteraction = useRef(0);
  function cancelOpenedEditorFocus() {
    openedEditorFocus.current = null;
    editorInteraction.current++;
  }
  const deferredTree = useRef(false);
  const failedStartupRequests = useRef<OpenFileRequest[]>([]);
  const workspaceTreeSequence = useRef(0);
  const [preferences, setPreferences] = useState<Preferences>(() => startup ? { ...DEFAULT_PREFERENCES, ...startup.preferences } : { ...DEFAULT_PREFERENCES, uiLanguage: 'zh-CN' });
  const [systemLanguage, setSystemLanguage] = useState(() => startup?.systemLanguage || navigator.languages?.[0] || navigator.language);
  const locale = resolveLocale(preferences.uiLanguage, systemLanguage);
  const t = useCallback((key: string, params?: TranslationParams) => translate(locale, `app.${key}`, params), [locale]);
  const tRef = useRef(t);
  tRef.current = t;
  useEffect(() => {
    let active = true;
    void api.getSystemUiLanguage?.().then(language => { if (active) setSystemLanguage(language); }).catch(() => {});
    return () => { active = false; };
  }, [api]);
  const preferencesRef = useRef(preferences);
  const committedPreferences = useRef(preferences);
  const preferenceQueue = useRef<Promise<unknown>>(Promise.resolve());
  const preferenceSequence = useRef(0);
  const [preferencesStatus, setPreferencesStatus] = useState<'saving' | 'saved' | 'error'>('saved');
  const [preferencesError, setPreferencesError] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<PreferenceSection>('files');
  const [systemDark, setSystemDark] = useState(() => startup?.theme ? startup.theme === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches);
  const theme = preferences.theme === 'night' || (preferences.theme === 'system' && systemDark) ? 'dark' : 'light';
  const [focused, setFocused] = useState(false);
  const editorSection = useRef<HTMLElement>(null);
  const [pendingPageGeneration, setPendingPageGeneration] = useState<number | null>(null);
  const pagePending = pendingPageGeneration === committedGeneration;
  const viewportPending = useCallback((pending: boolean) => {
    // A queued page turn belongs to one committed editor. It must neither
    // cover its replacement preview nor clear the next editor's indicator.
    if (pending && (transition.isPending() || previewValue.current || documentGeneration.current !== committedGeneration)) return;
    setPendingPageGeneration(previous => pending ? committedGeneration : previous === committedGeneration ? null : previous);
  }, [committedGeneration, transition.isPending]);
  const [sidebar, setSidebar] = useState(() => window.innerWidth >= 800);
  const [sidebarTab, setSidebarTab] = useState<'files' | 'outline'>('files');
  const [fileScope, setFileScope] = useState<'directory' | 'workspace'>('directory');
  // Keep the directory controls in their final position during the initial
  // preview. Only the committed document below can start a directory scan.
  const openingFirstFile = doc === EMPTY && (preview?.path || startupWaiting);
  const canShowDirectory = Boolean((doc.path || openingFirstFile) && api.listDocumentSiblings && api.openSiblingDocument);
  const showDirectory = canShowDirectory && fileScope === 'directory';
  const [fileFilters, setFileFilters] = useState({ directory: '', workspace: '' });
  const visibleScope = showDirectory ? 'directory' : 'workspace';
  const filter = fileFilters[visibleScope];
  const [expandedFolders, setExpandedFolders] = useState(() => new Map<string, Set<string>>());
  const fileTreeRef = useRef<HTMLElement>(null);
  const fileScrollPositions = useRef(new Map<string, number>());
  const workspaceKey = sidebarPathKey(workspace.root);
  const [findOpen, setFindOpen] = useState(false);
  const restoreReaderAfterFind = useRef(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [matchIndex, setMatchIndex] = useState(0);
  const [renderTick, setRenderTick] = useState(0);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const [draftStatus, setDraftStatus] = useState<'saved' | 'pending' | 'error'>('saved');
  const [draftConflict, setDraftConflict] = useState(false);
  const recoveredBase = useRef<DraftRecovery | null>(null);
  const draftSlot = useRef(new DraftSlot(null));
  const pendingDraft = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftSequence = useRef(0);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [pendingDialog, setDialog] = useState<DialogState | null>(null);
  // showModal() would cover the page under verification and make Retry inert.
  // Keep the draft gate and its decision pending while the host verifies it.
  const dialog = pendingDialog?.afterPresentation && !presented ? null : pendingDialog;
  const dialogPending = useRef(false);
  const [nativeConfirmation, setNativeConfirmation] = useState(false);
  const wantDirectory = presented && startupContentReady && showDirectory && sidebar && sidebarTab === 'files';
  const directoryAPI = useMemo(() => wantDirectory ? api : { ...api, listDocumentSiblings: undefined }, [api, wantDirectory]);
  const siblings = useDocumentSiblings(directoryAPI, wantDirectory ? doc.path : null, preferences.showHiddenFiles, wantDirectory && !busy && !dialog && !settingsOpen);
  const fileTreeKey = showDirectory ? `directory:${siblings.directory}` : `workspace:${workspaceKey}`;
  const fileTreeReady = !showDirectory || Boolean(siblings.snapshot?.contents);
  useLayoutEffect(() => {
    const tree = fileTreeRef.current;
    if (sidebarTab === 'files' && sidebar && fileTreeReady && tree) {
      tree.scrollTop = fileScrollPositions.current.get(fileTreeKey) ?? 0;
    }
  }, [fileTreeKey, fileTreeReady, sidebar, sidebarTab]);

  function toggleWorkspaceFolder(path: string) {
    setExpandedFolders(previous => {
      const expanded = new Set(previous.get(workspaceKey));
      if (!expanded.delete(path)) expanded.add(path);
      return new Map(previous).set(workspaceKey, expanded);
    });
  }

  const mermaidWorkspace = useRef<MermaidWorkspaceHandle>(null);
  function withSource(action: (target: HTMLTextAreaElement) => void) {
    const generation = documentGeneration.current;
    const reveal = () => { if (generation === documentGeneration.current && sourceRef.current) action(sourceRef.current); };
    if (mermaidWorkspace.current) mermaidWorkspace.current.revealSource(reveal);
    else reveal();
  }
  const findRef = useRef<HTMLInputElement>(null);
  const exportRef = useRef<HTMLDetailsElement>(null);
  const [activeHeading, setActiveHeading] = useState(-1);
  const discardOnSwitch = useRef<OpenDocument | null>(null);
  const blockedAutoSave = useRef<string | null>(null);
  const navigationSequence = useRef(0);
  const plainText = /\.txt$/i.test(doc.name);
  const documentFormat = formatForPath(doc.name);
  const [showHtmlPreview, setShowHtmlPreview] = useState(true);
  const resolveHtmlImage = useCallback((src: string) => api.resolveImage({ documentPath: doc.path, src }), [api, doc.path]);
  const [xmind, setXMind] = useState<XMindResult | null>(null);
  const [reading, setReading] = useState(false);
  const readingMode = useRef(false);
  function setReaderMode(value: boolean) { readingMode.current = value; setReading(value); }
  function switchReaderMode(value: boolean) {
    const owner = native.current;
    if (!owner) {
      preserveReaderScroll();
      if (value) setReaderOutline(false);
      setReaderMode(value);
      requestAnimationFrame(() => sourceRef.current?.focus({ preventScroll: true }));
      void nextPaint().then(() => saveDocumentView());
      return;
    }
    void run('opening-document', async () => {
      const state = await owner.snapshot();
      if (owner !== native.current || pendingClose.current) return;
      const mode = value ? 'reading' : 'source';
      const result = await owner.command({ action: 'navigate', view: { ...state.view, mode }, enabled: false });
      if (owner !== native.current || result?.view.mode !== mode) throw new Error(t('message.previewChanged'));
      if (value) setReaderOutline(false);
      setReaderMode(value);
      if (!value && !pendingClose.current) await owner.command({ action: 'editable', enabled: true });
      if (!pendingClose.current) owner.dispatch({ action: 'focus' });
    });
  }
  function acceptsEdits(generation = documentGeneration.current) {
    const name = docRef.current.name;
    return (!api.windowReady || startupComplete.current) && !draftGate.current && !previewValue.current && !closing.current && !transition.isPending() && !dialogPending.current && generation === documentGeneration.current && formatForPath(name) !== 'xmind' && !(readingMode.current && /\.txt$/i.test(name));
  }
  const [readerOutline, setReaderOutline] = useState(false);
  const readerScrollAnchor = useRef<SourceScrollAnchor | null>(null);
  function preserveReaderScroll() {
    if (sourceRef.current) readerScrollAnchor.current = captureSourceScroll(sourceRef.current);
  }
  const focusScroll = useRef<{
    scroller: HTMLElement;
    position: number;
    inset: number;
  } | null>(null);
  function changeFocusMode(value: boolean) {
    if (value === focused) return;
    const target = sourceRef.current;
    if (target) {
      if (target.scrollTop > 0) readerScrollAnchor.current = captureSourceScroll(target);
    } else if (editor && !editor.isDestroyed) {
      const scroller = editor.view.dom.closest<HTMLElement>('#document-scroll');
      if (scroller?.scrollTop) {
        const viewport = scroller.getBoundingClientRect();
        const content = editor.view.dom.getBoundingClientRect();
        const point = editor.view.posAtCoords({ left: content.left + Math.min(100, content.width / 2), top: viewport.top + 12 });
        if (point) focusScroll.current = { scroller, position: point.pos, inset: editor.view.coordsAtPos(point.pos).top - viewport.top };
      }
    }
    setFocused(value);
  }
  useLayoutEffect(() => {
    const anchor = readerScrollAnchor.current;
    readerScrollAnchor.current = null;
    const target = sourceRef.current;
    if (anchor && target) restoreSourceScroll(target, anchor);
    const rich = focusScroll.current;
    focusScroll.current = null;
    if (rich && editor && !editor.isDestroyed && rich.scroller.isConnected) {
      const top = editor.view.coordsAtPos(rich.position).top - rich.scroller.getBoundingClientRect().top;
      rich.scroller.scrollTo({ top: Math.max(0, rich.scroller.scrollTop + top - rich.inset), behavior: 'instant' });
    }
  }, [reading, readerOutline, focused]);
  const largeText = markdown.length > LARGE_TEXT;
  const plainOnly = nativeActive || plainDocument(doc.name, markdown);
  const textareaText = useMemo(() => source && !largeText && markdown.includes('\r') ? richRenderer.current!.lineEndingProjection(markdown).text : markdown, [markdown, source, largeText]);
  const [selectedEncoding, setSelectedEncoding] = useState('utf8');
  const draftWarning = useRef(false);
  const draftGate = useRef(false);
  const failedDraft = useRef<number | null>(null);
  const [draftReadError, setDraftReadError] = useState('');
  const [checkingDraft, setCheckingDraft] = useState(false);
  function blockPendingDraft(pending: boolean) {
    draftGate.current = pending;
    setCheckingDraft(pending);
  }
  const [longOutline, setLongOutline] = useState<ReturnType<typeof textOutline> & { text?: string; generation?: number }>({ headings: [], truncated: false });
  const [outlineBusy, setOutlineBusy] = useState(false);
  const outlineVisible = !focused && !preview && (reading && plainText ? readerOutline : sidebar && sidebarTab === 'outline' && preferences.showOutline);
  useEffect(() => {
    if (!outlineVisible || !plainOnly || !largeText) { setOutlineBusy(false); return; }
    setLongOutline({ headings: [], truncated: false });
    setOutlineBusy(true);
    const generation = documentGeneration.current;
    const worker = new Worker(new URL('./text-outline.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = event => {
      if (generation !== documentGeneration.current || markdown !== markdownRef.current) return;
      setLongOutline({ ...event.data, text: markdown, generation }); setOutlineBusy(false);
    };
    worker.onerror = () => { setOutlineBusy(false); notify(t('message.outlineError'), true); };
    const scan = () => worker.postMessage({ text: markdown });
    if (typeof requestIdleCallback !== 'function') {
      scan();
      return () => worker.terminate();
    }
    const job = requestIdleCallback(scan, { timeout: 500 });
    return () => { cancelIdleCallback(job); worker.terminate(); };
  }, [markdown, plainOnly, largeText, doc, outlineVisible]);

  const notify = useCallback((text: string, error = false) => {
    setNotice({ text, error });
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), error ? 11000 : 5000);
  }, []);
  const cancelDraftTimer = useCallback(() => {
    if (pendingDraft.current) clearTimeout(pendingDraft.current);
    pendingDraft.current = null;
    return ++draftSequence.current;
  }, []);
  const storeDraft = useCallback((value: string, record = docRef.current) => {
    const sequence = cancelDraftTimer();
    if (value === record.markdown) {
      recoveredBase.current = null;
      setDraftConflict(false);
    }
    const isLargeDraft = value.length > LARGE_TEXT && value !== record.markdown;
    if (isLargeDraft && !hasNativeDraftStorage()) {
      setDraftStatus('error');
      if (!draftWarning.current) { draftWarning.current = true; notify(t('message.draftDesktop'), true); }
      return;
    }
    setDraftStatus('pending');
    const base = recoveredBase.current;
    const slot = draftSlot.current;
    if (slot.path !== record.path) throw new Error(t('message.previewChanged'));
    pendingDraft.current = setTimeout(() => {
      pendingDraft.current = null;
      const owner = native.current;
      const operation = owner ? owner.snapshot().then(state => {
        if (owner !== native.current || sequence !== draftSequence.current || record.revision !== state.document.revision || record.path !== state.document.path) return;
        return state.dirty ? slot.save({ markdown: state.document.markdown, baseRevision: state.document.revision }) : slot.remove();
      }) : value === record.markdown ? slot.remove() : slot.save({
        markdown: value,
        baseRevision: base ? base.baseRevision : record.revision || null,
        baseMarkdown: base ? base.baseMarkdown : isLargeDraft ? undefined : record.markdown,
      });
      void operation.then(() => {
        if (sequence === draftSequence.current) setDraftStatus('saved');
      }).catch(error => {
        if (sequence !== draftSequence.current) return;
        setDraftStatus('error');
        notify(t('message.draftSave', { error: errorText(error) }), true);
      });
    }, isLargeDraft ? 900 : 300);
  }, [cancelDraftTimer, notify, t]);
  const updateMarkdown = useCallback((value: string) => {
    if (value !== markdownRef.current) {
      blockedAutoSave.current = null;
      editRevision.current++;
    }
    markdownRef.current = value;
    setMarkdown(value);
    if (value.length > LARGE_TEXT) { sourceMode.current = true; setSource(true); }
    storeDraft(value);
    api.setDirty({ dirty: value !== docRef.current.markdown, name: docRef.current.name });
  }, [api, storeDraft]);
  const updateRef = useRef(updateMarkdown);
  updateRef.current = updateMarkdown;
  const equationTags = useMemo(() => {
    const rich = richRenderer.current;
    if (plainOnly || !rich || !markdown.includes('\\label')) return;
    return rich.collectEquationTags(rich.scanMarkdownFormats(markdown));
  }, [markdown, plainOnly]);
  const formatOptions = useRef<FormatRenderOptions>({});
  formatOptions.current = { theme, locale, equationTags };
  const [editor, setEditor] = useState<Editor | null>(null);
  const editorRef = useRef<Editor | null>(null);
  useEffect(() => () => { editorRef.current?.destroy(); editorRef.current = null; }, []);

  function createEditor() {
    const { Editor, createExtensions, formatNodes, markdownBuffer, bufferedMarkdown } = richRenderer.current!;
    const extensions = [
      ...createExtensions(() => preferencesRef.current, src => api.resolveImage({ documentPath: docRef.current.path, src }), () => tRef.current('editor.placeholder')),
      ...formatNodes(() => formatOptions.current, () => preferencesRef.current.markdownShortcuts),
      markdownBuffer(() => notify(tRef.current('message.sourceRange'), true), () => acceptsEdits() && !sourceMode.current),
    ];
    const instance = new Editor({
      extensions, content: '', contentType: 'markdown', editable: false,
      editorProps: { attributes: { 'aria-label': tRef.current('editor.label'), role: 'textbox', 'aria-multiline': 'true', spellcheck: 'false' } },
      onUpdate: ({ editor: current }) => {
        if (current !== editorRef.current || hydrating.current || sourceMode.current) return;
        const value = bufferedMarkdown(current);
        if (value !== undefined) {
          richMarkdown.current = value;
          if (value !== markdownRef.current) updateRef.current(value);
        }
      },
      onSelectionUpdate: ({ editor: current }) => {
        if (current !== editorRef.current) return;
        richSelectionVersion.current++;
        setRenderTick(value => value + 1);
      },
      onTransaction: ({ editor: current, transaction }) => {
        if (current === editorRef.current && transaction.docChanged) setRenderTick(value => value + 1);
      },
    });
    return instance;
  }
  function ensureEditor() {
    if (!editorRef.current) {
      editorRef.current = createEditor();
      setEditor(editorRef.current);
    }
    return editorRef.current;
  }
  const dirty = nativeActive ? Boolean(nativeState?.dirty) : markdown !== doc.markdown;
  const diskStatus = dirty ? draftStatus === 'saved' ? t('status.draft') : draftStatus === 'pending' ? t('status.draftPending') : t('status.draftFailed') : doc.path ? t('status.saved') : t('status.new');
  const headings = useMemo(() => {
    if (!outlineVisible || documentFormat) return [];
    if (plainOnly) return largeText ? (longOutline.text === markdown && longOutline.generation === documentGeneration.current ? longOutline.headings : []) : textOutline(markdown).headings;
    if (source || !editor) return richRenderer.current?.getHeadings(markdown) ?? [];
    const result: ReturnType<typeof getHeadings> = [];
    editor.state.doc.descendants((node, position) => {
      if (node.type.name === 'heading') result.push({ level: node.attrs.level, text: node.textContent, offset: position + 1 });
    });
    return result;
  }, [markdown, editor, source, renderTick, plainOnly, largeText, longOutline, doc, documentFormat, outlineVisible]);
  const [statistics, setStatistics] = useState({ text: '', characters: 0, words: 0 });
  useEffect(() => {
    if (!startupContentReady || preview || largeText || !markdown || (!preferences.showStatusBar && !outlineVisible)) {
      setStatistics(current => current.text ? { text: '', characters: 0, words: 0 } : current);
      return;
    }
    // Counts aren't part of the receipt. Keep the Unicode scan out of layout.
    const count = () => setStatistics({ text: markdown, characters: markdown.replace(/\s/g, '').length, words: (markdown.match(/[\u3400-\u9fff]|[a-zA-Z0-9]+(?:['’-][a-zA-Z0-9]+)*/g) || []).length });
    if (typeof requestIdleCallback === 'function') {
      const job = requestIdleCallback(count, { timeout: 500 });
      return () => cancelIdleCallback(job);
    }
    const frame = requestAnimationFrame(count);
    return () => cancelAnimationFrame(frame);
  }, [startupContentReady, preview, largeText, markdown, preferences.showStatusBar, outlineVisible]);
  const statsAvailable = statistics.text === markdown;
  const characters = largeText ? markdown.length : statistics.characters;
  const words = statistics.words;
  const [searchReady, setSearchReady] = useState(false);
  useEffect(() => {
    if (findOpen && !richRenderer.current) void richRenderer.load().then(() => setSearchReady(true), error => notify(errorText(error), true));
  }, [findOpen, notify]);
  const sourceMatches = useMemo(() => query && source ? richRenderer.current?.findTextMatches(markdown, query, largeText ? 10000 : Infinity) ?? [] : [], [markdown, query, source, largeText, searchReady]);
  const richMatches = useMemo(() => editor && query ? richRenderer.current!.findMatches(editor.state.doc, query) : [], [editor, query, markdown, renderTick]);
  const matches = source ? sourceMatches : richMatches;
  const currentMatch = matches.length ? Math.min(matchIndex, matches.length - 1) : 0;

  async function ask(options: Omit<DialogState, 'resolve'>): Promise<string | null> {
    dialogPending.current = true;
    const owner = native.current;
    if (owner && !settingsOpen) {
      try {
        await owner.modal(true);
        if (owner !== native.current) throw new Error(t('message.previewChanged'));
      } catch (error) {
        dialogPending.current = false;
        throw error;
      }
    }
    return new Promise(resolve => setDialog({ ...options, resolve }));
  }
  function resolveDialog(value: string | null) { dialogPending.current = false; dialog?.resolve(value); setDialog(null); }
  function applyPreferenceValues(value: Preferences) {
    preferencesRef.current = value;
    setPreferences(value);
  }
  function changePreferences(patch: Partial<Preferences>) {
    if (patch.autoSave) blockedAutoSave.current = null;
    applyPreferenceValues({ ...preferencesRef.current, ...patch });
    setPreferencesStatus('saving');
    setPreferencesError('');
    const sequence = ++preferenceSequence.current;
    const operation = preferenceQueue.current.catch(() => {}).then(() => api.savePreferences(patch));
    preferenceQueue.current = operation;
    void operation.then(value => {
      committedPreferences.current = value;
      if (sequence === preferenceSequence.current) { applyPreferenceValues(value); setPreferencesStatus('saved'); }
      if (Object.hasOwn(patch, 'showHiddenFiles')) void api.refreshWorkspace().then(setWorkspace).catch(error => notify(errorText(error), true));
    }).catch(error => {
      if (sequence === preferenceSequence.current) { applyPreferenceValues(committedPreferences.current); setPreferencesStatus('error'); setPreferencesError(errorText(error)); }
    });
  }
  function openSettings(section: PreferenceSection = 'files') {
    if (dialogPending.current || closing.current || pendingClose.current) return;
    const owner = native.current;
    const open = () => { setSettingsSection(section); setSettingsOpen(true); };
    if (!owner || settingsOpen) { open(); return; }
    if (busyRef.current || !nativeReady.current) return;
    dialogPending.current = true;
    void import('./SettingsPanel').then(() => owner.modal(true)).then(async () => {
      if (native.current !== owner) return;
      if (pendingClose.current || closing.current) await owner.modal(false);
      else open();
    }).catch(error => notify(errorText(error), true)).finally(() => {
      dialogPending.current = false;
      if (pendingClose.current) setCloseTick(tick => tick + 1);
    });
  }
  async function resetPreferences() {
    const confirmed = await ask({ kind: 'confirm', title: t('message.resetTitle'), body: t('message.resetBody'), confirm: t('message.reset'), cancel: t('common.cancel') });
    if (!confirmed) return;
    applyPreferenceValues({ ...DEFAULT_PREFERENCES });
    setPreferencesStatus('saving');
    setPreferencesError('');
    const sequence = ++preferenceSequence.current;
    const operation = preferenceQueue.current.catch(() => {}).then(() => api.resetPreferences());
    preferenceQueue.current = operation;
    try {
      const result = await operation;
      committedPreferences.current = result;
      if (sequence === preferenceSequence.current) { applyPreferenceValues(result); setPreferencesStatus('saved'); }
    } catch (error) {
      if (sequence === preferenceSequence.current) { applyPreferenceValues(committedPreferences.current); setPreferencesStatus('error'); setPreferencesError(errorText(error)); }
    }
  }
  function setMode(value: boolean) { sourceMode.current = value; setSource(value); }
  function setEditorMarkdown(editor: Editor, value: string) {
    hydrating.current = true;
    try {
      richRenderer.current!.putMarkdown(editor, value);
      richMarkdown.current = value;
      setRenderTick(tick => tick + 1);
    } finally { hydrating.current = false; }
  }
  function nextPaint() {
    return new Promise<void>(resolve => {
      if (typeof requestAnimationFrame !== 'function') { setTimeout(resolve, 0); return; }
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  }
  function beginPreview(value: DocumentPreview, request: DocumentTransitionRequest) {
    const token = ++previewToken.current;
    previewValue.current = value;
    flushSync(() => {
      setPendingPageGeneration(null);
      transition.readable(request);
      setStartupWaiting(previous => previous?.request === request ? null : previous);
      setPreview(value);
    });
    return token;
  }
  function clearPreview(token?: number) {
    if (token !== undefined && token !== previewToken.current) return;
    previewToken.current++;
    previewValue.current = null;
    setPreview(null);
  }
  function matchesPreview(record: OpenDocument, page: DocumentPreview) {
    const offset = page.viewStart ?? 0;
    const proof = record.invariantAscii;
    const unchangedAscii = proof && record.revision && record.encoding && record.bom === false && page.bom === false &&
      page.textVerified && !page.encodingGuessed && page.encoding === 'utf8' && page.viewStart == null &&
      page.sessionId && page.sessionId === proof.sessionId && page.sourceVersion && page.sourceVersion === proof.sourceVersion &&
      page.text.length <= proof.units && !/[^\x01-\x7f]/.test(page.text);
    return record.path && sameDocumentPath(page.path, record.path) && plainDocument(record.name, record.markdown) &&
      (!record.encoding || page.encoding === record.encoding || unchangedAscii) && (record.bom === undefined || page.bom === record.bom) &&
      record.markdown.slice(offset, offset + page.text.length) === page.text;
  }
  function capturePreviewView(page: DocumentPreview): DocumentViewState | null {
    const target = sourceRef.current;
    if (!target || target.value !== page.text) return null;
    const offset = page.viewStart ?? 0;
    const { scrollTop, scrollLeft, selectionStart, selectionEnd, selectionDirection } = target;
    const position = scrollTop > 0 ? captureSourceScroll(target) : null;
    previewHandoff.current = { top: scrollTop, left: scrollLeft, start: offset + selectionStart, end: offset + selectionEnd, direction: selectionDirection, offset };
    return { anchor: offset + (position?.index ?? 0), scrollTop, mode: page.viewMode ?? 'source', pageInset: position?.inset, pageOffset: offset };
  }
  function readDocumentView(path: string | null): Promise<DocumentViewState | null> | null {
    if (!path || !api.getDocumentView) return null;
    try { return api.getDocumentView(path).catch(() => null); } catch { return null; }
  }
  function viewMode(): DocumentViewMode {
    if (readingMode.current && /\.txt$/i.test(docRef.current.name)) return 'reading';
    return sourceMode.current ? 'source' : 'rich';
  }
  function captureDocumentView(): DocumentViewState | null {
    const record = docRef.current;
    if (!record.path || previewValue.current || closing.current) return null;
    if (native.current) return native.current.state?.view ?? null;
    const mode = viewMode();
    if (mode !== 'rich') {
      const target = sourceRef.current;
      if (!target) return null;
      const pageOffset = Number(target.dataset.offset || 0);
      const scrollTop = target.scrollTop;
      const position = scrollTop > 0 ? captureSourceScroll(target) : null;
      const anchor = Math.max(0, pageOffset + (position?.index ?? 0));
      return { anchor, scrollTop, mode, revision: record.revision || undefined, excerpt: markdownRef.current.slice(anchor, anchor + 80), pageOffset, pageInset: position?.inset };
    }
    const scroller = document.getElementById('document-scroll');
    let scrollTop = scroller?.scrollTop ?? 0;
    let anchor = 0;
    if (scrollTop > 0 && editor && scroller && editor.markdown) {
      try {
        const bounds = editor.view.dom.getBoundingClientRect();
        const viewport = scroller.getBoundingClientRect();
        const point = editor.view.posAtCoords({ left: bounds.left + Math.min(bounds.width / 2, 160), top: Math.max(bounds.top + 4, viewport.top + 18) });
        if (point) anchor = Math.max(0, Math.min(mapSelection(editor.state.doc, markdownRef.current, editor.markdown).toSource(point.pos), markdownRef.current.length));
      } catch { /* The pixel offset still restores the same width. */ }
    }
    scrollTop = Math.max(0, scrollTop);
    return { anchor, scrollTop, mode, revision: record.revision || undefined, excerpt: markdownRef.current.slice(anchor, anchor + 80) };
  }
  function saveDocumentView() {
    const record = docRef.current;
    if (native.current || pendingClose.current || !preferencesRef.current.rememberRecent || !record.path || !api.setDocumentView || previewValue.current || closing.current) return;
    const state = captureDocumentView();
    if (!state) return;
    try { return api.setDocumentView(record.path, state).catch(() => {}); } catch { /* View history is best effort. */ }
  }
  async function prepareDocument(record: OpenDocument, value = record.markdown, signal?: AbortSignal) {
    const plain = plainDocument(record.name, value);
    const format = formatForPath(record.name);
    const [codec, prepared, mindMap] = await Promise.all([
      !plain || (value.length <= LARGE_TEXT && value.includes('\r')) ? richRenderer.load() : undefined,
      plain ? undefined : prepareMarkdownInWorker(value, signal),
      format === 'xmind' ? readXMindRecord(record, t('message.xmindError')) : null,
      format === 'html' ? htmlRenderer.load() : format ? specialRenderer.load() : undefined,
    ]);
    if (signal?.aborted) return;
    // A first rich editor is detached until the transaction is authorized.
    const previous = editorRef.current;
    const instance = plain ? null : previous ?? createEditor();
    const dispose = () => { if (instance && !previous && editorRef.current !== instance) instance.destroy(); };
    try {
      const state = instance && codec!.prepareDocumentState(instance, value, prepared);
      const detached = instance && !previous;
      if (detached && state) instance.view.updateState(state);
      return { dispose, instance, mindMap, install() {
        if (instance && state) {
          if (!detached) instance.view.updateState(state);
          if (!previous) { editorRef.current = instance; setEditor(instance); }
        }
        richMarkdown.current = plain ? null : value;
        setXMind(mindMap);
        setMode(plain);
        setRenderTick(tick => tick + 1);
      } };
    } catch (error) { dispose(); throw error; }
  }
  // Stage under the existing crop. Keep this editor and its key when the
  // host confirms the new page, without assigning the target to doc early.
  async function switchNative(target: OpenTarget, surface: PreparedSurface, valid: () => boolean) {
    const owner = native.current!;
    const current = await owner.snapshot();
    const discarded = discardOnSwitch.current === docRef.current && nativeDiscard.current === current.sequence;
    if (!valid() || pendingClose.current || (current.dirty && !discarded)) throw new Error(t('message.previewChanged'));
    const requestId = target.requestId ?? crypto.randomUUID();
    const transaction = await owner.beginSwitch({ requestId, path: target.record.path, revision: target.record.revision }, current, discarded);
    let clearFrame: (() => void) | undefined;
    try {
      if (!valid() || pendingClose.current) throw new Error(t('message.previewChanged'));
      flushSync(() => setStagedSurface(surface));
      const element = sourceRef.current ?? document.getElementById('document-scroll');
      if (!element?.isConnected) throw new Error(t('message.previewChanged'));
      const viewStart = Number(element.dataset.offset || 0);
      const anchor = Math.max(0, Math.min(surface.view?.anchor ?? 0, target.record.markdown.length));
      if (element instanceof HTMLTextAreaElement && surface.view) {
        if (surface.view.pageInset !== undefined) restoreSourceScroll(element, { offset: viewStart, index: anchor - viewStart, inset: surface.view.pageInset });
        else if (anchor) revealInSource(element, anchor, anchor, 'start');
        else element.scrollTop = surface.view.scrollTop;
      } else if (surface.view) element.scrollTop = surface.view.scrollTop;
      const rect = physicalRect(element);
      if (!rect.width || !rect.height || !valid() || pendingClose.current) throw new Error(t('message.previewChanged'));
      const key = { generation: transaction.generation, viewport: 1, layout: 1, paint: 1 };
      clearFrame = tagFrame(element, key);
      await transaction.commit({ key, surface: 'web',
        stage: hasDocumentText(target.record.markdown) || target.record.binaryBase64 ? 'body' : 'empty', requestId, viewStart, anchor, rect });
    } catch (error) {
      if (await transaction.cancel()) {
        clearFrame?.();
        flushSync(() => setStagedSurface(null));
        throw error;
      }
      // A commit whose reply was lost is already authoritative on the host.
    }
    clearFrame?.();
    cancelDraftTimer();
    hostGeneration.current = transaction.generation;
    owner.dispose();
    native.current = null;
    nativeReady.current = false;
    discardOnSwitch.current = null;
    // The source is retired only now. A failed or cancelled transition must
    // leave its recovery draft intact, including a lost commit receipt.
    if (discarded) await draftSlot.current.remove().catch(error =>
      notify(t('message.savedDraftError', { error: errorText(error) }), true));
  }
  async function discardDraftOnSwitch() {
    const discarded = discardOnSwitch.current;
    if (!discarded) return;
    cancelDraftTimer();
    if (draftSlot.current.path !== discarded.path) throw new Error(t('message.previewChanged'));
    try { await draftSlot.current.remove(); }
    catch (error) { storeDraft(markdownRef.current, discarded); throw error; }
    discardOnSwitch.current = null;
  }
  type OpenTarget = { record: OpenDocument; requestId?: string; authorize?: () => Promise<void>; commitContext?: () => void; view?: Promise<DocumentViewState | null> | null };
  function locateView(record: OpenDocument, view: DocumentViewState | null) {
    if (!view?.revision || view.revision === record.revision) return view;
    if (view.mode === 'rich') return view.revision === 'discarded' ? null : view;
    if (!view.excerpt) return null;
    const start = Math.max(0, view.anchor - 64 * 1024);
    const nearby = record.markdown.slice(start, view.anchor + 64 * 1024);
    const at = nearby.indexOf(view.excerpt);
    return at >= 0 && nearby.lastIndexOf(view.excerpt) === at ? { ...view, anchor: start + at, revision: record.revision, pageOffset: undefined } : null;
  }
  async function loadDocument(target: OpenTarget, request?: DocumentTransitionRequest, signal?: AbortSignal, finishPreview?: () => Promise<boolean>, focusInteraction?: number) {
    const { record, authorize, commitContext } = target;
    const view = target.view === undefined ? readDocumentView(record.path) : target.view;
    const [model, savedView] = await Promise.all([
      prepareDocument(record, record.markdown, signal),
      Promise.resolve(view).then(state => locateView(record, state)),
    ]);
    if (!model) return false;
    const valid = () => !closing.current && !signal?.aborted && (!request || transition.isCurrent(request));
    try {
      if (!valid() || (finishPreview && !await finishPreview()) || !valid()) return false;
      cancelOpen.current = null;
      await authorize?.();
      if (!valid()) return false;
      if (native.current) {
        await switchNative(target, { record, view: savedView, editor: model.instance, mindMap: model.mindMap }, valid);
      } else {
        await discardDraftOnSwitch();
        if (!valid()) return false;
      }
      return await commitDocument(record, model.install, savedView, request, commitContext, focusInteraction);
    } finally { model.dispose(); }
  }
  async function commitDocument(record: OpenDocument, installBody: () => void, savedView: DocumentViewState | null, request?: DocumentTransitionRequest, commitContext?: () => void, focusInteraction?: number) {
    const plain = plainDocument(record.name, record.markdown);
    const page = previewValue.current;
    const path = docRef.current.path;
    const oldView = nativeActive ? null : page ? beforePreview.current : captureDocumentView();
    if (path && oldView && api.setDocumentView && preferencesRef.current.rememberRecent) {
      void api.setDocumentView(path, oldView).catch(() => {});
    }
    beforePreview.current = null;
    const verified = page && matchesPreview(record, page);
    previewHandoff.current = null;
    if (page && !verified) notify(t('message.previewChanged'), true);
    const view = (verified && capturePreviewView(page)) || savedView;
    // Take the live selection immediately before committing body, title and mode.
    const generation = documentGeneration.current + 1;
    const committed = request && new Promise<void>(resolve => { openCommit.current = { generation, resolve, request }; });
    flushSync(() => {
      failedDraft.current = null;
      setDraftReadError('');
      blockPendingDraft(Boolean(page || nativeActive || (api.windowReady && !documentGeneration.current)));
      setPendingPageGeneration(null);
      if (page) clearPreview();
      setStagedSurface(null);
      setNativeActive(false);
      setNativeState(null);
      readerScrollAnchor.current = null;
      restoreReaderAfterFind.current = false;
      setReaderMode(view?.mode === 'reading' && /\.txt$/i.test(record.name));
      setReaderOutline(false);
      documentGeneration.current = generation;
      navigationSequence.current++;
      modeBookmark.current = null;
      selectionMap.current = null;
      modeRestore.current = null;
      recoveredBase.current = null;
      setDraftConflict(false);
      pendingInitialView.current = view;
      setInitialViewAnchor(view && view.mode !== 'rich' ? view.anchor : 0);
      docRef.current = record;
      draftSlot.current = new DraftSlot(record.path);
      markdownRef.current = record.markdown;
      setDoc(record);
      setMarkdown(record.markdown);
      setDraftStatus('saved');
      draftWarning.current = false;
      setSelectedEncoding(record.encoding || 'utf8');
      installBody();
      // installBody selects the document's natural mode; a stored mode wins only
      // for real Markdown, where rich and source are both available.
      if (!plain) setMode(view?.mode === 'source');
      commitContext?.();
      setMatchIndex(0);
      setActiveHeading(-1);
      api.setDirty({ dirty: false, name: record.name });
      if (!api.windowReady || startupComplete.current) setStartupContentReady(true);
      setCommittedGeneration(generation);
    });

    return checkDraft(record, generation, committed, focusInteraction);
  }
  async function checkDraft(record: OpenDocument, generation: number, committed?: Promise<void>, focusInteraction?: number) {
    if (generation !== documentGeneration.current) return false;
    failedDraft.current = null;
    setDraftReadError('');
    try {
      return await resolveDraft(record, generation, committed, focusInteraction);
    } finally {
      if (generation === documentGeneration.current && failedDraft.current !== generation) blockPendingDraft(false);
    }
  }
  async function resolveDraft(record: OpenDocument, generation: number, committed?: Promise<void>, focusInteraction?: number) {
    const revision = editRevision.current;
    const stillOnDisk = () => generation === documentGeneration.current && revision === editRevision.current;
    if (committed) await committed;
    if (formatForPath(record.name) === 'xmind') return true;
    let draftReadSucceeded = true;
    const slot = draftSlot.current;
    if (generation !== documentGeneration.current || slot.path !== record.path) return false;
    const draft = await slot.load().catch(error => {
      draftReadSucceeded = false;
      const message = t('message.draftRead', { error: errorText(error) });
      if (draftGate.current && stillOnDisk()) {
        // A read error is not an empty draft. Retain the usable read-only
        // page and allow retry without reopening or moving the document.
        failedDraft.current = generation;
        setDraftReadError(message);
      } else if (generation === documentGeneration.current) notify(message, true);
      return null;
    });
    if (!stillOnDisk()) {
      // The first keystroke won the race. Never treat this as a decision
      // to discard the previous session, even if Save beats the draft timer.
      if (draft && generation === documentGeneration.current) {
        await slot.preserve().catch(error => notify(t('message.draftSave', { error: errorText(error) }), true));
      }
      return true;
    }
    if (!draft || draft.markdown === record.markdown) {
      if (draft) { slot.claim(); await slot.remove(); }
      if (api.windowReady && focusInteraction === editorInteraction.current && draftReadSucceeded && stillOnDisk() && record.path && !closing.current) {
        openedEditorFocus.current = { path: record.path, generation };
        focusOpenedEditor();
      }
      return true;
    }
    const base = classifyDraft(draft, record);
    const body = base.kind === 'matching' ? t('message.draftSame', { name: record.name })
      : base.kind === 'changed' ? t('message.draftChanged', { name: record.name })
      : t('message.draftMissing', { name: record.name });
    const accepted = await ask({ kind: 'confirm', afterPresentation: true, title: t('message.recoveryTitle'), body, confirm: t('message.restore'), cancel: t('message.useDisk') });
    if (!stillOnDisk()) return true;
    if (!accepted) { slot.claim(); await slot.remove(); return true; }
    const installDraft = await prepareDocument(record, draft.markdown);
    if (!installDraft || !stillOnDisk()) { installDraft?.dispose(); return true; }
    slot.claim();
    recoveredBase.current = base;
    setDraftConflict(base.kind !== 'matching');
    markdownRef.current = draft.markdown;
    setMarkdown(draft.markdown);
    installDraft.install();
    api.setDirty({ dirty: true, name: record.name });
    notify(t('message.recovered'));
    return true;
  }
  async function readDocument(
    read: (start: () => void, showPreview: (value: DocumentPreview) => Promise<boolean>, waitForBody: DocumentBodyProgress,
      readSelected: (page: DocumentPreview) => Promise<OpenDocument>) => Promise<OpenTarget | null>,
    { staged = false, cancellable = true, initial = false, loadingName, preview: fetchPreview, subscribeSegment, view, focusInteraction = initial ? 0 : undefined }: {
      staged?: boolean;
      cancellable?: boolean;
      initial?: boolean;
      loadingName?: string;
      preview?: () => Promise<DocumentPreview | null>;
      subscribeSegment?: (receive: (segment: DocumentSegment) => void) => () => void;
      view?: Promise<DocumentViewState | null> | null;
      focusInteraction?: number;
    } = {},
  ): Promise<'opened' | 'empty' | 'cancelled'> {
    const revision = editRevision.current;
    let request: DocumentTransitionRequest | null = null;
    let active = true;
    let activePreview = 0;
    let previewReceipt: Promise<boolean> | undefined;
    let preparing = false;
    const preparation = new AbortController();
    let stop: () => void = () => {};
    // Cancelling the very first read has no previous editor to return to.
    // Keep any visible page and offer the normal recovery actions.
    const cancelled = new Promise<undefined>((resolve, reject) => {
      stop = () => initial && !pendingClose.current ? reject(new Error(t('common.cancel'))) : resolve(undefined);
    });
    const cancel = () => {
      if (focusInteraction !== undefined) cancelOpenedEditorFocus();
      active = false;
      preparation.abort();
      if (initial) presentation.cancel();
      if (request) transition.finish(request);
      stop();
    };
    const start = () => {
      if (!active || request) return;
      request = transition.begin();
      if (request && cancellable) cancelOpen.current = cancel;
    };
    const waitForBody: DocumentBodyProgress = name => {
      if (!active || activePreview) return;
      start();
      if (!request || !transition.isCurrent(request)) return;
      transition.waitForBody(request);
      if (initial && !startupRevealed.current) setStartupWaiting({ name, request });
    };
    const current = () => active && (!request || transition.isCurrent(request));
    const previewStream = (selected: DocumentPreview) => {
      const token = activePreview;
      const stream = new AbortController();
      const append = (suffix: string) => {
        const page = previewValue.current;
        const element = sourceRef.current;
        if (stream.signal.aborted || !current() || preparing || closing.current || pendingClose.current || !token || previewToken.current !== token ||
            !page || !element?.isConnected || !element.readOnly || element.value !== selected.text || page.text !== selected.text ||
            !sameDocumentPath(page.path, selected.path)) return;
        const { selectionStart, selectionEnd, selectionDirection, scrollLeft, scrollTop } = element;
        const extended = { ...page, text: page.text + suffix };
        previewValue.current = extended;
        flushSync(() => setPreview(extended));
        // Setting a controlled value may place the caret at the new end.
        // Restore the live range and both scroll axes before the next paint.
        if (element === sourceRef.current && previewValue.current === extended) {
          element.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
          element.scrollLeft = scrollLeft;
          element.scrollTop = scrollTop;
        }
      };
      const continuation = continuePrefix(selected, suffix => {
        const area = sourceRef.current;
        if (area && token && token === previewToken.current && current() && !stream.signal.aborted) {
          appendAtBoundary(area, () => append(suffix), stream.signal);
        }
      });
      const stopStream = () => stream.abort();
      preparation.signal.addEventListener('abort', stopStream, { once: true });
      return { continuation, stop: () => { stopStream(); preparation.signal.removeEventListener('abort', stopStream); } };
    };
    const readSelected = async (selected: DocumentPreview) => {
      const session: SegmentReader = api;
      const { continuation, stop } = previewStream(selected);
      const resume = continuation ?? (selected.sessionId ? { sessionId: selected.sessionId, onSegment() {} } : undefined);
      try { return await session.readFile(selected.path, undefined, waitForBody, resume); }
      finally { stop(); }
    };
    let stopStartupStream: (() => void) | undefined;
    const showPreview = async (value: DocumentPreview) => {
      const saved = await (view ?? readDocumentView(value.path));
      if (!current()) return false;
      const page = usablePage(value, saved);
      if (native.current || preparing || activePreview || !page) return true;
      start();
      if (!request) return false;
      beforePreview.current = captureDocumentView();
      activePreview = beginPreview(page, request);
      if (initial && subscribeSegment) {
        const stream = previewStream(page);
        const unsubscribe = stream.continuation && subscribeSegment(stream.continuation.onSegment);
        stopStartupStream = () => { unsubscribe?.(); stream.stop(); };
      }
      const target = sourceRef.current;
      if (initial && target) {
        setPresentationFailure('');
        previewReceipt = presentation.present({ stage: 'body', target, name: page.name, anchor: (page.viewStart ?? 0) + (page.viewAnchor ?? 0) });
      }
      return current();
    };
    try {
      if (!staged) start();
      if (fetchPreview && !native.current) {
        const early = fetchPreview().then(value => value && current() ? showPreview(value) : true, () => true);
        // Only the coordinated startup session can safely serve both calls.
        // Older hosts have a destructive preview slot. A sibling must still
        // be authorized against the currently displayed path before opening.
        if (!initial || !startup?.startupFlow) await Promise.race([early, cancelled]);
        if (!current()) return 'cancelled';
      }
      if (loadingName && !startup?.startupPreview) waitForBody(loadingName);
      const target = await Promise.race([read(start, showPreview, waitForBody, readSelected), cancelled]);
      if (!current()) return 'cancelled';
      if (!target) return 'empty';
      if (view !== undefined && target.view === undefined) target.view = view;
      start();
      // A native picker may have been open while an in-flight editor action completed.
      if (revision !== editRevision.current && !await guardUnsaved()) return 'cancelled';
      if (!active || !request || !transition.isCurrent(request)) return 'cancelled';
      if (hasDocumentText(target.record.markdown) || target.record.binaryBase64) waitForBody(target.record.name);
      const ready = await Promise.race([loadDocument(target, request, preparation.signal, async () => {
        preparing = true;
        if (previewReceipt) {
          if (!await previewReceipt || !current()) return false;
          const page = previewValue.current;
          const targetElement = sourceRef.current;
          if (page && targetElement && matchesPreview(target.record, page)) {
            // The host may have acknowledged an earlier viewport while the
            // full read was still pending. Revalidate only if the user moved.
            if (!presentation.isCurrent() && !await presentation.present({ stage: 'body', target: targetElement, name: page.name })) return false;
            if (!current()) return false;
            acceptStartupBody();
          }
        }
        return current();
      }, focusInteraction), cancelled]);
      return ready === true ? 'opened' : 'cancelled';
    } finally {
      active = false;
      stopStartupStream?.();
      if (cancelOpen.current === cancel) cancelOpen.current = null;
      if (request) transition.finish(request);
      if (activePreview && !initial && previewToken.current === activePreview) {
        const previous = beforePreview.current;
        beforePreview.current = null;
        flushSync(() => clearPreview(activePreview));
        if (previous && sourceRef.current) {
          const offset = Number(sourceRef.current.dataset.offset || 0);
          restoreSourceScroll(sourceRef.current, { index: previous.anchor - offset, inset: previous.pageInset ?? 0, offset });
        }
      }
    }
  }
  const readRecord = (read: (waitForBody: DocumentBodyProgress) => Promise<OpenDocument>, preview?: () => Promise<DocumentPreview | null>) => readDocument(async (_start, _showPreview, waitForBody) => ({ record: await read(waitForBody) }), { preview });
  async function compareWithDisk() {
    const original = docRef.current;
    if (!original.path) return;
    const disk = await api.readFile(original.path, original.encoding);
    const comparison = [{ label: t('message.currentEdits'), text: markdownRef.current }, { label: t('message.diskVersion'), text: disk.markdown }];
    const base = recoveredBase.current?.baseMarkdown;
    if (base !== undefined) comparison.push({ label: t('message.draftBase'), text: base });
    await ask({ kind: 'confirm', title: t('message.compareTitle'), comparison, confirm: t('common.close'), cancel: t('common.back') });
  }
  async function saveNative(owner: NativeSource, saveAs: boolean, encoding?: string): Promise<boolean> {
    if (!nativeReady.current) return false;
    const before = await owner.snapshot();
    const { path, markdown, revision } = before.document;
    if (owner !== native.current || path !== docRef.current.path || revision !== docRef.current.revision) return false;
    const input = { path, markdown, saveAs, expectedRevision: revision, encoding, generation: before.generation, sequence: before.sequence };
    const saved = await api.saveFile(input).catch(error => {
      if (/文件已被外部修改|changed externally/i.test(errorText(error))) setDraftConflict(true);
      throw error;
    });
    if (!saved || owner !== native.current) return false;
    const after = await owner.snapshot();
    if (after.document.path !== saved.path || after.document.revision !== saved.revision || after.sequence < before.sequence) throw new Error(t('message.previewChanged'));
    cancelDraftTimer();
    const disk = { ...saved, markdown };
    docRef.current = disk;
    // Native save already retired its last acknowledged draft in the host.
    draftSlot.current = new DraftSlot(disk.path);
    setDoc(disk);
    setDraftConflict(false);
    setSelectedEncoding(saved.encoding || 'utf8');
    const changed = after.dirty || after.sequence !== before.sequence;
    if (changed) storeDraft(after.document.markdown, disk);
    notify(changed ? t('message.savedWithChanges') : t('message.saved'));
    return true;
  }
  async function saveDocument(saveAs = false, encoding?: string): Promise<boolean> {
    if (native.current) return saveNative(native.current, saveAs, encoding);
    const snapshot = markdownRef.current;
    const original = docRef.current;
    const slot = draftSlot.current;
    // A bounded first page is never a save source. The full read replaces it
    // before editing or saving becomes available.
    if (previewValue.current || draftGate.current) return false;
    if (formatForPath(original.name) === 'xmind') { notify(t('message.importWrite')); return false; }
    const base = recoveredBase.current;
    if (original.path && !saveAs && base && base.kind !== 'matching') {
      notify(t('message.conflict'), true);
      return false;
    }
    const expectedRevision = base ? base.baseRevision || undefined : original.revision || undefined;
    if (snapshot === original.markdown && pendingDraft.current) {
      cancelDraftTimer();
      await slot.remove();
      if (markdownRef.current !== snapshot) storeDraft(markdownRef.current, original);
    }
    const saved = await api.saveFile({ path: original.path, markdown: snapshot, saveAs, expectedRevision, encoding }).catch(error => {
      if (/文件已被外部修改|changed externally/i.test(errorText(error))) setDraftConflict(true);
      throw error;
    });
    if (!saved) return false;
    const next: OpenDocument = { ...saved, markdown: snapshot };
    cancelDraftTimer();
    recoveredBase.current = null;
    setDraftConflict(false);
    docRef.current = next;
    if (slot.path !== next.path) draftSlot.current = new DraftSlot(next.path);
    setDoc(next);
    setSelectedEncoding(next.encoding || 'utf8');
    if (!/\.txt$/i.test(next.name)) setReaderMode(false);
    if (plainDocument(next.name, markdownRef.current)) setMode(true);
    await slot.remove().catch(error => notify(t('message.savedDraftError', { error: errorText(error) }), true));
    storeDraft(markdownRef.current, next);
    saveDocumentView();
    api.setDirty({ dirty: markdownRef.current !== snapshot, name: next.name });
    notify(markdownRef.current === snapshot ? t('message.saved') : t('message.savedWithChanges'));
    workspaceTreeSequence.current++;
    try { setWorkspace(await api.refreshWorkspace()); } catch { /* The saved file remains valid if the directory cannot refresh. */ }
    return true;
  }
  async function guardUnsaved(): Promise<boolean> {
    while (true) {
      const current = await native.current?.snapshot();
      if (current ? !current.dirty : markdownRef.current === docRef.current.markdown) return true;
      const revision = editRevision.current;
      if (preferencesRef.current.saveOnSwitch && docRef.current.path && !draftConflict) {
        if (!await saveDocument()) return false;
        continue;
      }
      setNativeConfirmation(true);
      const choice = await api.confirmUnsaved({ name: docRef.current.name }).finally(() => setNativeConfirmation(false));
      if (choice === 'cancel') return false;
      if (choice === 'save') {
        if (!await saveDocument(draftConflict)) return false;
        continue;
      }
      if (revision !== editRevision.current) continue;
      if (current && current.sequence !== (await native.current?.snapshot())?.sequence) continue;
      nativeDiscard.current = current?.sequence ?? null;
      discardOnSwitch.current = docRef.current;
      break;
    }
    return true;
  }
  async function reopenEncoding() {
    if (!docRef.current.path || !await guardUnsaved()) return;
    if (await readRecord(() => api.readFile(docRef.current.path!, selectedEncoding)) === 'opened') notify(t('message.reopenedEncoding'));
  }
  async function run(label: string, operation: () => Promise<unknown>, feedback?: OpenFeedback) {
    if (busyRef.current || dialogPending.current) return;
    const generation = documentGeneration.current;
    const focus = document.activeElement as HTMLElement | null;
    const sequence = ++busySequence.current;
    const feedbackSequence = feedback ? ++openFeedbackSequence.current : openFeedbackSequence.current;
    busyRef.current = true;
    setBusy(label);
    if (feedback) setOpenFeedback(feedback);
    try { await operation(); }
    catch (error) { notify(errorText(error), true); }
    finally {
      busyRef.current = false;
      setBusy('');
      discardOnSwitch.current = null;
      if (feedback && feedbackSequence === openFeedbackSequence.current) setOpenFeedback(null);
      if ((quietOpen(label) || label === 'closing') && focus !== document.body) requestAnimationFrame(() => {
        if (sequence === busySequence.current && generation === documentGeneration.current && document.activeElement === document.body && focus?.isConnected) focus.focus({ preventScroll: true });
      });
    }
  }
  function sourceSelection(target: HTMLTextAreaElement): CaretRange {
    const base = Number(target.dataset.offset || 0);
    const raw = markdownRef.current;
    const projection = target.dataset.paged !== 'true' && raw.includes('\r') ? richRenderer.current!.lineEndingProjection(raw) : null;
    const from = base + (projection?.toRaw(target.selectionStart) ?? target.selectionStart);
    const to = base + (projection?.toRaw(target.selectionEnd) ?? target.selectionEnd);
    return target.selectionDirection === 'backward' ? { anchor: to, head: from, direction: 'backward' }
      : { anchor: from, head: to, direction: target.selectionDirection };
  }
  function revealInSource(target: HTMLTextAreaElement, from: number, to = from, align: 'start' | 'center' = 'start', direction: CaretRange['direction'] = 'none', caret = from) {
    const raw = markdownRef.current;
    if (target.dataset.paged !== 'true' && raw.includes('\r')) {
      const { toText } = richRenderer.current!.lineEndingProjection(raw);
      revealSourceRange(target, toText(from), toText(to), align, direction, toText(caret));
    } else revealSourceRange(target, from, to, align, direction, caret);
  }
  function mapSelection(doc: PMNode, markdown: string, codec: Parameters<typeof createSelectionMap>[2]) {
    const cached = selectionMap.current;
    if (cached?.doc === doc && cached.markdown === markdown) return cached.map;
    const map = richRenderer.current!.createSelectionMap(doc, markdown, codec);
    selectionMap.current = { doc, markdown, map };
    return map;
  }
  async function changeSource() {
    const value = markdownRef.current;
    if (formatForPath(docRef.current.name) === 'html' && value.length <= LARGE_TEXT) { setShowHtmlPreview(value => !value); return; }
    if (plainDocument(docRef.current.name, value)) { notify(t('message.plainDocument')); return; }
    await richRenderer.load();
    const editor = ensureEditor();
    if (!editor.markdown) return;
    const generation = documentGeneration.current;
    const navigation = { document: generation, sequence: ++navigationSequence.current };
    const { doc, selection } = editor.view.state;
    const saved = modeBookmark.current;
    const reusable = saved && saved.document === generation && saved.markdown === value && saved.richDoc === doc && saved.richVersion === richSelectionVersion.current;
    saveDocumentView();
    if (sourceMode.current) {
      const target = sourceRef.current;
      if (!target) return;
      const range = sourceSelection(target);
      const sameRange = reusable && saved.source.anchor === range.anchor && saved.source.head === range.head;
      if (richMarkdown.current !== value) setEditorMarkdown(editor, value);
      modeRestore.current = { ...navigation, source: false, range, reuse: sameRange ? saved : undefined };
      setMode(false);
    } else {
      const { anchor, head } = selection;
      let range: CaretRange;
      if (reusable && saved.rich.anchor === anchor && saved.rich.head === head) range = saved.source;
      else {
        const mapper = mapSelection(doc, value, editor.markdown);
        const sourceAnchor = mapper.toSource(anchor);
        range = { anchor: sourceAnchor, head: head === anchor ? sourceAnchor : mapper.toSource(head) };
      }
      modeRestore.current = { ...navigation, source: true, range };
      setMode(true);
    }
    setModeRestoreTick(tick => tick + 1);
    void nextPaint().then(() => saveDocumentView());
  }
  async function newDocument(imported?: { name: string; markdown: string }) {
    if (!await guardUnsaved()) return;
    const name = await ask({ kind: 'new', title: imported ? t('message.importTitle') : t('message.newTitle'), body: imported ? t('message.importBody') : t('message.newBody'), label: t('message.fileName'), initial: imported?.name || t('editor.untitled'), confirm: imported ? t('message.import') : t('message.create'), validate: value => !value.trim() ? t('message.nameRequired') : /[\\/:*?"<>|]/.test(value) || /^\.+$/.test(value.trim()) ? t('message.nameInvalid') : null });
    if (!name) return;
    const baseName = imported && !/\.(?:md|markdown|mdown|mkd)$/i.test(name) ? name + '.md' : name;
    const created = await api.createFile({ name: baseName, markdown: imported?.markdown || '' });
    workspaceTreeSequence.current++;
    setWorkspace(created.workspace);
    await loadDocument({ record: created.document });
    requestAnimationFrame(() => { if (sourceMode.current) sourceRef.current?.focus(); else editorRef.current?.commands.focus(); });
  }
  function focusDocumentBody() {
    if (native.current) { native.current.dispatch({ action: 'focus' }); return; }
    requestAnimationFrame(() => {
      if (sourceMode.current) sourceRef.current?.focus({ preventScroll: true });
      else editor?.commands.focus();
    });
  }
  function focusOpenedEditor() {
    const pending = openedEditorFocus.current;
    if (!pending || !startupRevealed.current || !document.hasFocus()) return;
    const current = docRef.current;
    const active = document.activeElement;
    if (pending.generation !== documentGeneration.current || !current.path || !sameDocumentPath(pending.path, current.path)
      || (active && active !== document.body && active !== document.documentElement)) {
      openedEditorFocus.current = null;
      return;
    }
    if (!current.revision || !acceptsEdits(pending.generation)) return;
    const rich = editorRef.current;
    const target = sourceMode.current ? sourceRef.current : rich?.view.dom;
    if (!target?.isConnected || !target.getClientRects().length) return;
    if (target instanceof HTMLTextAreaElement ? target.readOnly || target.disabled : !target.isContentEditable) return;
    openedEditorFocus.current = null;
    if (target instanceof HTMLTextAreaElement) {
      const { scrollLeft, scrollTop } = target;
      // The browser scrolls to the caret when typing. Keep it off any
      // clipped line above the first fully visible row.
      if (target.selectionStart === target.selectionEnd) {
        const caret = scrollTop > 0 ? captureSourceScroll(target, 'fully-visible').index : 0;
        target.setSelectionRange(caret, caret);
      }
      target.focus({ preventScroll: true });
      target.scrollLeft = scrollLeft;
      target.scrollTop = scrollTop;
      return;
    }
    const scroll = document.getElementById('document-scroll');
    const scrollTop = scroll?.scrollTop ?? 0;
    if (rich && scroll && scrollTop > 0) {
      const bounds = target.getBoundingClientRect();
      const position = rich.view.posAtCoords({ left: bounds.left + 8, top: Math.max(bounds.top, scroll.getBoundingClientRect().top) + 2 });
      if (!position || !rich.commands.setTextSelection(position.pos)) return;
    }
    target.focus({ preventScroll: true });
    if (scroll && scroll.scrollTop !== scrollTop) scroll.scrollTop = scrollTop;
  }
  async function openFile(path?: string, previewEligible = false) {
    if (path && docRef.current.path && sameDocumentPath(path, docRef.current.path)) { focusDocumentBody(); return; }
    if (!await guardUnsaved()) return;
    if (path) await readRecord(
      waitForBody => api.readFile(path, undefined, waitForBody),
      previewEligible && api.readDocumentPreview ? () => api.readDocumentPreview!({ path }) : undefined,
    );
    else await readDocument(async (start, showPreview, waitForBody, readSelected) => {
      if (!api.openFileProgressively) {
        const record = await api.openFile(start);
        return record && { record };
      }
      const selection = await api.openFileProgressively(start, waitForBody);
      if (!selection) return null;
      if (selection.kind === 'full') return { record: selection.document };
      if (!await showPreview(selection.document)) return null;
      return { record: await readSelected(selection.document) };
    }, { staged: true });
  }
  async function openSibling(path: string, previewEligible = false) {
    const currentPath = docRef.current.path;
    if (!currentPath || !api.openSiblingDocument) return;
    // A repeat activation only returns focus to the existing buffer.
    if (sameDocumentPath(currentPath, path)) { focusDocumentBody(); return; }
    if (!await guardUnsaved()) return;
    if (docRef.current.path !== currentPath) {
      notify(t('message.directoryChanged'));
      return;
    }
    const sibling = path;
    await readRecord(async waitForBody => {
      await siblings.synchronize();
      return api.openSiblingDocument!(currentPath, sibling, waitForBody);
    }, previewEligible && api.readDocumentPreview ? async () => {
      // The host validates sibling access against the displayed document, so
      // make sure the directory list has handed off the current path first.
      await siblings.synchronize();
      return api.readDocumentPreview!({ path: sibling, displayedPath: currentPath });
    } : undefined);
  }
  function openFromTree(path: string, previewEligible: boolean) {
    const current = docRef.current.path;
    // Do not promise a read for a repeat activation; that path only focuses.
    const feedback = current && sameDocumentPath(current, path) ? undefined : { path, surface: 'row' as const };
    void run('opening', () => showDirectory ? openSibling(path, previewEligible) : openFile(path, previewEligible), feedback);
  }
  function openFromControl() {
    if (settingsOpen || dialog) return;
    void run('opening', () => openFile(), { path: null, surface: 'open' });
  }
  async function openWorkspace() {
    if (!await guardUnsaved()) return;
    await readDocument(async start => {
      const next = await api.chooseWorkspace(start);
      if (!next) return null;
      const { selection, ...workspace } = next;
      return {
        record: workspace.document || EMPTY,
        authorize: selection && api.commitWorkspaceSelection ? () => api.commitWorkspaceSelection!(selection, docRef.current.path) : undefined,
        commitContext: () => {
          workspaceTreeSequence.current++;
          setWorkspace(workspace);
        },
      };
    }, { staged: true, cancellable: false });
  }
  async function editorHTML(embedImages = false, inlineColors = false) {
    const value = markdownRef.current;
    const record = docRef.current;
    const format = formatForPath(record.name);
    if (value.length > LARGE_TEXT) throw new Error(t('message.longExport'));
    if (format === 'html') return { html: await (await htmlRenderer.load()).renderHtmlBody(value, embedImages ? resolveHtmlImage : undefined) };
    const { escapeHTML, markdownProjection, DOMSerializer, highlightCodeDOM, codeHighlightStylesheet,
      createFormatPlaceholder, getFormatStylesheet, renderFormatPlaceholders } = await richRenderer.load();
    const template = document.createElement('template');
    if (format === 'xmind') template.innerHTML = specialRenderer.current!.xmindDocumentHTML(xmind);
    else if (format === 'mermaid') template.content.append(createFormatPlaceholder(document, { kind: 'diagram', language: 'mermaid', source: value }));
    else if (plainDocument(record.name, value)) template.innerHTML = `<pre class="markdown-source">${escapeHTML(value)}</pre>`;
    else {
      const editor = ensureEditor();
      const content = sourceMode.current && editor.markdown ? editor.schema.nodeFromJSON(editor.markdown.parse(markdownProjection(value).text)).content : editor.state.doc.content;
      template.content.appendChild(DOMSerializer.fromSchema(editor.schema).serializeFragment(content, { document: template.content.ownerDocument }));
    }
    if (embedImages) {
      for (const image of template.content.querySelectorAll('img')) {
        const src = image.getAttribute('src') || '';
        if (src && !src.startsWith('data:')) { try { const resolved = await api.resolveImage({ documentPath: record.path, src }); if (resolved) image.setAttribute('src', resolved); } catch { /* The export host handles unavailable images. */ } }
      }
    }
    const { css } = await renderFormatPlaceholders(template.content, { theme, locale });
    const formatsCSS = format === 'xmind' ? await getFormatStylesheet() : css;
    const highlighted = await highlightCodeDOM(template.content, { inlineColors });
    const stylesheet = [formatsCSS, highlighted && !inlineColors ? codeHighlightStylesheet : ''].filter(Boolean).join('\n');
    return { html: template.innerHTML, stylesheet: stylesheet || undefined };
  }
  async function exportDocument(format: 'html' | 'pdf' | 'print') {
    if (exportRef.current) exportRef.current.open = false;
    if (format === 'html' && formatForPath(docRef.current.name) === 'html') { await saveDocument(true); return; }
    const title = docRef.current.name.replace(/\.[^.]+$/, '');
    const lang = formatForPath(docRef.current.name) === 'html' ? htmlRenderer.current!.htmlDocumentLanguage(markdownRef.current) || locale : locale;
    const result = await api.exportFile({ format, title, lang, ...await editorHTML(true) });
    if (result) notify(format === 'print' ? t('message.printed') : t('message.exported', { format: format.toUpperCase(), path: result.path }));
  }
  async function insertLink() {
    if (!editor || sourceMode.current || !acceptsEdits()) return;
    const generation = documentGeneration.current;
    const href = await ask({ kind: 'link', title: editor.isActive('link') ? t('message.editLink') : t('message.insertLink'), body: t('message.linkBody'), label: t('message.linkAddress'), initial: editor.getAttributes('link').href || 'https://', confirm: t('message.linkApply'), validate: value => value.trim() && !/^(?:https?:\/\/\S+|mailto:\S+|#[^\s]+)$/i.test(value.trim()) ? t('message.linkInvalid') : null });
    if (href === null || !acceptsEdits(generation) || sourceMode.current) return;
    if (!href) editor.chain().focus().extendMarkRange('link').unsetLink().run();
    else if (editor.state.selection.empty && !editor.isActive('link')) editor.chain().focus().insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).run();
    else editor.chain().focus().extendMarkRange('link').setLink({ href }).run();
  }
  async function insertImage() {
    if (!acceptsEdits()) return;
    const generation = documentGeneration.current;
    const [image, { markdownDestination }] = await Promise.all([api.pickImage({ documentPath: docRef.current.path }), richRenderer.load()]);
    if (!image || !acceptsEdits(generation)) return;
    if (sourceMode.current) insertSourceText(`![${image.alt.replace(/[\\\[\]]/g, '\\$&')}](${markdownDestination(image.src)})`);
    else editor?.chain().focus().setImage(image).run();
  }
  async function pastePlain() {
    if (!acceptsEdits()) return;
    const generation = documentGeneration.current;
    const text = await api.readClipboard();
    if (!acceptsEdits(generation)) return;
    if (sourceMode.current) insertSourceText(text);
    else if (editor) editor.view.dispatch(editor.state.tr.insertText(text));
  }
  function insertSourceText(text: string) {
    if (!acceptsEdits()) return;
    const target = sourceRef.current;
    const owner = native.current;
    if (owner?.state) {
      const { anchor, head } = owner.state.selection;
      void owner.replace(Math.min(anchor, head), Math.max(anchor, head), text, markdownRef.current).catch(error => notify(errorText(error), true));
      return;
    }
    const range = target ? sourceSelection(target) : { anchor: markdownRef.current.length, head: markdownRef.current.length };
    const from = Math.min(range.anchor, range.head), to = Math.max(range.anchor, range.head);
    const generation = documentGeneration.current;
    const value = markdownRef.current.slice(0, from) + text + markdownRef.current.slice(to);
    updateMarkdown(value);
    requestAnimationFrame(() => { if (acceptsEdits(generation) && sourceRef.current) { sourceRef.current.focus(); revealInSource(sourceRef.current, from + text.length); } });
  }
  function selectedMarkdown() {
    if (sourceMode.current) {
      const target = sourceRef.current;
      if (target && target.selectionStart !== target.selectionEnd) {
        const { anchor, head } = sourceSelection(target);
        return markdownRef.current.slice(Math.min(anchor, head), Math.max(anchor, head));
      }
      return markdownRef.current;
    }
    if (!editor || editor.state.selection.empty) return markdownRef.current;
    const fragment = editor.state.doc.slice(editor.state.selection.from, editor.state.selection.to).content;
    return editor.markdown?.serialize({ type: 'doc', content: fragment.toJSON() }) || editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to);
  }
  function clipboardSelection() {
    const generation = documentGeneration.current;
    if (sourceMode.current && !sourceRef.current) return null;
    if (sourceMode.current && sourceRef.current) {
      const target = sourceRef.current, value = markdownRef.current;
      const { anchor, head } = sourceSelection(target);
      let from = Math.min(anchor, head), to = Math.max(anchor, head);
      if (from === to && preferencesRef.current.lineWiseCopyCut) { from = value.lastIndexOf('\n', from - 1) + 1; const next = value.indexOf('\n', to); to = next < 0 ? value.length : next + 1; }
      return { text: value.slice(from, to), markdown: value.slice(from, to), html: '', remove: () => {
        if (!acceptsEdits(generation) || markdownRef.current !== value || !sourceMode.current) return;
        updateMarkdown(value.slice(0, from) + value.slice(to));
        requestAnimationFrame(() => { if (acceptsEdits(generation) && sourceRef.current) { sourceRef.current.focus(); revealInSource(sourceRef.current, from); } });
      } };
    }
    if (editor) {
      let { from, to } = editor.state.selection;
      if (from === to && preferencesRef.current.lineWiseCopyCut) { from = editor.state.selection.$from.start(); to = editor.state.selection.$from.end(); }
      const fragment = editor.state.doc.slice(from, to).content;
      const { DOMSerializer, highlightReadyCodeDOM } = richRenderer.current!;
      const container = document.createElement('template'); container.content.appendChild(DOMSerializer.fromSchema(editor.schema).serializeFragment(fragment, { document: container.content.ownerDocument }));
      highlightReadyCodeDOM(container.content, { inlineColors: true });
      const model = editor.state.doc;
      return { text: model.textBetween(from, to, '\n'), markdown: editor.markdown?.serialize({ type: 'doc', content: fragment.toJSON() }) || '', html: container.innerHTML, remove: () => {
        if (!acceptsEdits(generation) || editor.state.doc !== model || sourceMode.current) return;
        editor.view.dispatch(editor.state.tr.delete(from, to));
      } };
    }
    return null;
  }
  async function revertDocument() {
    if (!docRef.current.path) { notify(t('message.openOrSave')); return; }
    if (markdownRef.current !== docRef.current.markdown && !await ask({ kind: 'confirm', title: t('message.reloadTitle'), body: t('message.reloadBody'), confirm: t('common.reload'), cancel: t('common.cancel') })) return;
    discardOnSwitch.current = docRef.current;
    const path = docRef.current.path;
    if (path && await readDocument(async (_start, _showPreview, waitForBody) => ({ record: await api.readFile(path, undefined, waitForBody), view: null })) === 'opened') notify(t('message.reloaded'));
  }
  function selectText(kind: 'all' | 'line' | 'word') {
    if (sourceMode.current && sourceRef.current) {
      const target = sourceRef.current, value = markdownRef.current, base = Number(target.dataset.offset || 0);
      const range = sourceSelection(target);
      const caret = Math.min(range.anchor, range.head);
      let from = base, to = target.dataset.paged === 'true' ? base + target.value.length : value.length;
      if (kind === 'line') { from = value.lastIndexOf('\n', caret - 1) + 1; const next = value.indexOf('\n', caret); to = next < 0 ? value.length : next; }
      if (kind === 'word') { from = caret - (value.slice(0, caret).match(/[\p{L}\p{N}_]+$/u)?.[0].length || 0); to = caret + (value.slice(caret).match(/^[\p{L}\p{N}_]+/u)?.[0].length || 0); }
      target.focus(); revealInSource(target, from, to);
    } else if (editor) {
      if (kind === 'all') editor.chain().focus().selectAll().run();
      else { const resolved = editor.state.selection.$from; const parentText = resolved.parent.textContent; let from = resolved.start(), to = resolved.end(); if (kind === 'word') { const offset = resolved.parentOffset; from += offset - (parentText.slice(0, offset).match(/[\p{L}\p{N}_]+$/u)?.[0].length || 0); to = resolved.start() + offset + (parentText.slice(offset).match(/^[\p{L}\p{N}_]+/u)?.[0].length || 0); } editor.chain().focus().setTextSelection({ from, to }).run(); }
    }
  }
  function showFind() {
    if (formatForPath(docRef.current.name) === 'xmind') return;
    restoreReaderAfterFind.current = false;
    setFindOpen(true);
    setFocused(false);
    findRef.current?.focus();
    findRef.current?.select();
  }
  function closeFind() {
    if (!findOpen) return;
    restoreReaderAfterFind.current = readingMode.current;
    setFindOpen(false);
  }
  useLayoutEffect(() => {
    if (findOpen) { findRef.current?.focus(); findRef.current?.select(); }
  }, [findOpen]);
  useLayoutEffect(() => {
    if (findOpen || busy || !restoreReaderAfterFind.current) return;
    restoreReaderAfterFind.current = false;
    if (readingMode.current) sourceRef.current?.focus({ preventScroll: true });
  }, [findOpen, busy]);
  function navigateMatch(delta: number) {
    if (!matches.length) return;
    const index = (currentMatch + delta + matches.length) % matches.length;
    setMatchIndex(index);
    jumpToMatch(index);
  }
  function jumpToMatch(index: number) {
    if (sourceMode.current) {
      const match = sourceMatches[index];
      if (!match) return;
      if (native.current) { native.current.navigate(match.from, match.to); return; }
      withSource(target => { target.focus({ preventScroll: true }); revealInSource(target, match.from, match.to, 'center'); });
    } else {
      const match = richMatches[index];
      if (match && editor) editor.chain().setTextSelection(match).scrollIntoView().run();
    }
  }
  function replaceMatch(all = false) {
    if (!acceptsEdits()) { notify(t('message.replaceReadOnly'), true); return; }
    if (!query || !matches.length) return;
    if (all && largeText && sourceMatches.length >= 10000) { notify(t('message.replaceLimit'), true); return; }
    if (sourceMode.current) {
      let next = markdownRef.current;
      const targets = all ? sourceMatches : [sourceMatches[currentMatch]];
      const chunks: string[] = [];
      let offset = 0;
      for (const match of targets) { chunks.push(next.slice(offset, match.from), replacement); offset = match.to; }
      chunks.push(next.slice(offset));
      next = chunks.join('');
      if (native.current) {
        const from = targets[0].from, to = targets.at(-1)!.to;
        const change = next.slice(from, next.length - (markdownRef.current.length - to));
        void native.current.replace(from, to, change, markdownRef.current).catch(error => notify(errorText(error), true));
      } else updateMarkdown(next);
    } else if (editor) {
      const targets = all ? richMatches : [richMatches[currentMatch]];
      let transaction = editor.state.tr;
      for (const match of [...targets].reverse()) transaction = transaction.insertText(replacement, match.from, match.to);
      editor.view.dispatch(transaction);
    }
    if (all) setMatchIndex(0);
    notify(all ? t('message.replacedCount', { count: matches.length }) : t('message.replacedCurrent'));
  }
  function jumpToHeading(index: number) {
    if (largeText && (longOutline.text !== markdownRef.current || longOutline.generation !== documentGeneration.current)) return;
    const heading = headings[index];
    if (!heading) return;
    setActiveHeading(index);
    const sequence = ++navigationSequence.current;
    const document = docRef.current;
    const text = markdownRef.current;
    if (native.current) native.current.navigate(heading.offset);
    else if (sourceMode.current) {
      withSource(target => {
        target.focus({ preventScroll: true });
        requestAnimationFrame(() => {
          if (sequence === navigationSequence.current && docRef.current === document && markdownRef.current === text && sourceMode.current && target === sourceRef.current) revealInSource(target, heading.offset);
        });
      });
    } else if (editor) {
      // PM ignores scrollToSelection when the DOM selection is outside the editor.
      // Focus without implicit scrolling, then reveal the actual heading in our scroller.
      // https://prosemirror.net/docs/ref/#view.EditorView.nodeDOM
      editor.chain().focus(null, { scrollIntoView: false }).setTextSelection(heading.offset).run();
      requestAnimationFrame(() => {
        if (sequence !== navigationSequence.current || docRef.current !== document || sourceMode.current || editor.isDestroyed) return;
        const scroller = editor.view.dom.closest<HTMLElement>('#document-scroll');
        if (!scroller) return;
        const node = editor.view.nodeDOM(heading.offset - 1);
        const top = node instanceof Element ? node.getBoundingClientRect().top : editor.view.coordsAtPos(heading.offset).top;
        scroller.scrollTo({ top: scroller.scrollTop + top - scroller.getBoundingClientRect().top - 32, behavior: 'instant' });
      });
    }
    if (window.innerWidth < 800) setSidebar(false);
  }
  const actions = useRef<(action: MenuAction | SettingsMenuAction) => void>(() => {});
  actions.current = (action: MenuAction | SettingsMenuAction) => {
    if (action === 'close-request') {
      if (!closing.current && !pendingClose.current) {
        pendingClose.current = true;
        // Abort only a cancellable read, never a save, draft decision or
        // authorized commit. The close effect still checks the live owner.
        cancelOpen.current?.();
        setCloseTick(tick => tick + 1);
      }
      return;
    }
    if (action === 'preferences' || action.startsWith('preferences:')) { openSettings(action.startsWith('preferences:') ? action.slice(12) as PreferenceSection : 'files'); return; }
    if (settingsOpen || dialog) return;
    if (!acceptsEdits() && (['cut-auto', 'paste-plain', 'delete-selection'].includes(action)
      || /^(heading|paragraph|format):/.test(action))) return;
    if (action.startsWith('theme:')) { changePreferences({ theme: action.slice(6) }); return; }
    if (action.startsWith('recent:')) { void run('opening', async () => { if (await guardUnsaved()) await readRecord(waitForBody => api.openRecentFile(action.slice(7), waitForBody)); }); return; }
    if (action.startsWith('heading:') || action.startsWith('paragraph:') || action.startsWith('format:')) {
      if (formatForPath(docRef.current.name) === 'html') return;
      if (action === 'format:link') { void run('editing-link', insertLink); return; }
      if (action === 'format:image') { void run('inserting-image', insertImage); return; }
      if (action === 'paragraph:math-block') {
        if (plainDocument(docRef.current.name, markdownRef.current)) return;
        const formula = '$$\nx^2 + y^2 = z^2\n$$';
        if (sourceMode.current) insertSourceText(`\n\n${formula}\n\n`);
        else editor?.chain().focus().insertContent(formula, { contentType: 'markdown' }).run();
        return;
      }
      if (editor && !sourceMode.current) richRenderer.current!.executeEditorCommand(editor, action);
      return;
    }
    switch (action) {
      case 'new': void run('creating', newDocument); break;
      case 'open': void run('opening', () => openFile()); break;
      case 'folder': void run('opening-workspace', openWorkspace); break;
      case 'save': void run('saving', () => saveDocument()); break;
      case 'save-as': void run('saving-as', () => saveDocument(true)); break;
      case 'export-html': void run('exporting-html', () => exportDocument('html')); break;
      case 'export-pdf': void run('exporting-pdf', () => exportDocument('pdf')); break;
      case 'print': void run('printing', () => exportDocument('print')); break;
      case 'revert': void run('reloading', revertDocument); break;
      case 'reveal': if (doc.path) void run('revealing', () => api.revealFile(doc.path!)); else notify(t('message.saveFirst')); break;
      case 'copy-path': void run('copying', async () => { await api.writeClipboard({ text: doc.path || '' }); notify(doc.path ? t('message.pathCopied') : t('message.unsaved')); }); break;
      case 'copy-markdown': void run('copying', async () => { await api.writeClipboard({ text: selectedMarkdown() }); notify(t('message.markdownCopied')); }); break;
      case 'copy-html': void run('copying', async () => { const { html } = await editorHTML(false, true); await api.writeClipboard({ text: html, html }); notify(t('message.htmlCopied')); }); break;
      case 'copy-auto':
      case 'cut-auto': { const selected = clipboardSelection(); if (selected?.text) void api.writeClipboard(preferencesRef.current.copyMarkdownByDefault ? { text: selected.markdown } : { text: selected.text, html: selected.html }).then(() => { if (action === 'cut-auto') selected.remove(); }).catch(error => notify(errorText(error), true)); break; }
      case 'paste-plain': void pastePlain().catch(error => notify(errorText(error), true)); break;
      case 'delete-selection': if (sourceMode.current) insertSourceText(''); else editor?.chain().focus().deleteSelection().run(); break;
      case 'select-all': selectText('all'); break;
      case 'select-line': selectText('line'); break;
      case 'select-word': selectText('word'); break;
      case 'jump-top': if (native.current) native.current.navigate(0); else if (sourceMode.current) withSource(target => { target.focus(); revealInSource(target, 0); }); else editor?.commands.focus('start'); break;
      case 'jump-bottom': if (native.current) native.current.navigate(markdownRef.current.length); else if (sourceMode.current) withSource(target => { target.focus(); revealInSource(target, markdownRef.current.length); }); else editor?.commands.focus('end'); break;
      case 'quick-reference': void run('opening-reference', async () => { if (await guardUnsaved()) await readRecord(async () => ({ path: null, name: t('editor.reference'), markdown: await api.getReference(), revision: '' })); }); break;
      case 'find': showFind(); break;
      case 'find-next': if (findOpen) navigateMatch(1); else showFind(); break;
      case 'find-previous': if (findOpen) navigateMatch(-1); else showFind(); break;
      case 'replace': showFind(); if (acceptsEdits()) setReplaceOpen(true); break;
      case 'source': void run('switching', changeSource); break;
      case 'focus': changeFocusMode(!focused); break;
      case 'theme': changePreferences({ theme: theme === 'light' ? 'night' : 'paper' }); break;
      case 'typewriter': changePreferences({ typewriter: !preferences.typewriter }); break;
      case 'spellcheck': changePreferences({ spellcheck: !preferences.spellcheck }); break;
      case 'always-on-top': changePreferences({ alwaysOnTop: !preferences.alwaysOnTop }); break;
      case 'show-toolbar': changePreferences({ showToolbar: !preferences.showToolbar }); break;
      case 'show-statusbar': changePreferences({ showStatusBar: !preferences.showStatusBar }); break;
      case 'sidebar': setSidebar(value => !value); break;
      case 'outline':
        if (reading && plainText) {
          preserveReaderScroll();
          setReaderOutline(value => !value);
        } else if (sidebar && sidebarTab === 'outline' && preferences.showOutline && !focused) {
          setSidebarTab('files');
        } else {
          if (!preferences.showOutline) changePreferences({ showOutline: true });
          setFocused(false);
          setSidebar(true);
          setSidebarTab('outline');
        }
        break;

    }
  };

  useEffect(() => {
    if (!pendingClose.current || busyRef.current || dialogPending.current || settingsOpen) return;
    pendingClose.current = false;
    const captured = preferencesRef.current.rememberRecent ? captureDocumentView() : null;
    closing.current = true;
    void run('closing', async () => {
      if (!await guardUnsaved()) return;
      const discarded = Boolean(discardOnSwitch.current);
      const current = await native.current?.snapshot();
      if (current?.dirty && (!discarded || current.sequence !== nativeDiscard.current)) throw new Error(t('message.previewChanged'));
      const record = docRef.current;
      // A discarded buffer may have shifted the anchor relative to the disk.
      // Only publish a uniquely remapped position, never the stale offset.
      const view = !preferencesRef.current.rememberRecent ? null : current?.view ?? (discarded && captured
        ? locateView(record, { ...captured, revision: 'discarded' }) : captured && { ...captured, revision: record.revision });
      if (!current) await discardDraftOnSwitch();
      if (startup?.startupFlow) {
        const host: RendererHost = api;
        await host.finishClose({ generation: current?.generation ?? hostGeneration.current, sequence: current?.sequence ?? editRevision.current,
          path: record.path, revision: record.revision, view, discarded });
      } else {
        if (record.path && view) await api.setDocumentView?.(record.path, view).catch(() => {});
        await api.finishClose();
      }
    }).finally(() => { closing.current = false; });
  }, [closeTick, busy, dialog, settingsOpen]);

  useEffect(() => () => native.current?.dispose(), []);
  useLayoutEffect(() => {
    if (nativeActive && nativeSlot.current && nativeReady.current) return native.current?.observe(nativeSlot.current);
  }, [nativeActive, committedGeneration, stagedSurface]);
  async function connectNative(requests: OpenFileRequest[]) {
    const flow = startup?.startupFlow;
    if (!flow || flow.surface !== 'native') throw new Error(t('message.previewChanged'));
    // A second activation can arrive between the native reveal and attachment.
    // Only the original request identifies the installed document. It may
    // already have been dismissed if this renderer is reconnecting.
    const requested = requests.find(item => item.id === flow.requestId);
    const { NativeSource } = await import('./native-source');
    native.current?.dispose();
    nativeReady.current = false;
    const owner: NativeSource = new NativeSource(api, flow.generation, (next, changed) => {
      if (native.current !== owner || !nativeReady.current) return;
      setNativeState(next);
      if (!changed) return;
      const value = next.document.markdown;
      editRevision.current++;
      markdownRef.current = value;
      setMarkdown(value);
      if (!closing.current && next.document.revision === docRef.current.revision) storeDraft(value);
    }, error => notify(errorText(error), true));
    native.current = owner;
    const current = await owner.connect();
    const target = requested ?? current.document;
    if (!target.path || !sameDocumentPath(current.document.path, target.path) || native.current !== owner) throw new Error(t('message.previewChanged'));
    // Only the host may select the native route, after the draft and file
    // identity checks. A failed attachment never installs a second editor.
    nativeReady.current = true;
    flushSync(() => {
      documentGeneration.current = flow.generation;
      docRef.current = current.document;
      draftSlot.current = new DraftSlot(current.document.path);
      markdownRef.current = current.document.markdown;
      setDoc(current.document);
      setMarkdown(current.document.markdown);
      setNativeState(current);
      setSelectedEncoding(current.document.encoding || 'utf8');
      setMode(true);
      setReaderMode(current.view.mode === 'reading');
      setCommittedGeneration(flow.generation);
      deferredTree.current = true;
      document.documentElement.dataset.inkstoneReady = 'true';
      acceptStartupBody();
    });
    if (!pendingClose.current && current.view.mode !== 'reading') await owner.enableAfterLayout();
    if (native.current === owner && !pendingClose.current) document.documentElement.dataset.inkstonePresented = 'true';
    const related = requests.filter(item => sameDocumentPath(item.path, target.path));
    for (const item of related) await api.dismissOpenRequest(item.id).catch(() => {});
    setOpenRequests(previous => previous.filter(item => !related.some(done => done.id === item.id)));
  }
  const initialized = useRef(false);
  useLayoutEffect(() => {
    const pending = modeRestore.current;
    if (!pending || busy || dialog || !editor?.markdown) return;
    modeRestore.current = null;
    if (pending.sequence !== navigationSequence.current || pending.document !== documentGeneration.current || pending.source !== sourceMode.current) return;
    const { anchor, head, direction } = pending.range;
    const value = markdownRef.current;
    const view = editor.view;
    if (pending.source) {
      const target = sourceRef.current;
      if (!target) return;
      target.focus({ preventScroll: true });
      revealInSource(target, Math.min(anchor, head), Math.max(anchor, head), 'center', direction ?? (head < anchor ? 'backward' : 'forward'), head);
    } else {
      // Updating editability and focusing can flush ProseMirror's DOM observer.
      // Resolve the source range on the exact document owned by the new transaction.
      editor.setEditable(true, false);
      view.focus();
      const transaction = view.state.tr;
      let selection;
      if (pending.reuse?.markdown === value && pending.reuse.richDoc.eq(transaction.doc)) {
        selection = pending.reuse.bookmark.resolve(transaction.doc);
      } else {
        const mapper = mapSelection(transaction.doc, value, editor.markdown);
        const richAnchor = mapper.toRich(anchor);
        const richHead = head === anchor ? richAnchor : mapper.toRich(head);
        selection = richRenderer.current!.TextSelection.between(transaction.doc.resolve(richAnchor), transaction.doc.resolve(richHead));
      }
      view.dispatch(transaction.setSelection(selection).scrollIntoView());
      const scroller = view.dom.closest<HTMLElement>('#document-scroll');
      if (scroller) {
        const caret = view.coordsAtPos(view.state.selection.head);
        scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + caret.top - scroller.getBoundingClientRect().top - scroller.clientHeight / 2), behavior: 'instant' });
      }
    }
    const { doc, selection } = view.state;
    modeBookmark.current = {
      document: pending.document, markdown: value, richDoc: doc, richVersion: richSelectionVersion.current,
      rich: { anchor: selection.anchor, head: selection.head }, source: pending.range, bookmark: selection.getBookmark(),
    };
  }, [source, busy, dialog, modeRestoreTick, editor]);
  useEffect(() => {
    const supersede = (event: Event) => {
      if (modeRestore.current && event.target instanceof Element && event.target.closest('.source-editor,.tiptap')) {
        navigationSequence.current++;
        modeRestore.current = null;
      }
    };
    document.addEventListener('pointerdown', supersede, true);
    document.addEventListener('keydown', supersede, true);
    return () => { document.removeEventListener('pointerdown', supersede, true); document.removeEventListener('keydown', supersede, true); };
  }, []);
  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    let failed = false;
    let failedRelated: OpenFileRequest[] = [];
    setStartupFailure(null);
    void run('opening-workspace', async () => {
      try {
        if (!startup) {
          const prefs = await api.getPreferences();
          applyPreferenceValues(prefs);
          committedPreferences.current = prefs;
        }
        const requests = startup?.requests ?? await api.getOpenRequests();
        if (!startup) setOpenRequests(requests);
        if (nativeActive) {
          failedRelated = requests.slice(0, 1);
          await connectNative(requests);
          return;
        }
        if (requests.length) {
          // A shell activation wins over the sidebar walk: read the target
          // first, dismiss duplicate activation records for the same path,
          // and let the tree arrive in the background.
          const request = requests[0];
          const related = requests.filter(item => sameDocumentPath(item.path, request.path));
          failedRelated = related;
          const current = docRef.current.path;
          const read = takeStartupRead(request.id, null);
          const startupView = read?.view ?? readDocumentView(request.path);
          const earlyPreview = read?.preview;
          let opened = false;
          if (!(current && sameDocumentPath(current, request.path)) && await guardUnsaved()) {
            // A committed body scans the tree from commitContext. Only an
            // empty, cancelled, refused, or same-path activation needs the
            // fallback scan here.
            opened = await readDocument(async (_start, _showPreview, waitForBody) => {
              const record = await (read?.full?.(waitForBody) ?? api.openRequestedFile(request.id, waitForBody));
              return record && { record, commitContext: () => { deferredTree.current = true; } };
            }, {
              initial: true,
              loadingName: startup?.startupLoadingName,
              view: startupView, subscribeSegment: read?.subscribeSegment,
              preview: earlyPreview ? () => earlyPreview : (request.previewEligible && api.readDocumentPreview ? () => api.readDocumentPreview!({ requestId: request.id }) : undefined),
            }) === 'opened';
          }
          for (const item of related) {
            try { await api.dismissOpenRequest(item.id); } catch { /* The host may already have dropped it. */ }
          }
          requestRefresh.current++;
          setOpenRequests(previous => previous.filter(item => !related.some(done => done.id === item.id)));
          if (!opened) void loadWorkspaceTree();
        } else {
          const last = startup?.lastDocument;
          const read = last ? takeStartupRead(null, last.path) : null;
          const startupView = read?.view ?? (last ? Promise.resolve(last.view ?? null) : undefined);
          const earlyPreview = read?.preview;
          const restored = api.restoreLastDocument ? await readDocument(async (start, _showPreview, waitForBody) => {
            const record = await (read?.full?.(waitForBody) ?? api.restoreLastDocument!(start, waitForBody));
            return record && { record, commitContext: () => { deferredTree.current = true; } };
          }, {
            staged: true,
            initial: true,
            loadingName: last ? startup?.startupLoadingName : undefined,
            view: startupView, subscribeSegment: read?.subscribeSegment,
            preview: earlyPreview ? () => earlyPreview : (last?.previewEligible && api.readDocumentPreview ? () => api.readDocumentPreview!({}) : undefined),
          }) : 'empty';
          if (restored === 'empty' && previewValue.current) throw new Error(t('message.previewChanged'));
          if (restored === 'empty') {
            // No explicit or remembered document: let the host find the first readable file.
            await readDocument(async start => {
              const initial = await api.getWorkspace(start);
              return { record: initial.document || EMPTY, commitContext: () => {
                workspaceTreeSequence.current++;
                setWorkspace(initial);
              } };
            }, { staged: true, initial: true });
          }
        }
      } catch (error) {
        failed = true;
        failedStartupRequests.current = failedRelated.length ? failedRelated : (startup?.requests ?? openRequests);
        setStartupFailure(errorText(error));
        throw error;
      }
    }).finally(() => {
      if (!failed) {
        failedStartupRequests.current = [];
        setActivationReady(true);
        // An empty/cancelled startup is still a usable blank document; a
        // committed target has already marked the display ready.
        setStartupDisplayReady(true);
      }
      if (!api.windowReady || startupComplete.current) setStartupContentReady(true);
      void refreshOpenRequests();
    });
  }, [startupAttempt]);
  async function loadWorkspaceTree() {
    if (!api.getWorkspaceTree) return;
    if (!startupRevealed.current) {
      deferredTree.current = true;
      return;
    }
    const sequence = ++workspaceTreeSequence.current;
    try {
      const next = await api.getWorkspaceTree();
      // A workspace switch or a newer refresh invalidates this scan.
      if (sequence !== workspaceTreeSequence.current) return;
      setWorkspace(previous => ({ ...previous, root: next.root, tree: next.tree, truncated: next.truncated }));
    } catch (error) {
      if (sequence === workspaceTreeSequence.current) notify(errorText(error), true);
    }
  }
  function retryStartup() {
    if (busyRef.current) return;
    setStartupFailure(null);
    setStartupContentReady(false);
    setStartupDisplayReady(false);
    setActivationReady(false);
    initialized.current = false;
    setStartupAttempt(value => value + 1);
  }
  async function dismissFailedStartupRequests() {
    const failed = failedStartupRequests.current;
    failedStartupRequests.current = [];
    for (const request of failed) {
      try { await api.dismissOpenRequest(request.id); } catch { /* Already dismissed. */ }
    }
    if (failed.length) {
      setOpenRequests(previous => previous.filter(item => !failed.some(done => done.id === item.id)));
      requestRefresh.current++;
    }
  }
  function continueWithBlankDocument() {
    void run('opening-document', async () => {
      await dismissFailedStartupRequests();
      await loadDocument({ record: EMPTY });
      setStartupFailure(null);
      setActivationReady(true);
      void loadWorkspaceTree();
    });
  }
  function openAnotherDocument() {
    const previousError = startupFailure;
    void run('opening-document', async () => {
      let opened = false;
      try {
        opened = await readDocument(async start => {
          const record = await api.openFile(() => { setStartupFailure(null); start(); });
          return record && { record, commitContext: () => { setStartupFailure(null); } };
        }, { staged: true }) === 'opened';
        if (!opened) return;
        await dismissFailedStartupRequests();
        setActivationReady(true);
        void loadWorkspaceTree();
      } finally {
        if (!opened) setStartupFailure(previousError);
      }
    });
  }
  function acceptStartupBody() {
    if (startupComplete.current) return;
    startupComplete.current = true;
    startupRevealed.current = true;
    setPresentationFailure('');
    setPresented(true);
    setStartupContentReady(true);
    setActivationTick(value => value + 1);
  }
  useLayoutEffect(() => {
    if (!presentationFailure || closing.current || pendingClose.current) return;
    const alert = document.querySelector<HTMLElement>(startupFailure ? '.startup-recovery .modal' : '.startup-presentation-failed');
    if (alert) presentation.recover(alert);
  }, [presentationFailure, presentation, startupFailure]);
  useLayoutEffect(() => {
    if (startupComplete.current || closing.current || pendingClose.current) return;
    if (startupFailure) {
      const target = document.querySelector<HTMLElement>('.startup-recovery .modal');
      if (target) void presentation.present({ stage: 'recovery', target });
      return;
    }
    if (preview) return;
    if (startupDisplayReady && committedGeneration === documentGeneration.current) {
      const sourceElement = sourceRef.current;
      const target = sourceElement?.getClientRects().length ? sourceElement : document.getElementById('document-scroll');
      if (!target) return;
      const generation = documentGeneration.current;
      const nonempty = hasDocumentText(markdownRef.current) || docRef.current.binaryBase64;
      setPresentationFailure('');
      void presentation.present({ stage: nonempty ? 'body' : 'empty', target, name: docRef.current.path ? docRef.current.name : undefined, anchor: initialViewAnchor }).then(ok => {
        if (ok && generation === documentGeneration.current && !closing.current) acceptStartupBody();
      });
    } else if (startupWaiting && !dialog && transition.isCurrent(startupWaiting.request)) {
      const target = editorSection.current?.querySelector<HTMLElement>('.document-transition__badge');
      if (target) void presentation.present({ stage: 'loading', target, name: startupWaiting.name });
    }
  }, [dialog, preview, startupFailure, startupDisplayReady, startupWaiting, committedGeneration]);
  useEffect(() => {
    if (!presented || !startupContentReady || !deferredTree.current || !sidebar || sidebarTab !== 'files' || showDirectory) return;
    deferredTree.current = false;
    void loadWorkspaceTree();
  }, [presented, startupContentReady, sidebar, sidebarTab, showDirectory, committedGeneration]);
  async function refreshOpenRequests() {
    const sequence = ++requestRefresh.current;
    try { const requests = await api.getOpenRequests(); if (sequence === requestRefresh.current) setOpenRequests(requests); }
    catch (error) { notify(errorText(error), true); }
  }
  useEffect(() => {
    const unsubscribe = api.onOpenRequestsChanged(() => { void refreshOpenRequests(); });
    // startup_state already carries the initial queue; pull only in preview or
    // when no snapshot was available. Events above still refresh later ones.
    if (!startup) void refreshOpenRequests();
    return unsubscribe;
  }, [api]);
  useEffect(() => {
    // Finish presenting the first document before a queued activation can
    // change the body and title that the native handoff is about to reveal.
    if (!startupRevealed.current || pendingClose.current || closing.current || !activationReady || busy || dialog || settingsOpen || startupFailure || processingRequest.current || !openRequests.length) return;
    const request = openRequests[0];
    // Explorer can deliver the same path more than once during startup; open
    // it once and acknowledge the duplicate records together.
    const related = openRequests.filter(item => sameDocumentPath(item.path, request.path));
    let started = false;
    processingRequest.current = true;
    void run('opening-document', async () => {
      started = true;
      try {
        const current = docRef.current.path;
        // Re-activating the same Windows path must preserve its unsaved buffer.
        if (current && sameDocumentPath(current, request.path)) return;
        const focusInteraction = editorInteraction.current;
        if (await guardUnsaved()) await readDocument(
          async (_start, _showPreview, waitForBody) => ({ record: await api.openRequestedFile(request.id, waitForBody), requestId: request.id }),
          {
            preview: request.previewEligible && api.readDocumentPreview ? () => api.readDocumentPreview!({ requestId: request.id }) : undefined,
            focusInteraction,
          },
        );
      } finally {
        for (const item of related) {
          try { await api.dismissOpenRequest(item.id); } catch { /* Already acknowledged. */ }
        }
        // Invalidate older in-flight list reads before removing the acknowledged IDs.
        requestRefresh.current++;
        setOpenRequests(previous => previous.filter(item => !related.some(done => done.id === item.id)));
      }
    }).finally(() => {
      processingRequest.current = false;
      // If run() refused because another operation was in flight, keep the
      // request queued instead of dismissing a document the user asked for.
      if (started) setActivationTick(value => value + 1);
      void refreshOpenRequests();
    });
  }, [activationReady, openRequests, busy, dialog, settingsOpen, startupFailure, activationTick]);
  useEffect(() => api.onMenuAction(action => {
    cancelOpenedEditorFocus();
    actions.current(action);
  }), [api]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.preset = preferences.theme;
    localStorage.setItem('inkstone:theme', theme);
  }, [theme, preferences.theme]);
  useEffect(() => { const query = window.matchMedia('(prefers-color-scheme: dark)'); const changed = () => setSystemDark(query.matches); query.addEventListener('change', changed); return () => query.removeEventListener('change', changed); }, []);
  useEffect(() => {
    const outline = !focused && (reading && plainText ? readerOutline : sidebar && sidebarTab === 'outline' && preferences.showOutline);
    api.syncMenuState({ source, focus: focused, sidebar, outline, dirty, editorFocused: !settingsOpen && (nativeState?.focused || document.activeElement === sourceRef.current || !!editor?.view.dom.contains(document.activeElement)), heading: editor?.getAttributes('heading').level || 0, format: ['bold', 'italic', 'underline', 'strike', 'code', 'highlight', 'superscript', 'subscript', 'table', 'taskItem'].filter(name => editor?.isActive(name)) });
  }, [api, source, focused, sidebar, sidebarTab, reading, plainText, readerOutline, dirty, renderTick, preferences.showOutline, settingsOpen, nativeState?.focused]);
  useEffect(() => { const focused = () => setRenderTick(value => value + 1); document.addEventListener('focusin', focused); return () => document.removeEventListener('focusin', focused); }, []);
  useEffect(() => {
    const copying = (event: ClipboardEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || !(target === sourceRef.current || editor?.view.dom.contains(target))) return;
      if (event.type !== 'copy' && !acceptsEdits()) { event.preventDefault(); event.stopImmediatePropagation(); return; }
      if (event.type === 'paste' || previewValue.current || settingsOpen || dialog || !event.clipboardData) return;
      const empty = sourceMode.current ? sourceRef.current?.selectionStart === sourceRef.current?.selectionEnd : editor?.state.selection.empty;
      if (!preferencesRef.current.copyMarkdownByDefault && !(empty && preferencesRef.current.lineWiseCopyCut)) return;
      const selected = clipboardSelection();
      if (!selected?.text) return;
      event.preventDefault(); event.stopImmediatePropagation(); event.clipboardData.clearData(); event.clipboardData.setData('text/plain', preferencesRef.current.copyMarkdownByDefault ? selected.markdown : selected.text);
      if (!preferencesRef.current.copyMarkdownByDefault && selected.html) event.clipboardData.setData('text/html', selected.html);
      if (event.type === 'cut') selected.remove();
    };
    const events = ['copy', 'cut', 'paste'] as const;
    events.forEach(event => document.addEventListener(event, copying, true));
    return () => events.forEach(event => document.removeEventListener(event, copying, true));
  }, [editor, settingsOpen, dialog]);
  useEffect(() => { editor?.setOptions({ enableInputRules: preferences.markdownShortcuts, enablePasteRules: preferences.pasteMarkdown, editorProps: { ...editor.options.editorProps, clipboardSerializer: editor.options.editorProps.clipboardSerializer ?? richRenderer.current!.createCodeClipboardSerializer(editor.schema), attributes: { ...editor.options.editorProps.attributes, 'aria-label': t('editor.label'), role: 'textbox', 'aria-multiline': 'true', spellcheck: String(preferences.spellcheck) } } }); }, [editor, preferences.markdownShortcuts, preferences.pasteMarkdown, preferences.spellcheck, t]);
  useEffect(() => {
    if (!preferences.autoSave || !dirty || !doc.path || busy || dialog || settingsOpen || draftConflict || documentFormat === 'xmind') return;
    const revision = `${doc.path}:${doc.revision}:${markdown}`;
    if (blockedAutoSave.current === revision) return;
    const timer = setTimeout(() => { blockedAutoSave.current = revision; void run('saving', () => saveDocument()); }, preferences.autoSaveDelay);
    return () => clearTimeout(timer);
  }, [markdown, preferences.autoSave, preferences.autoSaveDelay, doc.path, busy, settingsOpen, dialog, draftConflict, documentFormat]);
  useEffect(() => {
    if (!preferences.typewriter || !editor || source || transition.isPending()) return;
    const timer = requestAnimationFrame(() => { const dom = editor.view.domAtPos(editor.state.selection.from).node; const element = dom instanceof Element ? dom : dom.parentElement; element?.scrollIntoView({ block: 'center', behavior: 'auto' }); });
    return () => cancelAnimationFrame(timer);
  }, [renderTick, preferences.typewriter, source, editor]);
  useEffect(() => {
    // Before the first commit the placeholder has no title or dirty state
    // to publish. A native title is always bound to the host's live model.
    if (committedGeneration && !nativeActive) api.setDirty({ dirty, name: doc.name });
  }, [api, dirty, doc.name, committedGeneration, nativeActive]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      saveDocumentView();
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      if (previewValue.current || !(target instanceof Element) || !target.closest('#document-scroll')) return;
      if (timer) clearTimeout(timer);
      // Stop-scroll snapshots; zero high-frequency IPC while scrolling.
      timer = setTimeout(() => { timer = null; saveDocumentView(); }, 400);
    };
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('scroll', onScroll, true);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', flush);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', flush);
    };
  }, [api, editor]);
  useEffect(() => { if (editor && !editor.isDestroyed) richRenderer.current!.refreshFormatViews(editor); }, [editor, theme, locale, equationTags]);
  useEffect(() => { if (editor) richRenderer.current!.setEditorSearch(editor, findOpen ? query : '', currentMatch); }, [editor, query, findOpen, currentMatch, source, doc.path]);
  useEffect(() => { setMatchIndex(0); }, [query, source]);
  useEffect(() => {
    if (!findOpen || !query || !matches.length) return;
    if (!source && editor) editor.chain().setTextSelection(richMatches[0]).scrollIntoView().run();
    else {
      const match = sourceMatches[0];
      if (match && native.current) native.current.navigate(match.from, match.to, false);
      else if (match) withSource(target => revealInSource(target, match.from, match.to, 'center'));
    }
  }, [query, searchReady]);
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        if (!dialog && !settingsOpen && !nativeConfirmation && cancelOpen.current) { event.preventDefault(); cancelOpen.current(); return; }
        if (!dialog) { closeFind(); if (exportRef.current) exportRef.current.open = false; } return; }
      if (dialog || settingsOpen) return;
      const target = event.target;
      const targetElement = target instanceof Element ? target : null;
      if (targetElement?.closest('input, textarea, select, button, a, [contenteditable="true"], [role="textbox"]')) return;
      if (reading && plainText && sourceRef.current && readerNavigation(event, sourceRef.current, preferencesRef.current.arrowScrollStep)) return;
      if (!event.altKey && !event.ctrlKey && !event.metaKey && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
        const scroller = document.getElementById('document-scroll');
        if (!scroller) return;
        event.preventDefault();
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          const direction = event.key === 'ArrowUp' ? -1 : 1;
          scroller.scrollBy({ top: direction * preferencesRef.current.arrowScrollStep, behavior: 'smooth' });
        } else {
          const direction = event.key === 'ArrowLeft' ? -1 : 1;
          scroller.scrollBy({ top: direction * Math.max(1, scroller.clientHeight * 0.9), behavior: 'smooth' });
        }
        return;
      }
      const mod = event.ctrlKey || event.metaKey;
      if (window.inkstone) return;
      let action: MenuAction | undefined;
      if (mod && event.key.toLowerCase() === 's') action = event.shiftKey ? 'save-as' : 'save';
      else if (mod && event.key.toLowerCase() === 'o') action = event.shiftKey ? 'folder' : 'open';
      else if (mod && event.key.toLowerCase() === 'n') action = 'new';
      else if (mod && event.key.toLowerCase() === 'f') action = 'find';
      else if (mod && event.key === '/') action = 'source';
      else if (mod && event.key === ',') action = 'preferences';
      else if (mod && event.key === '\\') action = 'format:clear';
      else if (event.key === 'F8') action = 'focus';
      if (action) { event.preventDefault(); actions.current(action); }
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, [dialog, settingsOpen, nativeConfirmation, reading, plainText, findOpen]);
  useEffect(() => {
    const releaseEditorFocus = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || target.closest('.tiptap,.source-editor,input,textarea,select,button,a,[role="button"]')) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.matches('.tiptap,.source-editor')) active.blur();
    };
    document.addEventListener('pointerdown', releaseEditorFocus, true);
    return () => document.removeEventListener('pointerdown', releaseEditorFocus, true);
  }, []);
  useEffect(() => {
    const close = (event: MouseEvent) => { if (exportRef.current && !exportRef.current.contains(event.target as Node)) exportRef.current.open = false; };
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, []);
  const editorLocked = !startupContentReady || checkingDraft || transition.pending || Boolean(busy && !quietOpen(busy) && !busy.startsWith('saving'));
  useLayoutEffect(() => {
    editor?.setEditable(!editorLocked && !dialog, false);
    if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) traceStartupCommit();
  }, [editorLocked, dialog, editor]);
  useLayoutEffect(() => {
    focusOpenedEditor();
  }, [committedGeneration, editorLocked, dialog, editor, source]);
  useEffect(() => {
    if (!api.windowReady) return;
    window.addEventListener('focus', focusOpenedEditor);
    window.addEventListener('pointerdown', cancelOpenedEditorFocus, true);
    window.addEventListener('keydown', cancelOpenedEditorFocus, true);
    return () => {
      window.removeEventListener('focus', focusOpenedEditor);
      window.removeEventListener('pointerdown', cancelOpenedEditorFocus, true);
      window.removeEventListener('keydown', cancelOpenedEditorFocus, true);
    };
  }, [api]);

  function traceStartupCommit() {
    if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC !== '1' || !startupTraceEnabled) return;
    const startupTarget = startup?.requests[0] ?? startup?.lastDocument ?? (!startup ? openRequests[0] : null);
    const matchesTarget = (path: string | null | undefined) => startupTarget ? Boolean(path && sameDocumentPath(path, startupTarget.path)) : null;
    const current = committedGeneration > 0 && committedGeneration === documentGeneration.current && docRef.current === doc;
    const targetMatch = matchesTarget(doc.path);
    const body = source ? sourceRef.current : editorRef.current?.view.dom;
    const bodyConnected = Boolean(body?.isConnected && !body.closest('[hidden]'));
    if (preview && sourceRef.current?.isConnected && matchesTarget(preview.path) !== false) {
      markStartupTargetBody({ kind: 'preview', history: preview.viewAnchor !== undefined, matches_startup_target: matchesTarget(preview.path) });
    } else if (!preview && current && bodyConnected && targetMatch !== false) {
      markStartupTargetBody({ kind: doc.path ? 'full' : 'blank', matches_startup_target: targetMatch });
    }
    if (current && doc.path && bodyConnected) {
      markStartupFullCommit(committedGeneration, {
        generation: committedGeneration, matches_startup_target: targetMatch, revision_present: Boolean(doc.revision),
      });
    }

    // This snapshot contains only state flags. The listener rechecks the live
    // generation, gates and actual DOM focus without retaining document data.
    const snapshot: StartupTraceDocumentState = {
      committed_generation: committedGeneration,
      current_committed: current,
      matches_startup_target: targetMatch,
      has_document_path: Boolean(doc.path),
      revision_present: Boolean(doc.revision),
      preview_active: preview !== null,
      transition_pending: transition.isPending(),
      transition_render_pending: transition.pending,
      startup_content_ready: startupContentReady,
      editor_locked: editorLocked || Boolean(dialog),
      accepts_edits: acceptsEdits(committedGeneration),
      closing: closing.current,
      dialog_pending: dialogPending.current,
      editor_kind: 'none', editor_connected: false, editor_read_only: true, editor_focused: false, document_has_focus: false,
    };
    updateStartupTraceDocument(() => {
      const target = source ? sourceRef.current : editorRef.current?.view.dom;
      const connected = Boolean(target?.isConnected && !target.closest('[hidden]') && sourceMode.current === source);
      const active = document.activeElement;
      const previewActive = snapshot.preview_active || previewValue.current !== null;
      const currentCommitted = snapshot.current_committed && committedGeneration === documentGeneration.current;
      const pending = transition.isPending();
      return {
        ...snapshot,
        current_committed: currentCommitted,
        preview_active: previewActive,
        transition_pending: pending,
        accepts_edits: snapshot.accepts_edits && currentCommitted && !previewActive && !pending && !closing.current && !dialogPending.current,
        closing: closing.current,
        dialog_pending: dialogPending.current,
        editor_kind: !target ? 'none' : target instanceof HTMLTextAreaElement ? 'textarea' : 'contenteditable',
        editor_connected: connected,
        editor_read_only: !target || (target instanceof HTMLTextAreaElement ? target.readOnly || target.disabled : !target.isContentEditable),
        editor_focused: Boolean(connected && active && (target === active || (target && !(target instanceof HTMLTextAreaElement)
          && active instanceof HTMLElement && active.hasAttribute('contenteditable') && active.isContentEditable && target.contains(active)))),
        document_has_focus: document.hasFocus(),
      };
    });
  }

  const currentFileKey = doc.path && sidebarPathKey(doc.path);
  const visibleFiles = showDirectory
    ? siblings.snapshot?.contents?.items.filter(node => sidebarPathKey(node.path) !== currentFileKey) ?? []
    : workspace.tree;
  const visibleFilesLabel = showDirectory ? t('sidebar.siblings') : t('sidebar.list');
  const visibleFilesTruncated = showDirectory ? siblings.snapshot?.contents?.truncated : workspace.truncated;
  const fileFilter = filter.toLowerCase();
  const outline = (compact = false) => <DocumentOutline compact={compact} headings={headings} activeIndex={activeHeading} onSelect={jumpToHeading} empty={plainOnly ? (outlineBusy ? t('outline.scanning') : t('outline.novel')) : t('outline.markdown')} />;
  const encoding = (placement: 'status' | 'toolbar' = 'status') => <DocumentEncoding document={doc} selected={selectedEncoding} onSelect={setSelectedEncoding} canReopen={Boolean(doc.path)} disabled={Boolean(busy)} placement={placement} onReopen={() => { void run('reopening-encoding', reopenEncoding); }} onSaveAs={() => { void run('saving-encoding', () => saveDocument(true, selectedEncoding)); }} />;
  const announcedBusy = busy && !quietOpen(busy);
  const previewing = preview !== null;
  const bodyRecord = stagedSurface?.record ?? doc;
  const bodyName = preview?.name ?? bodyRecord.name;
  const bodyFormat = formatForPath(bodyName);
  const bodyPlainText = /\.txt$/i.test(bodyName);
  const bodySource = previewing || (stagedSurface ? plainDocument(bodyName, bodyRecord.markdown) || stagedSurface.view?.mode === 'source' : source);
  const displayedReading = preview ? preview.viewMode === 'reading' : stagedSurface ? bodyPlainText && stagedSurface.view?.mode === 'reading' : plainText && reading;
  const showLeftOutline = displayedReading ? readerOutline : sidebarTab === 'outline' && preferences.showOutline;
  const sidebarVisible = displayedReading ? readerOutline && !focused : sidebar;
  const visibleText = preview?.text ?? stagedSurface?.record.markdown ?? markdown;
  const bodyLarge = !previewing && visibleText.length > LARGE_TEXT;
  const hasVisibleText = useMemo(() => hasDocumentText(visibleText), [visibleText]);
  const showScrollRail = !focused && !bodyFormat && hasVisibleText;
  const railSource = bodySource ? sourceRef : null;
  const bodyKey = String(committedGeneration + (previewing || stagedSurface ? 1 : 0));
  const railMarkdown = !bodyPlainText && !preview && startupContentReady ? visibleText : undefined;
  const nativeRail = nativeActive && nativeState && !stagedSurface ? { anchor: nativeState.view.anchor, seek: (offset: number) => native.current?.navigate(offset, offset, false) } : undefined;
  const previewLabel = !preview ? '' : preview.viewAnchor !== undefined ? t('preview.savedPage')
    : /\.(?:md|markdown|mdown|mkd)$/i.test(preview.name) ? t('preview.source') : t('preview.firstPage');
  const documentStatus = previewing ? t('preview.status') : announcedBusy ? t(`busy.${busy}`) : (documentFormat === 'xmind' ? t('status.xmind') : diskStatus);
  const showSaveStatus = !displayedReading;
  const renderDocumentStatus = () => <><span className={`save-state-dot ${dirty ? 'dirty' : ''}`} aria-hidden="true" /><span className="document-state" title={documentStatus}>{documentStatus}</span></>;
  const startupBodyPending = Boolean(startupWaiting && !startupDisplayReady && !preview && transition.isCurrent(startupWaiting.request));
  const displayedName = preview?.name ?? (startupBodyPending ? startupWaiting?.name : null) ?? (doc === EMPTY ? t('editor.untitled') : doc.name);
  const formatName = preview ? (/\.txt$/i.test(preview.name) ? 'TXT' : 'Markdown') : documentFormat === 'xmind' ? 'XMind' : documentFormat === 'mermaid' ? 'Mermaid' : documentFormat === 'html' ? 'HTML' : plainText ? 'TXT' : 'Markdown';

  const HtmlDocumentPreview = htmlRenderer.current?.HtmlDocumentPreview;
  const XMindDocumentPreview = specialRenderer.current?.XMindDocumentPreview;
  const preferenceStyles = { '--content-size': `${preferences.fontSize}px`, '--content-leading': preferences.lineHeight, '--content-width': `${preferences.contentWidth}px`, '--content-family': preferences.fontFamily === 'serif' ? "Georgia, 'Noto Serif SC', SimSun, serif" : preferences.fontFamily === 'sans' ? "'Segoe UI', 'Microsoft YaHei', sans-serif" : 'system-ui, sans-serif', '--code-family': `'${preferences.codeFontFamily}', monospace`, '--mono': `'${preferences.codeFontFamily}', monospace`, '--code-size': `${preferences.codeFontSize}px`, '--source-size': `${preferences.sourceFontSize}px`, '--source-font-size': `${preferences.sourceFontSize}px` } as CSSProperties;
  return <I18nProvider locale={locale} language={preferences.uiLanguage} systemLanguage={systemLanguage}><div style={preferenceStyles} className={`app ${displayedReading ? 'reader-mode' : ''} ${readerOutline ? 'reader-outline-open' : ''} ${focused ? 'focus-mode' : ''} ${startupBodyPending ? 'startup-body-pending' : ''} ${sidebarVisible ? 'sidebar-open' : 'sidebar-closed'} ${!preferences.showToolbar ? 'hide-toolbar' : ''} ${!preferences.showStatusBar ? 'hide-statusbar' : ''} ${!preferences.showWordCount ? 'hide-wordcount' : ''} ${preferences.headingAutoNumber ? 'number-headings' : ''} ${!preferences.underlineLinks ? 'plain-links' : ''} ${preferences.typewriter ? 'typewriter-mode' : ''}`}>
    <aside className="sidebar" aria-label={t('sidebar.label')}>
      <div className="brand"><img className="brand-symbol" src={theme === 'dark' ? brandMarkReverse : brandMark} alt="" width="26" height="26" /><span className="brand-name">墨页<span>INKSTONE</span></span><ActionButton label={t('sidebar.close')} onClick={() => setSidebar(false)} className="sidebar-collapse"><PanelLeft /></ActionButton></div>
      <div className="workspace-heading"><div><span className="overline">{t('sidebar.mine')}</span><button className="workspace-name" title={workspace.root || t('sidebar.workspace')} disabled={Boolean(busy)} onClick={() => actions.current('folder')}><FolderOpen /><span>{workspace.root ? basename(workspace.root) || t('sidebar.workspace') : t('sidebar.workspace')}</span><ChevronDown /></button></div><ActionButton label={t('sidebar.new')} onClick={() => actions.current('new')} disabled={Boolean(busy)}><Plus /></ActionButton></div>
      <div className="sidebar-tabs" role="tablist" aria-label={t('sidebar.content')}><button role="tab" aria-selected={!showLeftOutline} className={!showLeftOutline ? 'active' : ''} onClick={() => setSidebarTab('files')}><FileText />{t('sidebar.documents')}</button>{preferences.showOutline && <button role="tab" aria-selected={showLeftOutline} className={showLeftOutline ? 'active' : ''} onClick={() => setSidebarTab('outline')}><ListTree />{t('sidebar.outline')}</button>}</div>
      {!showLeftOutline ? <>
        <label className="file-filter"><Search /><input aria-label={t('sidebar.filter')} placeholder={t('sidebar.filterHint')} value={filter} onChange={event => {
          const value = event.target.value;
          setFileFilters(previous => ({ ...previous, [visibleScope]: value }));
        }} /><kbd>⌕</kbd></label>
        {canShowDirectory && <div className="file-scope" role="group" aria-label={t('sidebar.scope')}>
          <button type="button" aria-pressed={showDirectory} data-file-scope="directory" onClick={() => setFileScope('directory')}>{t('sidebar.directory')}</button>
          <button type="button" aria-pressed={!showDirectory} data-file-scope="workspace" onClick={() => setFileScope('workspace')}>{t('sidebar.workspace')}</button>
        </div>}
        <div className="file-section-label"><span title={showDirectory ? siblings.snapshot?.contents?.directory ?? undefined : undefined}>{visibleFilesLabel}</span><span>{fileTreeReady && countFiles(visibleFiles)}</span></div>
        <nav key={fileTreeKey} ref={fileTreeRef} className="file-tree" aria-label={visibleFilesLabel} aria-busy={showDirectory && !siblings.snapshot} onScroll={event => {
          if (fileTreeReady) fileScrollPositions.current.set(fileTreeKey, event.currentTarget.scrollTop);
        }}>
          <FileTree nodes={visibleFiles} filter={fileFilter} current={doc.path} fullName={showDirectory} openPending={openFeedback?.surface === 'row' ? openFeedback.path : null} onOpen={openFromTree} expanded={expandedFolders.get(workspaceKey)} onFolderToggle={toggleWorkspaceFolder} />
          {showDirectory && !siblings.snapshot && <p className="sr-only" role="status">{t('sidebar.scanning')}</p>}
          {showDirectory && siblings.snapshot?.failed && <p className="empty-note" role="status">{t('sidebar.scanFailed')}</p>}
          {showDirectory && siblings.snapshot?.contents && !visibleFiles.length && <p className="empty-note">{t('sidebar.emptyDirectory')}</p>}
          {!showDirectory && !visibleFiles.length && <div className="empty-workspace"><FilePlus2 /><p>{t('sidebar.emptyWorkspace')}</p><button onClick={() => actions.current('new')}>{t('sidebar.writeFirst')} <Plus /></button></div>}
          {filter && visibleFiles.length > 0 && !hasFilteredFile(visibleFiles, fileFilter) && <p className="empty-note">{t('sidebar.noMatches')}</p>}
        </nav>
        {visibleFilesTruncated && <p className="tree-warning">{t('sidebar.truncated')}</p>}
      </> : <div className="sidebar-outline-container">{outline(true)}{headings.length > 0 && <div className="outline-footnote"><span>{t('outline.count', { count: formatNumber(locale, headings.length) })}{plainOnly && largeText && longOutline.truncated ? t('outline.limit') : ''}</span>{!largeText && statsAvailable && <span>{t('outline.minutes', { minutes: Math.max(1, Math.ceil(words / preferences.wordsPerMinute)) })}</span>}</div>}</div>}
      <div className="sidebar-bottom"><button className="folder-button" onClick={() => actions.current('folder')} disabled={Boolean(busy)}><FolderOpen />{t('sidebar.openFolder')}</button><ActionButton label={t('sidebar.refresh')} onClick={() => { void run('refreshing', async () => { if (showDirectory) await siblings.refresh(); else setWorkspace(await api.refreshWorkspace()); notify(t('message.refreshed')); }); }} disabled={Boolean(busy)}><RefreshCw /></ActionButton></div>
      <div className="sidebar-footer"><span>{t('sidebar.footer')}</span><div className="sidebar-preference-actions"><ActionButton label={t('sidebar.settings')} onClick={() => openSettings()}><Settings2 /></ActionButton><ActionButton label={theme === 'light' ? t('sidebar.dark') : t('sidebar.light')} onClick={() => actions.current('theme')}>{theme === 'light' ? <Moon /> : <Sun />}</ActionButton></div></div>
    </aside>
    {sidebarVisible && <button className="sidebar-backdrop" aria-label={t('sidebar.close')} onClick={() => {
      if (displayedReading) { preserveReaderScroll(); setReaderOutline(false); }
      else setSidebar(false);
    }} />}
    <main className="main-shell">
      <header className="document-header document-header-unified">
        <div className="document-location"><ActionButton label={t('sidebar.toggle')} onClick={() => { setSidebar(value => !value); setFocused(false); }} className="sidebar-toggle"><PanelLeft /></ActionButton><span className="breadcrumb-root">{workspace.root ? basename(workspace.root) || t('sidebar.workspace') : t('sidebar.workspace')}</span><ChevronRight className="breadcrumb-separator" /><FileText className="current-file-icon" /><span className="current-file-name" title={preview?.path || doc.path || displayedName}>{displayedName}</span>{!showSaveStatus && dirty && <span className="unsaved-dot" title={diskStatus} />}{showSaveStatus && !preferences.showStatusBar && <span className="document-context">{renderDocumentStatus()}</span>}</div>
        <div className="view-options">
          {documentFormat === 'html' && <button type="button" className="secondary-button" disabled={largeText || Boolean(busy)} aria-pressed={!largeText && showHtmlPreview} title={largeText ? t('mode.large') : t('mode.htmlToggle')} onClick={() => setShowHtmlPreview(value => !value)}><BookOpen />{t('mode.html')}</button>}
          {!documentFormat && !previewing && <div className="mode-switch" role="group" aria-label={t('mode.group')}>{plainText ? <>
            <button className={!reading ? 'active' : ''} aria-pressed={!reading} onClick={() => switchReaderMode(false)} disabled={Boolean(busy)}><Code2 />{t('mode.edit')}</button>
            <button className={reading ? 'active' : ''} aria-pressed={reading} onClick={() => switchReaderMode(true)} disabled={Boolean(busy)}><BookOpen />{t('mode.read')}</button>
          </> : <>
            <button className={!source ? 'active' : ''} aria-pressed={!source} onClick={() => { if (source) actions.current('source'); }} disabled={Boolean(busy) || plainOnly}><BookOpen />{t('mode.rich')}</button>
            <button className={source ? 'active' : ''} aria-pressed={source} onClick={() => { if (!source) actions.current('source'); }} disabled={Boolean(busy)}><Code2 />{plainOnly ? t('mode.plain') : t('mode.source')}</button>
          </>}</div>}
          {!previewing && reading && plainText && <><button className="reader-speed" onClick={() => openSettings('editor')} title={t('mode.readerSpeed')}>{t('mode.readerSpeedValue', { speed: preferences.arrowScrollStep })}</button>
            <ActionButton label={t('mode.readerOutline')} onClick={() => { preserveReaderScroll(); setReaderOutline(value => !value); requestAnimationFrame(() => sourceRef.current?.focus({ preventScroll: true })); }} pressed={readerOutline}><ListTree /></ActionButton></>}
          {!previewing && !preferences.showStatusBar && documentFormat !== 'xmind' && encoding('toolbar')}
          {!previewing && documentFormat !== 'xmind' && <><span className="option-divider" /><ActionButton label={t('find.shortcut')} onClick={showFind} pressed={findOpen}><Search /></ActionButton></>}
          <ActionButton label={t('mode.focus')} onClick={() => actions.current('focus')} pressed={focused}><Focus /></ActionButton>
        </div>
        <div className="header-actions">
          <button className={`secondary-button open-button ${openFeedback?.surface === 'open' ? 'is-open-pending' : ''}`} onClick={openFromControl} disabled={Boolean(busy)}><FolderOpen />{t('common.open')}</button>
          {documentFormat !== 'xmind' && <button className="primary-button save-button" onClick={() => actions.current('save')} disabled={Boolean(busy)}><Save />{t('common.save')}</button>}
          <details className="export-menu" ref={exportRef}><summary className="secondary-button" aria-label={t('export.label')}><Download /><span>{t('export.menu')}</span><ChevronDown /></summary>
            <div className="menu-popover export-popover">
              {documentFormat !== 'html' && <button disabled={Boolean(busy)} onClick={() => actions.current('export-html')}>{t('export.html')}<Code2 /></button>}
              <button disabled={Boolean(busy)} onClick={() => actions.current('export-pdf')}>{t('export.pdf')}<FileText /></button>
              {documentFormat !== 'xmind' && <><div className="menu-separator" /><button disabled={Boolean(busy)} onClick={() => { if (exportRef.current) exportRef.current.open = false; actions.current('save-as'); }}>{t('common.saveAs')}<ArrowUpRight /></button></>}
            </div>
          </details>
        </div>
      </header>
      {findOpen && documentFormat !== 'xmind' && <div className="find-panel" role="search" aria-label={t('find.title')}><div className="find-row">{!reading && <ActionButton label={replaceOpen ? t('find.collapse') : t('find.expand')} onClick={() => setReplaceOpen(value => !value)}>{replaceOpen ? <ChevronDown /> : <ChevronRight />}</ActionButton>}<div className="find-field"><Search /><input ref={findRef} aria-label={t('find.label')} placeholder={t('find.placeholder')} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); navigateMatch(event.shiftKey ? -1 : 1); } }} /><span className="match-count">{matches.length ? `${currentMatch + 1} / ${matches.length}${largeText && matches.length >= 10000 ? '+' : ''}` : query ? t('find.noMatch') : '0 / 0'}</span></div><ActionButton label={t('find.previous')} onClick={() => navigateMatch(-1)} disabled={!matches.length}><ArrowUp /></ActionButton><ActionButton label={t('find.next')} onClick={() => navigateMatch(1)} disabled={!matches.length}><ArrowDown /></ActionButton><ActionButton label={t('find.close')} onClick={closeFind}><X /></ActionButton></div>{replaceOpen && !reading && <div className="replace-row"><input aria-label={t('find.replaceWith')} placeholder={t('find.replaceHint')} value={replacement} onChange={event => setReplacement(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); replaceMatch(); } }} /><button className="secondary-button" disabled={!matches.length || Boolean(busy)} onClick={() => replaceMatch()}>{t('find.replace')}</button><button className="secondary-button" disabled={!matches.length || Boolean(busy)} onClick={() => replaceMatch(true)}>{t('find.replaceAll')}</button></div>}</div>}
      {draftConflict && dirty && <div className="syntax-notice" role="status"><AlertCircle /><span>{t('message.conflictBanner')}</span><button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={() => { void run('comparing', compareWithDisk); }}>{t('common.compare')}</button><button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={() => actions.current('save-as')}>{t('common.saveAs')}</button><button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={() => actions.current('revert')}>{t('common.reload')}</button></div>}
      <div className={`writing-layout${showScrollRail ? ' has-document-rail' : ''}`}>
        <section ref={editorSection} className="editor-section document-transition-anchor" aria-label={t('editor.section')}>
          {nativeActive && !stagedSurface ? <div id="document-scroll" className="document-scroll native-source-slot" ref={nativeSlot} aria-hidden="true" /> :
          <EditorPane documentKey={bodyKey} editor={stagedSurface ? stagedSurface.editor : editor} preview={preview}
            plainText={bodyPlainText || bodyFormat === 'mermaid' || bodyFormat === 'html'} sourceLabel={previewLabel || (bodyFormat === 'html' ? t('mode.htmlSource') : undefined)}
            reading={displayedReading} largeText={bodyLarge} source={bodySource} markdown={preview || stagedSurface ? visibleText : textareaText}
            onChange={value => { if (acceptsEdits()) updateMarkdown(largeText || !markdownRef.current.includes('\r') ? value : richRenderer.current!.applyTextareaEdit(markdownRef.current, value)); }} onLink={() => { void run('editing-link', insertLink); }} onImage={() => { void run('inserting-image', insertImage); }} sourceRef={sourceRef} preferences={preferences} loading={editorLocked || Boolean(dialog || stagedSurface)} acceptsEdits={acceptsEdits} initialAnchor={stagedSurface?.view?.anchor ?? initialViewAnchor} onViewportPending={viewportPending}
            sourcePreview={!previewing && HtmlDocumentPreview && bodyFormat === 'html' && showHtmlPreview && !bodyLarge ? <HtmlDocumentPreview key={bodyRecord.path || bodyRecord.name} source={visibleText} resolveImage={resolveHtmlImage} /> : undefined}
            mermaid={!previewing && bodyFormat === 'mermaid' ? { source: visibleText, theme, workspaceRef: mermaidWorkspace } : undefined}
            readOnlyPreview={!previewing && XMindDocumentPreview && bodyFormat === 'xmind' && <XMindDocumentPreview key={bodyKey} result={stagedSurface ? stagedSurface.mindMap : xmind} loading={Boolean(busy)} onImport={() => {
              if (xmind?.ok) void run('importing', async () => {
                const { xmindToMarkdown } = await import('./formats/xmind');
                return newDocument({ name: doc.name.replace(/\.xmind$/i, '.md'), markdown: xmindToMarkdown(xmind.document) });
              });
            }} />}
          />}
          {import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled && <StartupTraceCommit onCommit={traceStartupCommit} />}
          <DocumentTransition visible={!stagedSurface && !preview && (transition.visible || (!transition.pending && pagePending && hasVisibleText)) && !dialog && !settingsOpen && !startupFailure && !nativeConfirmation} label={t('busy.opening-document')} />
        </section>
        {showScrollRail && <DocumentScrollRail key={bodyKey} editorSection={editorSection} source={railSource} length={visibleText.length} reserveMinimap={!bodyPlainText} markdown={railMarkdown} native={nativeRail} />}
      </div>
      <footer className="status-bar">
        <div className="status-primary document-context"><span>{formatName}</span>{showSaveStatus && preferences.showStatusBar && renderDocumentStatus()}
          {(largeText || previewing) && <span className="text-mode-note">{t('mode.largeNotice')}</span>}
        </div>
        <div>
          {documentFormat !== 'xmind' && <>
            <span className="status-stats"><span>{!preview && !largeText && !statsAvailable ? '…' : t('status.characters', { count: formatNumber(locale, preview ? preview.text.length : characters) })}{!previewing && largeText ? t('status.whitespace') : ''}</span><span className="status-separator">·</span><span className="word-count">{largeText || previewing ? t('status.countPaused') : !statsAvailable ? '…' : t('status.words', { count: formatNumber(locale, words) })}</span></span>
            {!previewing && encoding()}<span className="status-mode">{previewing ? t('preview.status') : documentFormat === 'html' ? t('mode.sourceStatus') : reading && plainText ? t('mode.readingStatus') : plainOnly ? t('mode.plainStatus') : source ? t('mode.sourceStatus') : t('mode.richStatus')}</span>
          </>}
        </div>
      </footer>
    </main>
    {focused && <button className="exit-focus secondary-button" onClick={() => changeFocusMode(false)}><Focus />{t('mode.exitFocus')} <kbd>F8</kbd></button>}
    {notice && <div className={`toast ${notice.error ? 'toast-error' : ''}`} role={notice.error ? 'alert' : 'status'} aria-live="polite">{notice.error ? <AlertCircle /> : <Check />}<span>{notice.text}</span><ActionButton label={t('message.close')} onClick={() => setNotice(null)}><X /></ActionButton></div>}
    <span className="sr-only" aria-live="polite">{announcedBusy ? t(`busy.${busy}`) : diskStatus}</span>

    {draftReadError && !presentationFailure && <div role="alert" className="toast toast-error">
      <span>{draftReadError}</span>
      <button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={() => {
        if (failedDraft.current === committedGeneration) void run('opening-document', () => checkDraft(doc, committedGeneration));
      }}>{t('startup.retry')}</button>
    </div>}
    {presentationFailure && !startupFailure && <div role="alert" className="toast toast-error startup-presentation-failed"><span>{presentationFailure}</span><button type="button" className="secondary-button" onClick={() => { setPresentationFailure(''); presentation.retry(); }}>{t('startup.retry')}</button></div>}
    {startupFailure && <div className="startup-recovery" role="alert" aria-live="assertive" style={{ position: 'fixed', inset: 0, zIndex: 80, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'color-mix(in srgb, var(--canvas) 82%, transparent)' }}><section className="modal" style={{ width: 440, maxWidth: 'calc(100vw - 32px)' }}><div className="modal-symbol"><AlertCircle /></div><h2>{t('startup.errorTitle')}</h2><p>{t('startup.errorBody')}</p><p className="field-error">{startupFailure}</p><div className="modal-actions" style={{ flexWrap: 'wrap' }}><button type="button" className="secondary-button" onClick={retryStartup}>{t('startup.retry')}</button><button type="button" className="secondary-button" onClick={openAnotherDocument}>{t('startup.openOther')}</button><button type="button" className="primary-button" onClick={continueWithBlankDocument}>{t('startup.continueBlank')}</button></div></section></div>}
    {dialog && <Modal key={dialog.title} value={dialog} onResolve={resolveDialog} />}
    {settingsOpen && <Suspense fallback={null}><SettingsPanel preferences={preferences} onChange={changePreferences} onClose={() => { setSettingsOpen(false); if (reading && plainText) requestAnimationFrame(() => sourceRef.current?.focus({ preventScroll: true })); }} onReset={() => { void resetPreferences().catch(error => { setPreferencesStatus('error'); setPreferencesError(errorText(error)); }); }} status={preferencesStatus} error={preferencesError} initialSection={settingsSection} /></Suspense>}
  </div></I18nProvider>;
}
