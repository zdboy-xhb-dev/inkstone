import { captureSourceScroll } from './navigation';
import { paintStartupContent } from './startup-paint';
import { markStartupTrace, releaseStartupTrace, startupTraceEnabled } from './startup-trace';
import type { Candidate, PresentationHost, StartupFlow } from './startup-surface-protocol';

export function physicalRect(element: Element) {
  const box = element.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  const x = Math.round(box.left * ratio);
  const y = Math.round(box.top * ratio);
  return { x, y, width: Math.round(box.right * ratio) - x, height: Math.round(box.bottom * ratio) - y };
}

type Surface = { stage: Candidate['stage']; target: HTMLElement; name?: string; anchor?: number };

export function tagFrame(target: HTMLElement, key: Candidate['key']) {
  const { generation, viewport, layout, paint } = key;
  const id = [generation, viewport, layout, paint].join('.');
  target.dataset.inkstoneFrame = id;
  return () => {
    if (target.dataset.inkstoneFrame === id) delete target.dataset.inkstoneFrame;
  };
}

// There is one reveal call, but each committed surface gets its own receipt.
// Only the current owner can release an upgrade or request recovery. A late
// resolution from a previous viewport must never clear a newer visible frame.
export function startupSurface(api: PresentationHost, flow: StartupFlow | undefined, onFailure: (error: unknown) => void) {
  let first = true;
  let layout = flow?.layout ?? 0;
  let viewport = 0;
  let paint = 0;
  let serial = 0;
  let stop: (() => void) | undefined;
  let retry: (() => void) | undefined;
  let previousLayout = '';
  let stillPresented: (() => boolean) | undefined;
  let legacy: Promise<unknown> | undefined;
  let observed = false;
  let clearFrame: (() => void) | undefined;
  function cancel() {
    serial++;
    clearFrame?.();
    clearFrame = undefined;
    stop?.();
    retry = undefined;
    stillPresented = undefined;
  }
  function present(surface: Surface): Promise<boolean> {
    cancel();
    // A late app mount owns recovery from here on. The host timeout screen
    // lives outside React and must not obscure a new, independently checked key.
    document.querySelector('[data-startup-timeout]')?.remove();
    const owner = serial;
    const { target, stage, name } = surface;
    const loading = stage === 'loading';
    if (!observed) {
      observed = true;
      // Observation runs alongside host compositing. FCP alone cannot prove
      // that this viewport of this document reached the desktop.
      legacy = paintStartupContent();
    }
    if (!api.windowReady || flow?.surface === 'native') return Promise.resolve(true);
    return new Promise(resolve => {
      let done = false;
      let frame = 0;
      let last = '';
      let current = 0;
      let repeated = false;
      const resize = new ResizeObserver(() => schedule());
      const typography = new MutationObserver(() => schedule());
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        resize.disconnect();
        typography.disconnect();
        window.removeEventListener('resize', schedule);
        target.removeEventListener('scroll', schedule);
        cancelAnimationFrame(frame);
        stop = undefined;
        retry = undefined;
        resolve(ok);
      };
      stop = () => finish(false);
      function geometry() {
        const rect = physicalRect(target);
        const style = getComputedStyle(target);
        const layoutKey = [rect.x, rect.y, rect.width, rect.height, devicePixelRatio, style.fontFamily,
          style.fontSize, style.fontWeight, style.lineHeight, style.letterSpacing, style.whiteSpace, style.tabSize,
          style.padding, style.overflowWrap, document.documentElement.dataset.theme].join('|');
        const key = [layoutKey, target.scrollTop, target.scrollLeft, target.dataset.offset].join('|');
        return { rect, key, layoutKey };
      }
      function schedule() {
        if (!frame && !retry) frame = requestAnimationFrame(() => { frame = 0; void send(); });
      }
      async function send(force = false) {
        if (done || owner !== serial || !target.isConnected) return;
        const { rect, key, layoutKey } = geometry();
        if (!rect.width || !rect.height || (!force && last === key)) return;
        if (previousLayout && previousLayout !== layoutKey) layout++;
        if (key !== last) { viewport++; repeated = false; }
        last = key;
        previousLayout = layoutKey;
        const id = current = ++paint;
        const offset = Number(target.dataset.offset || 0);
        let anchor = surface.anchor ?? offset;
        if (target instanceof HTMLTextAreaElement) {
          anchor = offset + (target.scrollTop > 0 ? captureSourceScroll(target).index : 0);
        }
        const candidate: Candidate | undefined = flow && {
          key: { generation: flow.generation, layout, viewport, paint: id },
          requestId: flow.requestId, surface: 'web', stage, rect, viewStart: offset, anchor,
        };
        try {
          const painted = !candidate && first ? Boolean(await legacy) : false;
          if (done || owner !== serial || current !== id) return;
          // A body may supersede loading before a legacy FCP observer fires.
          // Consume the one reveal only at the point where we actually send it.
          const initial = first;
          first = false;
          if (candidate) clearFrame = tagFrame(target, candidate.key);
          if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) markStartupTrace(initial ? 'window_ready_start' : 'startup_candidate_start', { painted, loading, stage });
          let receipt;
          if (initial) {
            const pending = api.windowReady!(name, painted, loading, candidate);
            if (!candidate) legacy = Promise.resolve(pending);
            receipt = await pending;
          } else if (candidate && api.startupCandidate) receipt = await api.startupCandidate(candidate);
          else if (!candidate) await legacy;
          if (owner !== serial || done || current !== id) return;
          if (candidate) {
            if (geometry().key !== key) {
              // The reply was consumed for a different view. Even if scrolling
              // snaps back before the queued frame, this view needs a new receipt.
              last = '';
              schedule();
              return;
            }
            // A busy compositor or a layout change can invalidate one copy.
            // A retry needs a new paint id and its own measured receipt.
            if (!repeated && (receipt?.status === 'superseded' || receipt?.status === 'failed' || receipt?.status === 'timeout')) {
              repeated = true;
              void send(true);
              return;
            }
            if (!receipt || receipt.status !== 'presented' || receipt.stage !== stage ||
                receipt.key.generation !== candidate.key.generation || receipt.key.viewport !== viewport ||
                receipt.key.layout !== layout || receipt.key.paint !== id) {
              throw new Error(`startup_candidate (${receipt?.status ?? 'missing'})`);
            }
          }
          if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) {
            markStartupTrace(initial ? 'window_ready_returned' : 'startup_candidate_returned', { stage });
            releaseStartupTrace();
          }
          document.documentElement.dataset.inkstonePresented = 'true';
          stillPresented = () => !candidate || (owner === serial && target.isConnected && geometry().key === key);
          finish(true);
        } catch (error) {
          if (owner !== serial || done || current !== id) return;
          retry = () => {
            retry = undefined;
            clearFrame?.();
            document.querySelector('[data-startup-timeout]')?.remove();
            frame = requestAnimationFrame(() => {
              frame = 0;
              if (!target.isConnected) {
                if (owner === serial && !done) onFailure(error);
                return;
              }
              void send(true);
            });
          };
          document.querySelector('[data-startup-timeout]')?.remove();
          onFailure(error);
        }
      }
      if (flow) {
        resize.observe(target);
        const attributes = { attributes: true, attributeFilter: ['style', 'class', 'wrap', 'data-theme', 'data-offset'] };
        for (const element of [target, target.closest('.app'), document.documentElement]) {
          if (element) typography.observe(element, attributes);
        }
        target.addEventListener('scroll', schedule, { passive: true });
        window.addEventListener('resize', schedule);
      }
      void send();
    });
  }
  // Present the actionable alert without resolving the document's pending
  // promise. Only a verified body can finish that promise and enable editing.
  function recover(target: HTMLElement) {
    if (!flow || !api.startupCandidate || !retry || flow.surface === 'native') return;
    const key = { generation: flow.generation, viewport: ++viewport, layout: ++layout, paint: ++paint };
    clearFrame?.();
    clearFrame = tagFrame(target, key);
    void api.startupCandidate({ key, requestId: flow.requestId, surface: 'web', stage: 'recovery',
      rect: physicalRect(target), viewStart: 0, anchor: 0 }).catch(error => console.error('startup recovery', error));
  }
  return { present, cancel, recover, retry: () => retry?.(), isCurrent: () => stillPresented?.() ?? !flow };
}
