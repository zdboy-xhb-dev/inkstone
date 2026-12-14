import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { useI18n } from './i18n';

type Props = {
  editorSection: RefObject<HTMLElement | null>;
  source: RefObject<HTMLTextAreaElement | null> | null;
  length: number;
  markdown?: string;
  reserveMinimap?: boolean;
  native?: { anchor: number; seek: (offset: number) => void };
};

const clamp = (value: number) => Math.max(0, Math.min(1, value));

function scrollMetrics(target: HTMLElement) {
  const range = Math.max(0, target.scrollHeight - target.clientHeight);
  const local = range > 0 ? clamp(target.scrollTop / range) : 0;
  const viewport = clamp(target.clientHeight / Math.max(1, target.scrollHeight));
  if (target instanceof HTMLTextAreaElement && target.dataset.paged === 'true') {
    const length = target.value.length;
    const start = Number(target.dataset.offset);
    const total = Number(target.dataset.totalLength);
    if (total > 0 && start >= 0) {
      const shown = length * viewport;
      const scrollable = Math.max(0, total - shown);
      const localSpan = length - shown;
      const progress = scrollable > 0 ? clamp((start + localSpan * local) / scrollable) : 0;
      return { range, progress, viewport: shown / total, page: { start, total, scrollable, localSpan } };
    }
  }
  return { range, progress: local, viewport, page: null };
}

function drawMarkdown(canvas: HTMLCanvasElement, markdown: string, width: number, height: number) {
  const dpr = Math.min(devicePixelRatio || 1, 2);
  canvas.width = Math.ceil(width * dpr);
  canvas.height = Math.ceil(height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  ctx.scale(dpr, dpr);
  ctx.font = '2.5px monospace';
  const styles = getComputedStyle(canvas);
  const body = styles.getPropertyValue('--muted').trim();
  const heading = styles.getPropertyValue('--accent').trim();
  const rows = Math.max(1, Math.min(256, Math.floor(height / 3)));
  const step = height / rows;
  let lastLine = -1;
  for (let row = 0; row < rows; row++) {
    const offset = Math.floor(markdown.length * row / rows);
    const start = Math.max(0, offset - 120);
    const sample = markdown.slice(start, offset + 120);
    const lineStart = sample.lastIndexOf('\n', offset - start - 1) + 1;
    const lineEnd = sample.indexOf('\n', offset - start);
    if (start + lineStart === lastLine) continue;
    lastLine = start + lineStart;
    const line = sample.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).slice(0, 64);
    ctx.fillStyle = /^\s{0,3}#{1,6}\s/.test(line) ? heading : body;
    ctx.fillText(line, 5, (row + 1) * step - 0.5, Math.max(1, width - 10));
  }
  return true;
}

