import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { listenForTauriShortcuts } from './tauri-shortcuts';
import { markStartupTrace, startupTraceEnabled } from './startup-trace';
import type { DocumentData, InkstoneAPI, MenuAction, SettingsMenuAction, StartupState } from './types';
import { decodeDocument, type DocumentBytes } from './tauri-document-bytes';

let traceDocumentSequence = 0;

function traceDecodeDocument<T extends DocumentData | null>(phase: 'open_requested' | 'restore_last', operation: number, reply: T | DocumentBytes): T {
  const payload = reply instanceof ArrayBuffer ? 'array_buffer' : Array.isArray(reply) ? 'number_array' : reply === null ? 'null' : 'object';
  markStartupTrace(`${phase}_full_response`, { operation, payload });
  markStartupTrace(`${phase}_decode_start`, { operation, payload });
  try {
    const document = decodeDocument(reply);
    markStartupTrace(`${phase}_decode_end`, { operation, payload, outcome: 'success' });
    return document;
  } catch (error) {
    markStartupTrace(`${phase}_decode_end`, { operation, payload, outcome: 'error' });
    throw error;
  }
}

export async function readStartupSnapshot(): Promise<StartupState | undefined> {
  if (isTauri()) {
    if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) markStartupTrace('startup_state_start');
    const pending = invoke<StartupState>('startup_state', { beginRenderer: true });
    if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) {
      void pending.then(
        () => markStartupTrace('startup_state_end', { outcome: 'success' }),
        () => markStartupTrace('startup_state_end', { outcome: 'error' }),
      );
    }
    return pending;
  }
  return window.inkstone?.getStartupState?.();
}

