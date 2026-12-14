import { warmTargetRenderer } from './startup-surface-modules';
import type { DocumentSegment } from './startup-surface-segments';
import type { DocumentBodyProgress, DocumentData, DocumentPreview, DocumentViewState } from './types';
import type { StartupSnapshot as StartupState } from './startup-surface-protocol';

const normalizePath = (path: string) => path.replaceAll('\\', '/').toLowerCase();
const samePath = (left?: string | null, right?: string | null) => Boolean(left && right && normalizePath(left) === normalizePath(right));
export const requestPreviewKey = (requestId: string) => `request:${requestId}`;
export const lastPreviewKey = (path: string) => `last:${normalizePath(path)}`;

export function usablePage(page: DocumentPreview, view?: DocumentViewState | null) {
  if (!page.textVerified && (!page.bom || page.encodingGuessed)) return null;
  const offset = page.viewStart ?? 0;
  const anchor = page.viewAnchor ?? 0;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(anchor) || offset < 0 || anchor < 0 || anchor > page.text.length) return null;
  if (!/[^\p{White_Space}\uFEFF]/u.test(page.text) || page.viewMode === 'rich' || view?.mode === 'rich') return null;
  if (!/\.(txt|md|markdown|mdown|mkd)$/i.test(page.name)) return null;
  if (!/\.txt$/i.test(page.name) && page.totalBytes <= 4 * 1024 * 1024 + 4) return null;
  if (view && (view.anchor !== offset + anchor || (view.scrollTop > 0 && page.viewAnchor === undefined))) return null;
  // A saved reading mode at offset zero has no separate history slice.
  if (view && page.viewMode === undefined) return { ...page, viewMode: view.mode, viewPageInset: view.pageInset };
  return page;
}

type Read = {
  key: string;
  preview?: Promise<DocumentPreview | null>;
  view?: Promise<DocumentViewState | null>;
  full?: Promise<DocumentData | null>;
  body?: string;
  onBody?: DocumentBodyProgress;
  segment?: DocumentSegment;
  onSegment?: (segment: DocumentSegment) => void;
};
let slot: Read | null = null;

// Only consume a primed read for the very same activation. Progress may arrive
// before the App module or its listeners do. Replay that witness exactly once.
export function takeStartupRead(requestId?: string | null, path?: string | null) {
  const key = requestId ? requestPreviewKey(requestId) : path ? lastPreviewKey(path) : null;
  if (!key || slot?.key !== key) return null;
  const read = slot;
  slot = null;
  return {
    preview: read.preview,
    view: read.view,
    subscribeSegment: (receive: (segment: DocumentSegment) => void) => {
      if (read.segment) receive(read.segment);
      else read.onSegment = receive;
      return () => { read.onSegment = undefined; };
    },
    full: read.full && ((onBody: DocumentBodyProgress) => {
      read.onBody = onBody;
      if (read.body) onBody(read.body);
      return read.full!;
    }),
  };
}

export function primeStartupPreview(startup: StartupState): void {
  slot = null;
  const api = window.inkstone;
  const request = startup.requests[0];
  const target = request ?? startup.lastDocument;
  if (!api || !target || startup.startupFlow?.surface === 'native') return;
  warmTargetRenderer(target.name, target.previewEligible);
  const read: Read = { key: request ? requestPreviewKey(request.id) : lastPreviewKey(target.path) };
  slot = read;
  if (request) read.view = api.getDocumentView?.(target.path).catch(() => null);
  else read.view = Promise.resolve(startup.lastDocument?.view ?? null);
  // On a slow volume the renderer can beat the very first file metadata
  // lookup. Subscribe to that same authorized session without probing again.
  const pending = startup.startupFlow?.previewPending && startup.startupFlow.requestId === (request?.id ?? null);
  if (target.previewEligible || startup.startupPreview || pending) {
    const page = startup.startupPreview;
    if (page && samePath(page.path, target.path)) read.preview = Promise.resolve(page);
    else if (api.readDocumentPreview) {
      read.preview = api.readDocumentPreview(request ? { requestId: request.id } : {})
        .then(value => value && samePath(value.path, target.path) ? value : null, () => null);
    }
  }
  const witness: DocumentBodyProgress = name => {
    if (read.body || !name) return;
    read.body = name;
    read.onBody?.(name);
  };
  // A legacy host can consume the page slot on a full read. Start as soon
  // as that one IPC has returned, independently of React, view lookup or
  // presentation. Coordinated sessions keep the page available either way.
  if (request || api.restoreLastDocument) {
    // This channel and the first page may arrive in either order, even
    // before React mounts. Keep only one bounded block for this activation.
    const segment = startup.startupFlow && read.preview ? (value: DocumentSegment) => {
      if (read.segment || !value || typeof value.text !== 'string' || value.text.length > 65536) return;
      read.segment = value;
      read.onSegment?.(value);
    } : undefined;
    const full = () => request ? api.openRequestedFile(request.id, witness, segment) : api.restoreLastDocument!(undefined, witness, segment);
    read.full = read.preview && !startup.startupFlow ? read.preview.then(full) : full();
    void read.full.catch(() => {});
  }
}