export function DocumentScrollRail({ editorSection, source, length, markdown, reserveMinimap, native }: Props) {
  const { t } = useI18n();
  const track = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLSpanElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const dragging = useRef<{ pointerId: number; offset: number } | null>(null);
  const request = useRef<(progress: number) => void>(() => {});
  const getTarget = () => source ? source.current : editorSection.current?.querySelector<HTMLElement>('#document-scroll');
  const nativeView = useRef(native);
  const update = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    nativeView.current = native;
    update.current?.();
  }, [native]);

  useLayoutEffect(() => {
    const root = editorSection.current;
    const rail = track.current;
    const handle = thumb.current;
    if (!root || !rail || !handle) return;
    let frame = 0;
    let seek = 0;
    let target: HTMLElement | null = null;
    const resize = new ResizeObserver(scheduleSync);
    const mutations = new MutationObserver(scheduleSync);

    function sync() {
      frame = 0;
      const next = source ? source.current : root!.querySelector<HTMLElement>('#document-scroll');
      if (next !== target) {
        if (target) resize.unobserve(target);
        target = next;
        if (target) resize.observe(target);
      }
      if (dragging.current) return;
      const metrics = nativeView.current
        ? { progress: clamp(nativeView.current.anchor / Math.max(1, length)), viewport: 0 }
        : target && scrollMetrics(target);
      if (!metrics) return;
      const height = rail!.clientHeight;
      const size = Math.min(height, Math.max(28, height * metrics.viewport));
      handle!.style.height = `${size}px`;
      handle!.style.transform = `translateY(${(height - size) * metrics.progress}px)`;
      rail!.setAttribute('aria-valuenow', String(Math.round(metrics.progress * 100)));
    }
    function scheduleSync() {
      if (!frame) frame = requestAnimationFrame(sync);
    }
    update.current = scheduleSync;
    request.current = progress => {
      cancelAnimationFrame(seek);
      seek = requestAnimationFrame(() => {
        if (nativeView.current) {
          nativeView.current.seek(Math.round(progress * length));
          return;
        }
        const current = source ? source.current : root.querySelector<HTMLElement>('#document-scroll');
        if (!current) return;
        const { page, range } = scrollMetrics(current);
        if (!page) { current.scrollTo({ top: progress * range, behavior: 'instant' }); scheduleSync(); return; }
        const from = Math.round(progress * page.scrollable);
        const atBottom = progress === 1 && page.start + (current as HTMLTextAreaElement).value.length >= page.total;
        if (atBottom || (from >= page.start && from <= page.start + page.localSpan)) {
          current.scrollTop = atBottom ? range : range * (from - page.start) / Math.max(1, page.localSpan);
          scheduleSync();
        } else {
          current.dispatchEvent(new CustomEvent('inkstone:source-range', { detail: { from: progress === 1 ? page.total : from, scrollOnly: true } }));
        }
      });
    };
    resize.observe(rail);
    const content = root.querySelector('.paper-column');
    if (content && !source) resize.observe(content);
    if (source) mutations.observe(root, { childList: true, subtree: true });
    root.addEventListener('scroll', scheduleSync, true);
    root.addEventListener('input', scheduleSync, true);
    sync();
    return () => {
      update.current = null;
      request.current = () => {};
      dragging.current = null;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(seek);
      resize.disconnect();
      mutations.disconnect();
      root.removeEventListener('scroll', scheduleSync, true);
      root.removeEventListener('input', scheduleSync, true);
    };
  }, [editorSection, source, length]);

  useEffect(() => {
    const image = canvas.current;
    const rail = track.current;
    if (!image || !rail || !markdown) return;
    let cancelDraw: (() => void) | undefined;
    function scheduleDraw() {
      cancelDraw?.();
      if (!image || !rail) return;
      // Keep the previous drawing until the replacement is ready. The canvas
      // never handles pointer events or changes the width of the track.
      const draw = () => {
        if (rail.clientWidth && rail.clientHeight && drawMarkdown(image, markdown!, rail.clientWidth, rail.clientHeight)) image.hidden = false;
      };
      if (typeof window.requestIdleCallback === 'function') {
        const idle = window.requestIdleCallback(draw, { timeout: 250 });
        cancelDraw = () => window.cancelIdleCallback(idle);
      } else {
        const timer = setTimeout(draw, 0);
        cancelDraw = () => clearTimeout(timer);
      }
    }
    const resize = new ResizeObserver(scheduleDraw);
    resize.observe(rail);
    const theme = new MutationObserver(scheduleDraw);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    scheduleDraw();
    return () => { cancelDraw?.(); resize.disconnect(); theme.disconnect(); };
  }, [markdown]);

  function slide(clientY: number) {
    const rail = track.current;
    const handle = thumb.current;
    if (!rail || !handle || !dragging.current) return;
    const top = rail.getBoundingClientRect().top;
    const distance = Math.max(0, rail.clientHeight - handle.offsetHeight);
    if (!distance) return;
    const progress = clamp((clientY - top - dragging.current.offset) / distance);
    handle.style.transform = `translateY(${progress * distance}px)`;
    rail.setAttribute('aria-valuenow', String(Math.round(progress * 100)));
    request.current(progress);
  }

  return <div ref={track} className={`document-scroll-rail${reserveMinimap || markdown ? ' has-minimap' : ''}`} role="scrollbar" aria-label={t('app.editor.scrollDocument')} aria-orientation="vertical" aria-controls="document-scroll" aria-valuemin={0} aria-valuemax={100} aria-valuenow={0} tabIndex={0}
    onPointerDown={event => {
      if (event.button !== 0 || !thumb.current) return;
      const box = thumb.current.getBoundingClientRect();
      const inThumb = event.clientY >= box.top && event.clientY <= box.bottom;
      event.preventDefault();
      dragging.current = { pointerId: event.pointerId, offset: inThumb ? event.clientY - box.top : box.height / 2 };
      event.currentTarget.setPointerCapture(event.pointerId);
      if (!inThumb) slide(event.clientY);
    }}
    onPointerMove={event => { if (dragging.current?.pointerId === event.pointerId) slide(event.clientY); }}
    onLostPointerCapture={() => { dragging.current = null; }}
    onKeyDown={event => {
      const target = getTarget();
      const progress = native ? clamp(native.anchor / Math.max(1, length)) : target && scrollMetrics(target).progress;
      if (progress == null) return;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1
        : event.key === 'ArrowUp' ? progress - 0.025 : event.key === 'ArrowDown' ? progress + 0.025
        : event.key === 'PageUp' ? progress - 0.15 : event.key === 'PageDown' ? progress + 0.15 : null;
      if (next !== null) { event.preventDefault(); request.current(clamp(next)); }
    }}>
    {markdown && <canvas ref={canvas} aria-hidden="true" hidden />}
    <span ref={thumb} className="document-scroll-thumb" aria-hidden="true" />
  </div>;
}
