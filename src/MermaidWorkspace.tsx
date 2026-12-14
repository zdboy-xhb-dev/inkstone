import {
  useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type PointerEvent, type ReactNode, type Ref, type RefObject,
} from 'react';
import type { FormatRenderOptions } from './formats/types';
import { registerCatalogs, useI18n } from './i18n';
import './mermaid-workspace.css';

registerCatalogs({
  'zh-CN': { documents: { mermaid: {
    view: 'Mermaid 视图', split: '分栏', source: '源码', preview: '预览',
    label: 'Mermaid 图表预览', zoom: '预览缩放', fit: '适应画布', actual: '实际大小',
    out: '缩小', in: '放大', empty: '输入 Mermaid 源码后将在这里显示图表。',
    loading: '正在生成图表…', updating: '正在更新图表…', error: '图表无法渲染：{reason}',
    imageError: '无法读取 SVG 图片。',
  } } },
  en: { documents: { mermaid: {
    view: 'Mermaid view', split: 'Split', source: 'Source', preview: 'Preview',
    label: 'Mermaid diagram preview', zoom: 'Preview zoom', fit: 'Fit canvas', actual: 'Actual size',
    out: 'Zoom out', in: 'Zoom in', empty: 'Enter Mermaid source to preview the diagram here.',
    loading: 'Rendering diagram…', updating: 'Updating diagram…', error: 'Could not render the diagram: {reason}',
    imageError: 'Could not read the SVG image.',
  } } },
});

export type MermaidDocumentPreviewProps = { source: string; theme: FormatRenderOptions['theme'] };
type DiagramImage = { src: string; alt: string; description?: string; width: number; height: number };
type Size = { width: number; height: number };
type Point = { x: number; y: number };
type Zoom = 'fit' | 'actual' | number;
const PREVIEW_DELAY = 180;
const ZOOM_STEP = 1.25;
const MAX_ZOOM = 4;
const PAN_STEP = 48;
function useDiagramPreview({ source, theme }: MermaidDocumentPreviewProps) {
  const { locale, t } = useI18n();
  const imageError = t('documents.mermaid.imageError');
  const request = useMemo(() => ({ source, theme, locale, imageError, blank: !/\S/.test(source) }), [source, theme, locale, imageError]);
  const [result, setResult] = useState<{ request: typeof request; image?: DiagramImage; error?: string } | null>(null);
  const pendingRender = useRef<Promise<unknown>>(Promise.resolve());

  useLayoutEffect(() => {
    if (request.blank) {
      setResult(null);
      return;
    }
    let active = true;
    let candidate: HTMLImageElement | undefined;
    const timer = window.setTimeout(() => {
      // Queue only Mermaid rendering. Each candidate decodes independently so
      // a superseded image cannot delay the next render or its decode.
      const render = pendingRender.current.then(async () => {
        if (!active) return;
        const { renderDiagramImage } = await import('./formats/diagram');
        if (!active) return;
        return renderDiagramImage({ kind: 'diagram', language: 'mermaid', source: request.source }, request.theme, request.locale, () => active);
      });
      pendingRender.current = render.catch(() => {});
      void render.then(async rendered => {
        if (!active || !rendered) return;
        const { src, alt, description } = rendered;
        const decoded = new Image();
        candidate = decoded;
        decoded.src = src;
        try {
          await decoded.decode();
        } catch {
          throw new Error(request.imageError);
        } finally {
          candidate = undefined;
        }
        if (!active) return;
        const width = rendered.width || decoded.naturalWidth;
        const height = rendered.height || decoded.naturalHeight;
        if (!width || !height) throw new Error(request.imageError);
        setResult({ request, image: { src, alt, description, width, height } });
      }).catch(cause => {
        if (!active) return;
        const reason = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : request.imageError;
        setResult({ request, error: reason.length > 500 ? `${reason.slice(0, 500)}…` : reason });
      });
    }, PREVIEW_DELAY);
    return () => {
      active = false;
      window.clearTimeout(timer);
      candidate?.removeAttribute('src');
    };
  }, [request]);

  return {
    image: request.blank ? undefined : result?.image,
    busy: !request.blank && result?.request !== request,
    empty: request.blank,
    error: !request.blank && result?.request === request ? result.error : undefined,
  };
}

function useCanvasSize(canvasRef: RefObject<HTMLDivElement | null>) {
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = canvas;
      if (width && height) setSize(current => current.width === width && current.height === height ? current : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [canvasRef]);
  return size;
}

export function MermaidDocumentPreview(props: MermaidDocumentPreviewProps) {
  return <MermaidPreview {...props} />;
}

