import { startTransition, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useI18n } from './i18n';
import { restoreSourceScroll, revealSourceRange } from './navigation';
import type { DocumentPreview } from './types';

const PAGE = 60000;
const MAX_PAGE = PAGE * 2;

function safeBoundary(text: string, position: number) {
  position = Math.max(0, Math.min(position, text.length));
  const before = text.charCodeAt(position - 1);
  const after = text.charCodeAt(position);
  const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return splitsPair ? position + 1 : position;
}

function pageAround(text: string, from: number, to = from) {
  const start = safeBoundary(text, Math.min(from - PAGE / 4, text.length - PAGE));
  const end = safeBoundary(text, Math.max(start + PAGE, Math.min(to, from + PAGE / 2)));
  return { start, end };
}

type Range = { from: number; to?: number; align?: 'start' | 'center'; direction?: 'forward' | 'backward' | 'none'; caret?: number; focus?: boolean; previousPage?: boolean; scrollOnly?: boolean };
type Props = {
  markdown: string;
  onChange(value: string): void;
  sourceRef: RefObject<HTMLTextAreaElement | null>;
  loading: boolean;
  reading?: boolean;
  initialAnchor?: number;
  largeText?: boolean;
  preview?: DocumentPreview | null;
  onViewportPending?(pending: boolean): void;
};

