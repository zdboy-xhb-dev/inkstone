import type { DocumentBodyProgress, DocumentData, DocumentPreview } from './types';

export type SessionPage = DocumentPreview & { sessionId?: string; sourceVersion?: string };
export type DocumentSegment = { sessionId: string; sourceVersion: string; start: number; end: number; text: string };
export type Continuation = { sessionId: string; onSegment(segment: DocumentSegment): void };
export type SegmentReader = {
  readFile(path: string, encoding?: string, onBody?: DocumentBodyProgress, continuation?: Continuation): Promise<DocumentData>;
};

// Buffer at most one suffix outside React. Avoid resetting the value during
// selection while the reader is still well above the segment boundary.
export function appendAtBoundary(area: HTMLTextAreaElement, append: () => void, signal: AbortSignal) {
  const check = () => {
    if (signal.aborted || !area.isConnected || area.scrollTop + area.clientHeight * 2 < area.scrollHeight) return;
    area.removeEventListener('scroll', check);
    append();
  };
  area.addEventListener('scroll', check, { passive: true, signal });
  check();
}

// Accept only the first adjacent block from this authorized picker read. The
// decoder owns BOM, CRLF and partial Unicode sequences across block boundaries.
// A gap or invalid block leaves the first page intact until the full result.
export function continuePrefix(page: SessionPage, append: (suffix: string) => void): Continuation | undefined {
  const { sessionId, sourceVersion } = page;
  if (typeof sessionId !== 'string' || !sessionId || typeof sourceVersion !== 'string' || !sourceVersion ||
      !/\.txt$/i.test(page.name) || (page.viewStart ?? 0) !== 0 || (page.viewAnchor ?? 0) !== 0 ||
      page.encodingGuessed || !['utf8', 'utf16le', 'utf16be'].includes(page.encoding) ||
      !page.text || page.text.length > 65536 || /[\r\uD800-\uDFFF]/u.test(page.text)) return;
  let consumed = false;
  return { sessionId, onSegment(segment) {
    if (consumed || !segment || segment.sessionId !== sessionId || segment.sourceVersion !== sourceVersion) return;
    consumed = true;
    const { start, end, text } = segment;
    if (start !== page.text.length || !Number.isSafeInteger(end) || typeof text !== 'string' || !text ||
        end - start !== text.length || text.length > 65536 || /[\r\uD800-\uDFFF]/u.test(text)) return;
    // Stay below the editor's 120000-unit page cap, leaving space for the
    // first input without a page turn or a reset of the undo stack.
    const limit = 119000 - start;
    const cut = /[\uD800-\uDBFF]/.test(text[limit - 1] ?? '') ? limit - 1 : limit;
    append(text.slice(0, cut));
  } };
}
