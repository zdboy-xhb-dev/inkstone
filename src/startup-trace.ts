import { invoke, isTauri } from '@tauri-apps/api/core';

type TraceValue = string | number | boolean | null;
type TraceDetail = Record<string, TraceValue>;
type TraceEvent = { phase: string; time_ms: number; detail?: TraceDetail };

export type StartupTraceDocumentState = TraceDetail & {
  committed_generation: number;
  current_committed: boolean;
  matches_startup_target: boolean | null;
  has_document_path: boolean;
  revision_present: boolean;
  preview_active: boolean;
  transition_pending: boolean;
  transition_render_pending: boolean;
  startup_content_ready: boolean;
  editor_locked: boolean;
  accepts_edits: boolean;
  closing: boolean;
  dialog_pending: boolean;
  editor_kind: 'textarea' | 'contenteditable' | 'none';
  editor_connected: boolean;
  editor_read_only: boolean;
  editor_focused: boolean;
  document_has_focus: boolean;
};

type TraceWindow = Window & {
  __INKSTONE_STARTUP_TRACE__?: boolean;
  __TAURI_INTERNALS__?: { invoke?: unknown };
};

const traceWindow = typeof window === 'undefined' ? undefined : window as TraceWindow;
export const startupTraceEnabled = import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1'
  && traceWindow?.__INKSTONE_STARTUP_TRACE__ === true
  && isTauri() && typeof traceWindow.__TAURI_INTERNALS__?.invoke === 'function';

// The host accepts at most 256 events; reserve one slot for overflow reporting.
const MAX_BUFFERED_EVENTS = 255;
let events: TraceEvent[] = [];
let droppedEvents = 0;
let handoffReturned = false;
let released = false;
let collecting = startupTraceEnabled;
let timer: number | undefined;
let submitting = false;
let readDocumentState: (() => StartupTraceDocumentState | null) | undefined;
let lastGateState = '';
let unlockedGeneration = 0;
let targetBodyCommitted = false;
let fullCommittedGeneration = 0;
let focusedGeneration = 0;
let focusedMatchesTarget: boolean | null = null;
let finishAfterMs: number | undefined;
let finishTimer: number | undefined;

function limitBuffer() {
  if (events.length <= MAX_BUFFERED_EVENTS) return;
  const count = events.length - MAX_BUFFERED_EVENTS;
  events.splice(0, count);
  droppedEvents += count;
}

function scheduleFlush(delay = 50) {
  if (!released || submitting || timer !== undefined || !events.length) return;
  timer = window.setTimeout(() => {
    timer = undefined;
    void flush();
  }, delay);
}

async function flush() {
  if (!released || submitting || !events.length) return;
  submitting = true;
  let failed = false;
  try {
    // The native sample is somewhere inside this renderer round trip. Each
    // batch gets its own interval, including batches recorded seconds later.
    const before_ms = performance.now();
    let anchor_qpc: number | null = null;
    try {
      const sample = await invoke<number | null>('startup_trace_clock');
      if (typeof sample === 'number' && Number.isSafeInteger(sample) && sample > 0) anchor_qpc = sample;
    } catch { /* Preserve unaligned events if the clock is unavailable. */ }
    const after_ms = performance.now();
    const batchEvents = events.splice(0);
    const lost = droppedEvents;
    droppedEvents = 0;
    const submittedEvents = lost ? [...batchEvents, {
      phase: 'trace_buffer_overflow', time_ms: performance.now(), detail: { dropped: lost },
    }] : batchEvents;
    try {
      await invoke('startup_trace_submit', { batch: { anchor_qpc, before_ms, after_ms, events: submittedEvents } });
    } catch {
      // Keep unsent events bounded and retry after a pause. A failed response
      // may have reached the host, so consumers should tolerate duplicates.
      events = batchEvents.concat(events);
      droppedEvents += lost;
      limitBuffer();
      failed = true;
    }
  } finally {
    submitting = false;
    scheduleFlush(failed ? 1000 : 50);
  }
}

export function markStartupTrace(phase: string, detail?: TraceDetail): void {
  if (!collecting) return;
  events.push(detail ? { phase, time_ms: performance.now(), detail } : { phase, time_ms: performance.now() });
  limitBuffer();
  scheduleFlush();
}

function editorElement(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof HTMLElement)) return null;
  if (target instanceof HTMLTextAreaElement && target.matches('.source-editor')) {
    return target.closest('.editor-section') ? target : null;
  }
  const editor = target.closest<HTMLElement>('.tiptap[contenteditable]');
  const editableTarget = target === editor || (target.hasAttribute('contenteditable') && target.isContentEditable);
  return editor && editableTarget && editor.closest('.editor-section') ? editor : null;
}

function editorWritable(state: StartupTraceDocumentState): boolean {
  return state.current_committed && state.has_document_path && state.revision_present
    && !state.preview_active && !state.transition_pending && !state.transition_render_pending
    && state.startup_content_ready && !state.editor_locked && state.accepts_edits
    && !state.closing && !state.dialog_pending && state.editor_connected && !state.editor_read_only;
}

