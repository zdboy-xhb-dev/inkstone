import { markStartupTrace, startupTraceEnabled } from './startup-trace';

export function paintStartupContent(): Promise<boolean> {
  const html = document.documentElement;
  const committedAt = performance.now();
  html.dataset.inkstoneReady = 'true';
  if (!html.hasAttribute('data-inkstone-starting') || !globalThis.PerformanceObserver?.supportedEntryTypes.includes('paint')) {
    if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) {
      markStartupTrace('startup_fcp', { outcome: html.hasAttribute('data-inkstone-starting') ? 'unsupported' : 'not_starting', committed_ms: committedAt });
    }
    return Promise.resolve(false);
  }
  // Until this commit the bootstrap stylesheet hides all application content.
  // Chromium reports the first presentation of text/images from this layout.
  return new Promise(resolve => {
    const finish = (painted: boolean, paintTime?: number) => {
      clearTimeout(timeout);
      observer.disconnect();
      if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) {
        const recorded = performance.getEntriesByName('first-contentful-paint', 'paint')[0];
        markStartupTrace('startup_fcp', {
          outcome: painted ? 'success' : 'timeout',
          committed_ms: committedAt,
          paint_time_ms: paintTime ?? recorded?.startTime ?? null,
        });
      }
      resolve(painted);
    };
    const observer = new PerformanceObserver(list => {
      if (import.meta.env.VITE_INKSTONE_STARTUP_DIAGNOSTIC === '1' && startupTraceEnabled) {
        const entry = list.getEntriesByName('first-contentful-paint').find(item => item.startTime >= committedAt);
        if (entry) finish(true, entry.startTime);
      } else if (list.getEntriesByName('first-contentful-paint').some(entry => entry.startTime >= committedAt)) {
        finish(true);
      }
    });
    const timeout = window.setTimeout(() => finish(false), 100);
    observer.observe({ type: 'paint', buffered: true });
  });
}
