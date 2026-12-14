import { formatForPath } from './formats/types';

// Load only the renderer selected by the target. A failed import is retriable.
function renderer<T>(load: () => Promise<T>) {
  let module: T | undefined;
  let pending: Promise<T> | undefined;
  return {
    load: () => pending ??= load().then(result => module = result, error => { pending = undefined; throw error; }),
    get current() { return module; },
  };
}

export const richRenderer = renderer(() => import('./startup-surface-rich'));
export const htmlRenderer = renderer(() => import('./HtmlDocumentPreview'));
export const specialRenderer = renderer(() => import('./special-documents'));

export function warmTargetRenderer(name: string, sourceOnly?: boolean) {
  const format = formatForPath(name);
  const target = format === 'html' ? htmlRenderer : format ? specialRenderer
    : sourceOnly || /\.txt$/i.test(name) ? null : richRenderer;
  // The later preparation awaits the real import and reports any errors there.
  void target?.load().catch(() => {});
}