export async function installTauriBridge(): Promise<void> {
  if (!isTauri() || window.inkstone) return;

  const openListeners = new Set<() => void>();
  const menuListeners = new Set<(action: MenuAction | SettingsMenuAction) => void>();
  const target = { target: { kind: 'WebviewWindow', label: 'main' } } as const;
  const registrations = await Promise.allSettled([
    listen<null>('document:open-requests-changed', () => {
      for (const callback of openListeners) callback();
    }, target),
    listen<MenuAction | SettingsMenuAction>('menu:action', ({ payload }) => {
      for (const callback of menuListeners) callback(payload);
    }, target),
  ]);
  const failure = registrations.find(result => result.status === 'rejected');
  if (failure) {
    for (const result of registrations) {
      if (result.status === 'fulfilled') result.value();
    }
    throw failure.reason;
  }

  function send(command: string, args?: Record<string, unknown>): void {
    void invoke(command, args).catch(error => console.error(command, error));
  }

  // Native listeners exist only when the host has already committed a native
  // page. Wait for registration before requesting its initial snapshot.
  const subscriptions = new Set<Promise<() => void>>();
  function nativeListener<T>(name: string, fn: (value: T) => void) {
    const pending = listen<T>(name, ({ payload }) => fn(payload), target);
    subscriptions.add(pending);
    return () => {
      subscriptions.delete(pending);
      void pending.then(unlisten => unlisten(), error => console.error(name, error));
    };
  }
  const api: InkstoneAPI = {
    getOpenRequests: () => invoke('get_open_requests'),
    openRequestedFile: async (id, onBody, onSegment) => {
      let operation = 0;
      if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) {
        operation = ++traceDocumentSequence;
        markStartupTrace('open_requested_full_request', { operation });
      }
      const pending = invoke<DocumentData | DocumentBytes>('open_requested_file', { id, compact: true, onBody: onBody && new Channel<string>(onBody), onSegment: onSegment && new Channel(onSegment) });
      if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) {
        void pending.catch(() => markStartupTrace('open_requested_full_error', { operation }));
      }
      const reply = await pending;
      if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) return traceDecodeDocument<DocumentData>('open_requested', operation, reply);
      return decodeDocument(reply);
    },
    dismissOpenRequest: id => invoke('dismiss_open_request', { id }),
    onOpenRequestsChanged: callback => {
      openListeners.add(callback);
      return () => { openListeners.delete(callback); };
    },
    getWorkspace: onRead => invoke('get_workspace', onRead ? { onRead: new Channel<null>(onRead) } : undefined),
    getStartupState: () => invoke('startup_state'),
    getWorkspaceTree: () => invoke('get_workspace_tree'),
    restoreLastDocument: async (onRead, onBody, onSegment) => {
      let operation = 0;
      if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) {
        operation = ++traceDocumentSequence;
        markStartupTrace('restore_last_full_request', { operation });
      }
      const pending = invoke<DocumentData | null | DocumentBytes>('restore_last_document', {
        compact: true, onSegment: onSegment && new Channel(onSegment), onRead: onRead && new Channel<null>(onRead), onBody: onBody && new Channel<string>(onBody),
      });
      if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) {
        void pending.catch(() => markStartupTrace('restore_last_full_error', { operation }));
      }
      const reply = await pending;
      if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) return traceDecodeDocument<DocumentData | null>('restore_last', operation, reply);
      return decodeDocument(reply);
    },
    shellPainted: () => send('shell_painted'),
    windowReady: (name, painted, loading, candidate) => invoke('window_ready', { name, painted, loading, candidate }),
    startupCandidate: candidate => invoke('startup_candidate', { candidate }),
    onNativeChange: fn => nativeListener('native:change', fn),
    onNativeView: fn => nativeListener('native:view', fn),
    nativeCommand: async input => {
      if (input.action === 'snapshot') await Promise.all(subscriptions);
      const compact = input.action === 'snapshot' && !input.switchId;
      const reply = await invoke<import('./native-source').NativeResult | DocumentBytes>('native_command', { input: { ...input, compact } });
      return decodeDocument<import('./native-source').NativeResult>(reply, true);
    },
    getPreferences: () => invoke('get_preferences'),
    getSystemUiLanguage: () => invoke('get_system_ui_language'),
    savePreferences: patch => invoke('save_preferences', { patch }),
    resetPreferences: () => invoke('reset_preferences'),
    syncMenuState: state => send('sync_menu_state', { state }),
    openRecentFile: (path, onBody) => invoke('open_recent_file', { path, onBody: onBody && new Channel<string>(onBody) }),
    revealFile: path => invoke('reveal_file', { path }),
    writeClipboard: input => invoke('write_clipboard', { input }),
    readClipboard: () => invoke('read_clipboard'),
    getReference: () => invoke('get_reference'),
    resolveImage: input => invoke('resolve_image', { input }),
    chooseWorkspace: onRead => invoke('choose_workspace', onRead ? { onRead: new Channel<null>(onRead) } : undefined),
    commitWorkspaceSelection: (selection, currentPath) => invoke('commit_workspace_selection', { selection, currentPath }),
    refreshWorkspace: () => invoke('refresh_workspace'),
    openFile: onRead => invoke('open_file', onRead ? { onRead: new Channel<null>(onRead) } : undefined),
    openFileProgressively: (onRead, onBody) => invoke('open_file_progressively', { onRead: new Channel<null>(onRead), onBody: onBody && new Channel<string>(onBody) }),
    readFile: (path, encoding, onBody, continuation) => invoke('read_file', {
      path, encoding: encoding ?? null, onBody: onBody && new Channel<string>(onBody), sessionId: continuation?.sessionId,
      onSegment: continuation && new Channel(continuation.onSegment),
    }),
    readDocumentPreview: input => invoke('read_document_preview', { path: input.path ?? null, requestId: input.requestId ?? null, displayedPath: input.displayedPath ?? null }),
    getDocumentView: path => invoke('get_document_view', { path }),
    setDocumentView: (path, state) => invoke('set_document_view', { path, state }),
    listDocumentSiblings: (path, sequence) => invoke('list_document_siblings', { path, sequence }),
    openSiblingDocument: (currentPath, path, onBody) => invoke('open_sibling_document', { currentPath, path, onBody: onBody && new Channel<string>(onBody) }),
    saveFile: input => invoke('save_file', { input, generation: input.generation, sequence: input.sequence }),
    createFile: input => invoke('create_file', { input }),
    exportFile: input => {
      const styleOpen = '<style data-inkstone-formats>';
      const styleClose = '</style>';
      const end = input.html.startsWith(styleOpen) ? input.html.indexOf(styleClose, styleOpen.length) : -1;
      if (end < 0) return invoke('export_file', { input });
      const stylesheet = input.html.slice(styleOpen.length, end);
      const html = input.html.slice(end + styleClose.length);
      return invoke('export_file', { input: { ...input, html, stylesheet } });
    },
    confirmUnsaved: input => invoke('confirm_unsaved', { input }),
    pickImage: input => invoke('pick_image', { input: input ?? null }),
    setDirty: input => send('set_dirty', { input }),
    onMenuAction: callback => {
      menuListeners.add(callback);
      return () => { menuListeners.delete(callback); };
    },
    finishClose: input => invoke('finish_close', { input }),
  };
  Object.defineProperty(window, 'inkstone', { value: Object.freeze(api), enumerable: true });
  listenForTauriShortcuts(action => send('dispatch_shortcut', { action }));
}