function MermaidPreview({ canvasRef: providedCanvasRef, ...props }: MermaidDocumentPreviewProps & { canvasRef?: RefObject<HTMLDivElement | null> }) {
  const { t, formatNumber } = useI18n();
  const descriptionId = useId();
  const key = (label: string) => t(`documents.mermaid.${label}`);
  const localCanvasRef = useRef<HTMLDivElement>(null);
  const canvasRef = providedCanvasRef ?? localCanvasRef;
  const imageRef = useRef<HTMLImageElement>(null);
  const [zoom, setZoom] = useState<Zoom>('fit');
  const anchor = useRef<Point | null>(null);
  const drag = useRef<{ id: number; start: Point; scroll: Point } | null>(null);
  const { image, busy, empty, error } = useDiagramPreview(props);
  const { width, height } = useCanvasSize(canvasRef);
  const fit = image && width && height ? Math.min(1, width / image.width, height / image.height) : 1;
  const scale = zoom === 'fit' ? fit : zoom === 'actual' ? 1 : zoom;
  const minZoom = Math.min(0.05, fit);
  const status = empty ? key('empty') : error ? t('documents.mermaid.error', { reason: error }) : busy ? key(image ? 'updating' : 'loading') : '';

  function changeZoom(next: Zoom) {
    const canvas = canvasRef.current;
    const currentImage = imageRef.current;
    if (!canvas || !currentImage || next === zoom) return;
    anchor.current = {
      x: (canvas.scrollLeft + canvas.clientWidth / 2 - currentImage.offsetLeft) / Math.max(1, currentImage.offsetWidth),
      y: (canvas.scrollTop + canvas.clientHeight / 2 - currentImage.offsetTop) / Math.max(1, currentImage.offsetHeight),
    };
    setZoom(next);
  }

  useLayoutEffect(() => {
    const center = anchor.current;
    anchor.current = null;
    const canvas = canvasRef.current;
    const currentImage = imageRef.current;
    if (!center || !canvas || !currentImage) return;
    canvas.scrollLeft = currentImage.offsetLeft + currentImage.offsetWidth * center.x - canvas.clientWidth / 2;
    canvas.scrollTop = currentImage.offsetTop + currentImage.offsetHeight * center.y - canvas.clientHeight / 2;
  }, [zoom, canvasRef]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const canvas = event.currentTarget;
    switch (event.key) {
      case 'ArrowLeft': canvas.scrollLeft -= PAN_STEP; break;
      case 'ArrowRight': canvas.scrollLeft += PAN_STEP; break;
      case 'ArrowUp': canvas.scrollTop -= PAN_STEP; break;
      case 'ArrowDown': canvas.scrollTop += PAN_STEP; break;
      case '+': case '=': changeZoom(Math.min(MAX_ZOOM, scale * ZOOM_STEP)); break;
      case '-': case '_': changeZoom(Math.max(minZoom, scale / ZOOM_STEP)); break;
      case '0': changeZoom('fit'); break;
      case '1': changeZoom('actual'); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    const canvas = event.currentTarget;
    canvas.focus({ preventScroll: true });
    if (event.button !== 0 || !event.isPrimary || event.pointerType === 'touch') return;
    if (canvas.scrollWidth <= canvas.clientWidth && canvas.scrollHeight <= canvas.clientHeight) return;
    canvas.setPointerCapture(event.pointerId);
    canvas.dataset.dragging = 'true';
    drag.current = { id: event.pointerId, start: { x: event.clientX, y: event.clientY }, scroll: { x: canvas.scrollLeft, y: canvas.scrollTop } };
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    event.currentTarget.scrollLeft = current.scroll.x + current.start.x - event.clientX;
    event.currentTarget.scrollTop = current.scroll.y + current.start.y - event.clientY;
  }

  function stopDrag(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
  }

  return <div className="mermaid-document-preview">
    <div className="mermaid-preview__controls" role="group" aria-label={key('zoom')}>
      <button type="button" aria-pressed={zoom === 'fit'} disabled={!image} aria-keyshortcuts="0" onClick={() => changeZoom('fit')}>{key('fit')}</button>
      <button type="button" aria-pressed={zoom === 'actual'} disabled={!image} aria-keyshortcuts="1" onClick={() => changeZoom('actual')}>{key('actual')}</button>
      <div className="mermaid-preview__magnification">
        <button type="button" aria-label={key('out')} title={key('out')} aria-keyshortcuts="-" disabled={!image || scale <= minZoom} onClick={() => changeZoom(Math.max(minZoom, scale / ZOOM_STEP))}>−</button>
        <span className="mermaid-preview__percent">{image ? formatNumber(scale, { style: 'percent', maximumFractionDigits: 1 }) : '—'}</span>
        <button type="button" aria-label={key('in')} title={key('in')} aria-keyshortcuts="=" disabled={!image || scale >= MAX_ZOOM} onClick={() => changeZoom(Math.min(MAX_ZOOM, scale * ZOOM_STEP))}>+</button>
      </div>
    </div>
    <div className="mermaid-preview__body" data-has-image={Boolean(image)}>
      <div ref={canvasRef} className="mermaid-preview__canvas independent-diagram" role="region" aria-label={key('label')} tabIndex={0}
        onKeyDown={onKeyDown} onPointerDown={startDrag} onPointerMove={moveDrag} onLostPointerCapture={stopDrag}>
        <div className="mermaid-preview__stage">
          {image && <>
            <img ref={imageRef} src={image.src} alt={image.alt} draggable={false}
              aria-describedby={image.description ? descriptionId : undefined} style={{ width: image.width * scale, height: image.height * scale }} />
            {image.description && <span id={descriptionId} hidden>{image.description}</span>}
          </>}
        </div>
      </div>
      <div className="mermaid-preview__status" data-error={Boolean(error)} role="status">{status}</div>
    </div>
  </div>;
}

export type MermaidWorkspaceHandle = {
  /** Reveal the existing textarea, then run a selection or navigation command after layout. */
  revealSource(afterReveal?: () => void): void;
};
type WorkspaceProps = MermaidDocumentPreviewProps & {
  documentKey: string;
  sourceRef: RefObject<HTMLTextAreaElement | null>;
  children: ReactNode;
  ref?: Ref<MermaidWorkspaceHandle>;
};
type View = 'split' | 'source' | 'preview';
const VIEWS: readonly View[] = ['split', 'source', 'preview'];

export function MermaidWorkspace({ documentKey, ...props }: WorkspaceProps) {
  return <MermaidSession key={documentKey} {...props} />;
}

function MermaidSession({ sourceRef, children, ref, ...previewProps }: Omit<WorkspaceProps, 'documentKey'>) {
  const { t } = useI18n();
  const id = useId();
  const [view, setView] = useState<View>('split');
  const sourcePane = useRef<HTMLDivElement>(null);
  const previewPane = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const selectedView = useRef<HTMLButtonElement>(null);
  const savedSourceScroll = useRef<{ target: HTMLTextAreaElement; x: number; y: number } | null>(null);
  const focusFrom = useRef<Element | null>(null);
  const afterReveal = useRef<(() => void) | undefined>(undefined);

  function changeView(next: View) {
    if (next === view) return;
    const active = document.activeElement;
    const hiding = next === 'preview' ? sourcePane.current : next === 'source' ? previewPane.current : null;
    focusFrom.current = hiding?.contains(active) ? active : null;
    const textarea = sourceRef.current;
    if (next === 'preview' && textarea) savedSourceScroll.current = { target: textarea, x: textarea.scrollLeft, y: textarea.scrollTop };
    setView(next);
  }

  useImperativeHandle(ref, () => ({
    revealSource(callback) {
      if (view !== 'preview') {
        callback?.();
        return;
      }
      afterReveal.current = callback;
      changeView('split');
    },
  }));

  useLayoutEffect(() => {
    if (view !== 'preview' && savedSourceScroll.current) {
      const { target, x, y } = savedSourceScroll.current;
      savedSourceScroll.current = null;
      if (target === sourceRef.current) { target.scrollLeft = x; target.scrollTop = y; }
    }
    const wasFocused = focusFrom.current;
    focusFrom.current = null;
    if (wasFocused && (document.activeElement === wasFocused || document.activeElement === document.body)) {
      const target = view === 'preview' ? canvasRef.current : sourceRef.current;
      const fallback = selectedView.current;
      (target && !target.matches(':disabled') ? target : fallback)?.focus({ preventScroll: true });
    }
    if (view !== 'preview') {
      const callback = afterReveal.current;
      afterReveal.current = undefined;
      callback?.();
    }
  }, [view, sourceRef]);

  return <section className="mermaid-workspace" aria-label={t('documents.mermaid.view')} data-view={view}>
    <div className="mermaid-workspace__views" role="group" aria-label={t('documents.mermaid.view')}>
      {VIEWS.map(entry => <button key={entry} ref={view === entry ? selectedView : undefined} type="button" aria-pressed={view === entry}
        aria-controls={`${id}-source ${id}-preview`} onClick={() => changeView(entry)}>{t(`documents.mermaid.${entry}`)}</button>)}
    </div>
    <div className="mermaid-workspace__panes">
      <div className="mermaid-workspace__source" id={`${id}-source`} ref={sourcePane} hidden={view === 'preview'}>{children}</div>
      <div className="mermaid-workspace__preview" id={`${id}-preview`} ref={previewPane} hidden={view === 'source'}>
        <MermaidPreview {...previewProps} canvasRef={canvasRef} />
      </div>
    </div>
  </section>;
}