function stopCollectingAfterHandoff() {
  if (!released || finishAfterMs === undefined || finishTimer !== undefined) return;
  finishTimer = window.setTimeout(() => {
    collecting = false;
    readDocumentState = undefined;
    document.removeEventListener('focusin', onEditorFocus, true);
    document.removeEventListener('focusout', onEditorFocus, true);
    window.removeEventListener('focus', onWindowFocus);
    window.removeEventListener('blur', onWindowFocus);
  }, Math.max(0, finishAfterMs - performance.now()));
}

function recordGateState(state: StartupTraceDocumentState | null) {
  if (!state) return;
  const signature = JSON.stringify(state);
  if (signature !== lastGateState) {
    lastGateState = signature;
    markStartupTrace('document_gate_state', state);
  }
  if (editorWritable(state) && unlockedGeneration !== state.committed_generation) {
    unlockedGeneration = state.committed_generation;
    markStartupTrace('authoritative_editor_unlocked', state);
  }
}

function recordWritableFocused(state: StartupTraceDocumentState | null) {
  if (!state || !editorWritable(state) || !state.document_has_focus || !state.editor_focused) {
    focusedGeneration = 0;
    focusedMatchesTarget = null;
    return;
  }
  if (focusedGeneration === state.committed_generation && focusedMatchesTarget === state.matches_startup_target) return;
  markStartupTrace('authoritative_writable_focused', state);
  focusedGeneration = state.committed_generation;
  focusedMatchesTarget = state.matches_startup_target;
  if (state.matches_startup_target !== false && finishAfterMs === undefined) {
    // Continue recording actual changes for the input probe after first focus.
    finishAfterMs = performance.now() + 15000;
    stopCollectingAfterHandoff();
  }
}

function onEditorFocus(event: FocusEvent) {
  const target = editorElement(event.target);
  if (!target) return;
  const state = readDocumentState?.() ?? null;
  markStartupTrace('editor_focus', {
    ...(state ?? {}),
    trigger: event.type,
    surface: target instanceof HTMLTextAreaElement
      ? (target.classList.contains('document-preview-text') ? 'preview' : 'textarea') : 'contenteditable',
    target_read_only: target instanceof HTMLTextAreaElement ? target.readOnly || target.disabled : !target.isContentEditable,
    target_is_active: document.activeElement === target || target.contains(document.activeElement),
    document_has_focus: document.hasFocus(),
    is_trusted: event.isTrusted,
  });
  if (event.type === 'focusout' && state && editorElement(event.relatedTarget) !== target) {
    // focusout can run before activeElement has changed; record the departing
    // editor as unfocused until a later focusin or committed state proves it.
    const departing = { ...state, editor_focused: false };
    recordGateState(departing);
    recordWritableFocused(departing);
  } else {
    recordGateState(state);
    if (event.type === 'focusin' || !state?.editor_focused || !state?.document_has_focus) recordWritableFocused(state);
  }
}

function onWindowFocus(event: FocusEvent) {
  const target = editorElement(document.activeElement);
  if (!target) return;
  const state = readDocumentState?.() ?? null;
  markStartupTrace('editor_focus', {
    ...(state ?? {}),
    trigger: event.type === 'focus' ? 'window_focus' : 'window_blur',
    surface: target instanceof HTMLTextAreaElement
      ? (target.classList.contains('document-preview-text') ? 'preview' : 'textarea') : 'contenteditable',
    target_read_only: target instanceof HTMLTextAreaElement ? target.readOnly || target.disabled : !target.isContentEditable,
    target_is_active: true,
    document_has_focus: document.hasFocus(),
    is_trusted: event.isTrusted,
  });
  recordGateState(state);
  if (event.type === 'focus' || !state?.editor_focused || !state?.document_has_focus) recordWritableFocused(state);
}

if (startupTraceEnabled) {
  document.addEventListener('focusin', onEditorFocus, true);
  document.addEventListener('focusout', onEditorFocus, true);
  window.addEventListener('focus', onWindowFocus);
  window.addEventListener('blur', onWindowFocus);
}

export function markStartupTargetBody(detail: TraceDetail): void {
  if (!collecting || targetBodyCommitted) return;
  targetBodyCommitted = true;
  markStartupTrace('startup_target_body_commit', detail);
}

export function markStartupFullCommit(generation: number, detail: TraceDetail): void {
  if (!collecting || generation === fullCommittedGeneration) return;
  fullCommittedGeneration = generation;
  markStartupTrace('authoritative_full_commit', detail);
}

/** Record committed React gate state and make the live, content-free snapshot available to focus events. */
export function updateStartupTraceDocument(read: () => StartupTraceDocumentState | null): void {
  if (!collecting) return;
  readDocumentState = read;
  const state = read();
  recordGateState(state);
  recordWritableFocused(state);
}

/** Export after the native reply, including when the background window gets no rAF. */
export function releaseStartupTrace(): void {
  if (!startupTraceEnabled || handoffReturned) return;
  handoffReturned = true;
  released = true;
  scheduleFlush();
  stopCollectingAfterHandoff();
}