// Both a short source buffer and a paged document use SourceEditor's textarea.
// The epoch changes only when a different editable window must lose its undo
// history. A verified, previously read-only slice has no edits to discard.
export function useTextPage({ markdown, onChange, sourceRef, loading, reading, initialAnchor = 0, largeText, preview, onViewportPending }: Props) {
  const { t, formatNumber } = useI18n();
  const paged = Boolean(largeText && !preview);
  const initialPage = () => pageAround(markdown, Math.max(0, Math.min(initialAnchor, markdown.length)));
  const [page, setPage] = useState(initialPage);
  const [epoch, setEpoch] = useState(0);
  const [snapshot, setSnapshot] = useState({ markdown, preview, paged });
  const expected = useRef<string | null>(null);
  if (snapshot.markdown !== markdown || snapshot.preview !== preview || snapshot.paged !== paged) {
    setSnapshot({ markdown, preview, paged });
    const previous = snapshot.preview;
    if (previous && !preview && paged) {
      // Keep the exact start of a verified history window. Re-centering it
      // changes soft wraps, even when the global character anchor is correct.
      const start = previous.viewStart ?? 0;
      const matches = markdown.slice(start, start + previous.text.length) === previous.text;
      // Never trim a visible suffix back to the nominal page length. A
      // horizontal selection or a long wrapped line may still depend on it.
      const length = Math.max(previous.text.length, PAGE);
      setPage(matches ? { start, end: safeBoundary(markdown, start + length) } : initialPage());
    } else if (paged && expected.current !== markdown) {
      setEpoch(value => value + 1);
      setPage(!snapshot.paged || page.start >= markdown.length
        ? pageAround(markdown, snapshot.paged ? markdown.length : initialAnchor)
        : { start: safeBoundary(markdown, page.start), end: safeBoundary(markdown, page.end) });
    }
    expected.current = null;
  }
  const pending = useRef<Range | null>(null);
  const [navigation, setNavigation] = useState<Range | null>(null);
  const latestNavigation = useRef<Range | null>(null);
  const railSelection = useRef<{ from: number; to: number; direction: Range['direction'] } | null>(null);
  const composing = useRef(false);
  useEffect(() => () => onViewportPending?.(false), [onViewportPending]);
  const start = paged ? safeBoundary(markdown, page.start) : 0;
  const end = paged ? safeBoundary(markdown, page.end) : markdown.length;
  const text = preview?.text ?? (paged ? markdown.slice(start, end) : markdown);
  const show = (range: Range) => {
    if (!paged || loading || composing.current) return;
    const from = Math.max(0, Math.min(range.from, markdown.length));
    const target = sourceRef.current;
    if (range.scrollOnly && target) {
      railSelection.current ??= { from: start + target.selectionStart, to: start + target.selectionEnd, direction: target.selectionDirection };
    } else railSelection.current = null;
    const request = { ...range, from, focus: range.focus ?? target === target?.ownerDocument.activeElement };
    latestNavigation.current = request;
    onViewportPending?.(true);
    startTransition(() => {
      setNavigation(request);
      setEpoch(value => value + 1);
      setPage(pageAround(markdown, from, range.to));
    });
  };
  useLayoutEffect(() => {
    const textarea = sourceRef.current;
    if (!textarea || !paged) return;
    const navigate = (event: Event) => {
      const range = (event as CustomEvent<Range>).detail;
      show({ ...range, focus: textarea.ownerDocument.activeElement === textarea });
    };
    const turnPage = (event: Event) => {
      const { direction } = (event as CustomEvent<{ direction: number }>).detail;
      if (direction > 0 && end < markdown.length) show({ from: end });
      if (direction < 0 && start > 0) show({ from: start, previousPage: true });
    };
    textarea.addEventListener('inkstone:source-range', navigate);
    textarea.addEventListener('inkstone:reader-boundary', turnPage);
    const currentNavigation = navigation && navigation === latestNavigation.current ? navigation : null;
    const range = currentNavigation ?? pending.current;
    let frame = 0;
    if (range) {
      pending.current = null;
      if (range.focus !== false && (document.activeElement === document.body || document.activeElement === textarea)) textarea.focus({ preventScroll: true });
      if (range.scrollOnly) {
        const selection = railSelection.current;
        if (selection && selection.from >= start && selection.to <= end) {
          textarea.setSelectionRange(selection.from - start, selection.to - start, selection.direction);
        }
        restoreSourceScroll(textarea, { index: range.from - start, offset: start, inset: 0 });
      } else {
        revealSourceRange(textarea, range.from, Math.min(range.to ?? range.from, end), range.align, range.direction, range.caret);
        if (range.previousPage) {
          const lineHeight = parseFloat(getComputedStyle(textarea).lineHeight);
          textarea.scrollTop = Math.max(0, textarea.scrollTop - textarea.clientHeight + lineHeight * 2);
        }
      }
      if (currentNavigation) {
        frame = requestAnimationFrame(() => {
          if (latestNavigation.current !== currentNavigation) return;
          latestNavigation.current = null;
          onViewportPending?.(false);
        });
      }
    }
    return () => {
      cancelAnimationFrame(frame);
      textarea.removeEventListener('inkstone:source-range', navigate);
      textarea.removeEventListener('inkstone:reader-boundary', turnPage);
    };
  }, [markdown, start, end, sourceRef, epoch, navigation, onViewportPending, paged, loading]);

  const replace = (value: string, caret: number) => {
    if (reading || loading || preview) return;
    if (!paged) { onChange(value); return; }
    const next = markdown.slice(0, start) + value + markdown.slice(end);
    expected.current = next;
    if (value.length > MAX_PAGE && !composing.current) {
      const from = safeBoundary(next, start + caret);
      pending.current = { from };
      setEpoch(value => value + 1);
      setPage(pageAround(next, from));
    } else {
      setPage({ start, end: safeBoundary(next, start + value.length) });
    }
    onChange(next);
  };
  const controls = !reading && (paged || preview) && <nav className="text-pages" aria-label={t('paged.navigation')}>
    <div className="text-page-actions">
      <button type="button" disabled={!paged || loading || start === 0} onClick={() => show({ from: 0 })}>{t('paged.first')}</button>
      <button type="button" disabled={!paged || loading || start === 0} onClick={() => show({ from: Math.max(0, start - PAGE * 3 / 4) })}>{t('paged.previous')}</button>
      <button type="button" disabled={!paged || loading || end >= markdown.length} onClick={() => show({ from: end })}>{t('paged.next')}</button>
      <button type="button" disabled={!paged || loading || end >= markdown.length} onClick={() => show({ from: markdown.length })}>{t('paged.last')}</button>
    </div>
    {paged && <span className="text-page-range" title={t('paged.rangeTitle')}>{t('paged.range', { start: formatNumber(text.length ? start + 1 : start), end: formatNumber(end), total: formatNumber(markdown.length) })}<span className="text-page-help">{t('paged.help')}</span></span>}
  </nav>;
  return {
    text, epoch, controls, paged, start,
    clearSelection: () => { railSelection.current = null; },
    events: {
      onCompositionStart: () => { composing.current = true; },
      onCompositionEnd: () => { composing.current = false; },
      onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => {
        railSelection.current = null;
        replace(event.currentTarget.value, event.currentTarget.selectionEnd);
      },
      onPaste: (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
        if (reading || loading || preview) { event.preventDefault(); return; }
        if (!paged) return;
        const inserted = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
        const { value, selectionStart, selectionEnd } = event.currentTarget;
        if (value.length - (selectionEnd - selectionStart) + inserted.length > MAX_PAGE) {
          event.preventDefault();
          replace(value.slice(0, selectionStart) + inserted + value.slice(selectionEnd), selectionStart + inserted.length);
        }
      },
    },
  };
}
