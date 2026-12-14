import { collectEquationTags } from './equations';
import { escapeHtml } from './html';
import styles from './styles.css?raw';
import { diagramFromFence, type FormatInput, type FormatRenderOptions, type RenderedFormat } from './types';

export { collectEquationTags } from './equations';
export { mathAt, scanMarkdownFormats } from './markdown';
export { diagramFromFence, formatForPath } from './types';
export { parseXMind, parseXMindContent, renderXMindPreview, xmindToMarkdown } from './xmind';
export type * from './types';
export type * from './xmind';

const placeholder = '[data-inkstone-format]';
const previews = new WeakMap<HTMLElement, object>();

function errorText(error: unknown, english: boolean): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : english ? 'Check the source.' : '渲染失败，请检查源码。';
  return message.length > 500 ? message.slice(0, 500) + '…' : message;
}

export async function renderFormat(input: FormatInput, options: FormatRenderOptions = {}): Promise<RenderedFormat> {
  try {
    if (input.kind === 'math') {
      const { renderMath } = await import('./math');
      const html = renderMath(input, options);
      await import('./math-styles');
      return { kind: input.kind, html };
    }
    return { kind: input.kind, html: await (await import('./diagram')).renderDiagram(input, options.theme, options.locale) };
  } catch (cause) {
    const english = options.locale === 'en';
    const error = errorText(cause, english);
    const prefix = english ? (input.kind === 'math' ? 'Could not render the formula: ' : 'Could not render the diagram: ')
      : (input.kind === 'math' ? '公式无法渲染：' : '图表无法渲染：');
    const raw = input.raw ?? input.source;
    const block = input.kind === 'diagram' || input.displayMode ? ' inkstone-format-block-error' : '';
    const html = `<span class="inkstone-format-error${block}"><span class="inkstone-format-error-message" role="status">${prefix}${escapeHtml(error)}</span> <code>${escapeHtml(raw)}</code></span>`;
    return { kind: input.kind, html, error };
  }
}

export async function getFormatStylesheet(includeMath = false): Promise<string> {
  return includeMath ? `${(await import('./math-styles')).mathStyles}\n${styles}` : styles;
}

function installStyle(target: HTMLElement, key: string, css: string) {
  const root = target.getRootNode();
  const container = root instanceof ShadowRoot ? root : target.ownerDocument.head;
  if (container.querySelector(`style[data-inkstone-format-style="${key}"]`)) return;
  const style = target.ownerDocument.createElement('style');
  style.dataset.inkstoneFormatStyle = key;
  style.textContent = css;
  container.append(style);
}

/** Only the last request for a NodeView is installed if its source changes during rendering. */
export async function mountFormatPreview(target: HTMLElement, input: FormatInput, options: FormatRenderOptions = {}): Promise<RenderedFormat> {
  const request = {};
  previews.set(target, request);
  const rendered = await renderFormat(input, options);
  if (previews.get(target) !== request) return rendered;
  if (input.kind === 'math' && !rendered.error) {
    const { mathStyles } = await import('./math-styles');
    if (previews.get(target) !== request) return rendered;
    installStyle(target, 'math', mathStyles);
  }
  installStyle(target, 'layout', styles);
  target.innerHTML = rendered.html;
  return rendered;
}

/** Call before exposing raw source or destroying a preview node. */
export function cancelFormatPreview(target: HTMLElement) {
  previews.delete(target);
}

/** An inert DOM node for schema serialization, where asynchronous node views cannot be used. */
export function createFormatPlaceholder(document: Document, input: FormatInput): HTMLElement {
  const element = document.createElement('span');
  element.dataset.inkstoneFormat = input.kind;
  if (input.kind === 'math') element.dataset.display = input.displayMode ? 'block' : 'inline';
  else element.dataset.language = input.language;
  if (input.raw !== undefined) element.dataset.raw = input.raw;
  element.textContent = input.source;
  return element;
}

function readPlaceholder(node: Element): FormatInput | null {
  const kind = node.getAttribute('data-inkstone-format');
  const source = node.textContent ?? '';
  const raw = node.getAttribute('data-raw') ?? undefined;
  if (kind === 'math') {
    const open = node.getAttribute('data-open');
    const close = node.getAttribute('data-close');
    const original = raw ?? (open !== null || close !== null ? (open ?? '') + source + (close ?? '') : undefined);
    return { kind, source, raw: original, displayMode: node.getAttribute('data-display') === 'block' };
  }
  if (kind === 'diagram') {
    const diagram = diagramFromFence(node.getAttribute('data-language') ?? '', source);
    return diagram && { ...diagram, raw };
  }
  return null;
}

/** Replaces only explicit format nodes in the detached export DOM and supplies self-contained CSS. */
export async function renderFormatPlaceholders(root: DocumentFragment | Element, options: FormatRenderOptions = {}) {
  const entries = Array.from(root.querySelectorAll(placeholder), node => ({ node, input: readPlaceholder(node) }))
    .filter((entry): entry is { node: Element; input: FormatInput } => entry.input !== null);
  if (!entries.length) return { css: '', results: [] as RenderedFormat[] };
  const equationTags = options.equationTags ?? collectEquationTags(entries.map(({ input }) => input));
  const results = await Promise.all(entries.map(({ input }) => renderFormat(input, { ...options, equationTags })));
  const template = root.ownerDocument!.createElement('template');
  for (const [index, { node }] of entries.entries()) {
    template.innerHTML = results[index].html;
    node.replaceWith(template.content);
  }
  return { css: await getFormatStylesheet(results.some(result => result.kind === 'math' && !result.error)), results };
}
