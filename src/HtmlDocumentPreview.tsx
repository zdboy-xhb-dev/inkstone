import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import './html-document-preview.css';

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

// Only elements with static, non-resource-loading behavior are copied into the result.
const SAFE_ELEMENTS = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br',
  'caption', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'dfn', 'div', 'dl', 'dt',
  'em', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
  'hgroup', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'ol', 'p', 'pre',
  'q', 'rp', 'rt', 'ruby', 's', 'samp', 'section', 'small', 'span', 'strong', 'sub',
  'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'u', 'ul', 'var',
]);

// Dropping these subtrees also prevents source code, fallback content, and form values
// from being presented as part of the document.
const DROP_CONTENT = new Set([
  'audio', 'base', 'button', 'canvas', 'datalist', 'embed', 'form', 'head', 'iframe',
  'input', 'link', 'map', 'math', 'meta', 'noembed', 'noscript', 'object', 'option',
  'picture', 'script', 'select', 'source', 'style', 'template', 'textarea', 'title',
  'track', 'video', 'svg',
]);

const color = /^(?:#[\da-f]{3,8}|[a-z]+|(?:rgba?|hsla?)\([\d.,%+\-\s/]+\))$/i;
const length = /^(?:-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|pt|pc|cm|mm|in|em|rem|ch|ex|%|vw|vh|vmin|vmax)?|auto|normal)(?:\s+(?:-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|pt|pc|cm|mm|in|em|rem|ch|ex|%|vw|vh|vmin|vmax)?|auto|normal)){0,3}$/i;
const SAFE_STYLE_VALUES: Record<string, RegExp> = {
  color,
  'background-color': color,
  'border-color': color,
  'font-family': /^[\p{L}\p{N}\s,'"_-]{1,160}$/u,
  'font-size': length,
  'font-style': /^(?:normal|italic|oblique)$/i,
  'font-weight': /^(?:normal|bold|bolder|lighter|[1-9]00)$/i,
  'letter-spacing': length,
  'line-height': length,
  'margin': length,
  'margin-top': length,
  'margin-right': length,
  'margin-bottom': length,
  'margin-left': length,
  'padding': length,
  'padding-top': length,
  'padding-right': length,
  'padding-bottom': length,
  'padding-left': length,
  'text-align': /^(?:left|right|center|justify|start|end)$/i,
  'text-decoration-line': /^(?:none|underline|overline|line-through)(?:\s+(?:underline|overline|line-through))*$/i,
  'text-indent': length,
  'vertical-align': /^(?:baseline|sub|super|text-top|text-bottom|middle|top|bottom)$/i,
  'white-space': /^(?:normal|pre|nowrap|pre-wrap|pre-line|break-spaces)$/i,
  'word-spacing': length,
};

function copySafeStyle(from: CSSStyleDeclaration, to: HTMLElement) {
  for (const [property, pattern] of Object.entries(SAFE_STYLE_VALUES)) {
    const value = from.getPropertyValue(property).trim();
    if (value && value.length <= 200 && pattern.test(value) && CSS.supports(property, value)) {
      to.style.setProperty(property, value);
    }
  }
}

const identifier = /^-?[_a-zA-Z][_a-zA-Z0-9-]{0,63}$/;
const compoundSelector = /^(?:[a-zA-Z][a-zA-Z0-9-]*)?(?:[.#]-?[_a-zA-Z][_a-zA-Z0-9-]{0,63})*$/;

function safeSelector(selector: string): boolean {
  const tokens = selector.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/);
  return tokens.length > 0 && tokens.length <= 12 && tokens.every((token, index) =>
    token === '>' ? index > 0 && index < tokens.length - 1 && tokens[index - 1] !== '>' && tokens[index + 1] !== '>'
      : Boolean(token) && compoundSelector.test(token));
}

function previewStyles(input: HTMLTemplateElement): string {
  const result: string[] = [];
  let remaining = 256;
  for (const element of input.content.querySelectorAll('style')) {
    const source = element.textContent || '';
    if (!source || source.length > 64_000 || remaining <= 0) continue;
    try {
      // A constructed, unadopted sheet parses CSS without applying it or fetching @imports.
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(source);
      for (const rule of sheet.cssRules) {
        if (remaining-- <= 0) break;
        if (!(rule instanceof CSSStyleRule)) continue;
        const selectors = rule.selectorText.split(',').map(value => value.trim());
        if (!selectors.length || !selectors.every(safeSelector)) continue;
        const clean = document.createElement('span');
        copySafeStyle(rule.style, clean);
        const declarations = clean.getAttribute('style');
        if (declarations) result.push(`${selectors.join(', ')} { ${declarations} }`);
      }
    } catch {
      // Unsupported or malformed styles do not prevent the text from being previewed.
    }
  }
  return result.join('\n');
}

function copySafeAttributes(from: HTMLElement, to: HTMLElement, name: string, preserveSelectors: boolean) {
  if (preserveSelectors) {
    const id = from.getAttribute('id');
    if (id && identifier.test(id)) to.setAttribute('id', id);
    const classes = (from.getAttribute('class') || '').split(/\s+/).filter(value => identifier.test(value)).slice(0, 20);
    if (classes.length) to.setAttribute('class', classes.join(' '));
  }
  const title = from.getAttribute('title');
  if (title) to.setAttribute('title', title);
  const lang = from.getAttribute('lang');
  if (lang && /^[a-z0-9-]{1,35}$/i.test(lang)) to.setAttribute('lang', lang);
  const dir = from.getAttribute('dir')?.toLowerCase();
  if (dir && /^(?:ltr|rtl|auto)$/.test(dir)) to.setAttribute('dir', dir);

  const numeric = name === 'td' || name === 'th' ? ['colspan', 'rowspan']
    : name === 'col' || name === 'colgroup' ? ['span']
      : name === 'ol' ? ['start'] : name === 'li' ? ['value'] : [];
  for (const attribute of numeric) {
    const value = from.getAttribute(attribute);
    if (value && /^\d{1,4}$/.test(value)) to.setAttribute(attribute, value);
  }
  if (name === 'ol' && from.hasAttribute('reversed')) to.setAttribute('reversed', '');
  if (name === 'th') {
    const scope = from.getAttribute('scope')?.toLowerCase();
    if (scope && /^(?:row|col|rowgroup|colgroup)$/.test(scope)) to.setAttribute('scope', scope);
  }
  copySafeStyle(from.style, to);
}

type ImageResolver = (src: string) => Promise<string | null>;
type PendingImage = { placeholder: Node; src: string; element: HTMLElement };
type Sanitized = { output: HTMLTemplateElement; images: PendingImage[]; styles: string };

const rasterData = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/]+={0,2}$/i;
const MAX_IMAGE_DATA_LENGTH = Math.ceil(8 * 1024 * 1024 / 3) * 4 + 32;

function isRasterData(src: string): boolean {
  const comma = src.indexOf(',');
  const encodedLength = src.length - comma - 1;
  return comma >= 0 && encodedLength > 0 && encodedLength % 4 === 0
    && src.length <= MAX_IMAGE_DATA_LENGTH && rasterData.test(src);
}

function isRelativeImage(src: string): boolean {
  if (!src || src.length > 2048 || /[\\\\\u0000-\u001f\u007f?#]/.test(src) || src.startsWith('/')) return false;
  try {
    const segments = src.split('/').map(segment => decodeURIComponent(segment));
    if (segments.some(segment => !segment || segment === '..' || /[\\\\/:\u0000-\u001f\u007f]/.test(segment))) return false;
    return /\.(?:png|jpe?g|gif|webp|avif)$/i.test(segments[segments.length - 1]);
  } catch {
    return false;
  }
}

// The template's contents have no browsing context. Untrusted nodes are never mounted.
function sanitize(source: string, preserveSelectors: boolean, resolveImages: boolean): Sanitized {
  const input = document.createElement('template');
  input.innerHTML = source;
  const output = document.createElement('template');
  const images: PendingImage[] = [];
  const styles = preserveSelectors ? previewStyles(input) : '';
  const pending: { node: Node; parent: Node }[] = [];

  const enqueueChildren = (node: Node, parent: Node) => {
    for (let child = node.lastChild; child; child = child.previousSibling) pending.push({ node: child, parent });
  };
  enqueueChildren(input.content, output.content);
  while (pending.length) {
    const { node, parent } = pending.pop()!;
    if (node.nodeType === Node.TEXT_NODE) {
      parent.appendChild(document.createTextNode(node.nodeValue || ''));
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const element = node as HTMLElement;
    if (element.namespaceURI !== HTML_NAMESPACE) continue;
    const name = element.localName;
    if (DROP_CONTENT.has(name)) continue;
    if (!SAFE_ELEMENTS.has(name)) {
      enqueueChildren(element, parent);
      continue;
    }
    if (name === 'img') {
      const src = element.getAttribute('src') || '';
      const alt = element.getAttribute('alt') || '';
      if (isRasterData(src)) {
        const image = document.createElement('img');
        image.setAttribute('src', src);
        image.setAttribute('alt', alt);
        copySafeAttributes(element, image, name, preserveSelectors);
        parent.appendChild(image);
      } else {
        const placeholder = document.createTextNode(alt);
        parent.appendChild(placeholder);
        if (resolveImages && isRelativeImage(src)) images.push({ placeholder, src, element });
      }
      continue;
    }
    const clean = document.createElement(name);
    copySafeAttributes(element, clean, name, preserveSelectors);
    parent.appendChild(clean);
    enqueueChildren(element, clean);
  }
  return { output, images, styles };
}

/** Return a static HTML fragment suitable for preview and export without local image access. */
export function sanitizeHtmlBody(source: string): string {
  return sanitize(source, false, false).output.innerHTML;
}

async function renderSanitized(source: string, resolveImage: ImageResolver | undefined, preserveSelectors: boolean) {
  const result = sanitize(source, preserveSelectors, Boolean(resolveImage));
  if (resolveImage && result.images.length) {
    const paths = [...new Set(result.images.map(image => image.src))].slice(0, 128);
    const resolved = new Map<string, string>();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, paths.length) }, async () => {
      while (next < paths.length) {
        const src = paths[next++];
        try {
          const data = await resolveImage(src);
          if (typeof data === 'string' && isRasterData(data)) resolved.set(src, data);
        } catch {
          // Keep the image's alt text if the caller cannot resolve it.
        }
      }
    }));
    for (const { placeholder, src, element } of result.images) {
      const data = resolved.get(src);
      if (!data || !placeholder.parentNode) continue;
      const image = document.createElement('img');
      image.setAttribute('src', data);
      image.setAttribute('alt', element.getAttribute('alt') || '');
      copySafeAttributes(element, image, 'img', preserveSelectors);
      placeholder.parentNode.replaceChild(image, placeholder);
    }
  }
  return { body: result.output.innerHTML, styles: result.styles };
}

/** Resolve eligible relative images through the caller and return a safe static export fragment. */
export async function renderHtmlBody(source: string, resolveImage?: ImageResolver): Promise<string> {
  return (await renderSanitized(source, resolveImage, false)).body;
}

const languageTag = /^[a-z]{1,8}(?:-[a-z0-9]{1,8})*$/i;

export function htmlDocumentLanguage(source: string): string | undefined {
  const opening = /^\s*(?:(?:<!--[\s\S]*?-->|<!doctype\s[^>]*>)\s*)*<html\b((?:"[^"]*"|'[^']*'|[^'">])*)>/i.exec(source);
  if (!opening) return undefined;
  const template = document.createElement('template');
  template.innerHTML = `<div${opening[1]}></div>`;
  const lang = template.content.firstElementChild?.getAttribute('lang')?.trim();
  return lang && lang.length <= 35 && languageTag.test(lang) ? lang : undefined;
}

type Presentation = { lang: string; dark: boolean; text: string; canvas: string; border: string };

function readPresentation(container: HTMLElement): Presentation {
  const root = document.documentElement;
  const computed = getComputedStyle(container);
  const lang = /^[a-z0-9-]{1,35}$/i.test(root.lang) ? root.lang : 'zh-CN';
  const dark = root.dataset.theme === 'dark';
  const safeColor = (value: string, fallback: string) => color.test(value) ? value : fallback;
  return {
    lang,
    dark,
    text: safeColor(computed.color, dark ? '#e4e5dc' : '#292b2a'),
    canvas: safeColor(computed.backgroundColor, dark ? '#202422' : '#fdfcf9'),
    border: safeColor(computed.borderTopColor, dark ? '#363d37' : '#e4e2dc'),
  };
}

function previewDocument(body: string, styles: string, presentation: Presentation): string {
  const { lang, dark, text, canvas, border } = presentation;
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"><style>
    :root { color-scheme: ${dark ? 'dark' : 'light'}; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 20px 24px; background: ${canvas}; color: ${text}; font: 16px/1.7 'Segoe UI', 'Microsoft YaHei', sans-serif; overflow-wrap: anywhere; }
    h1, h2, h3, h4, h5, h6 { line-height: 1.35; }
    pre { max-width: 100%; overflow: auto; white-space: pre-wrap; }
    code, pre { font-family: 'Cascadia Code', Consolas, monospace; }
    blockquote { margin-inline: 0; padding-inline-start: 1em; border-inline-start: 3px solid ${border}; }
    table { border-collapse: collapse; max-width: 100%; }
    th, td { border: 1px solid ${border}; padding: 6px 10px; vertical-align: top; }
    img { max-width: 100%; height: auto; }
    hr { border: 0; border-top: 1px solid ${border}; }
    ${styles}
  </style></head><body>${body}</body></html>`;
}

/** Renders a local HTML document without granting it scripts, origin, or Tauri access. */
export function HtmlDocumentPreview({ source, resolveImage }: { source: string; resolveImage?: ImageResolver }) {
  const container = useRef<HTMLDivElement>(null);
  const [presentation, setPresentation] = useState<Presentation | null>(null);
  const [preview, setPreview] = useState<{ body: string; styles: string } | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const sourceLanguage = useMemo(() => htmlDocumentLanguage(source), [source]);
  const cachedResolver = useMemo(() => {
    if (!resolveImage) return undefined;
    const cache = new Map<string, { time: number; result: Promise<string | null> }>();
    return (src: string): Promise<string | null> => {
      const existing = cache.get(src);
      if (existing && Date.now() - existing.time < 30_000) return existing.result;
      cache.delete(src);
      if (cache.size >= 12) cache.delete(cache.keys().next().value!);
      const result = Promise.resolve().then(() => resolveImage(src)).catch(() => null);
      cache.set(src, { time: Date.now(), result });
      return result;
    };
  }, [resolveImage]);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      const resolver = cachedResolver ? (src: string) => active ? cachedResolver(src) : Promise.resolve(null) : undefined;
      void renderSanitized(source, resolver, true).then(result => { if (active) setPreview(result); });
    }, 160);
    return () => { active = false; window.clearTimeout(timer); };
  }, [source, cachedResolver]);

  useLayoutEffect(() => {
    const update = () => {
      if (!container.current) return;
      const next = readPresentation(container.current);
      setPresentation(previous => previous && Object.keys(next).every(key => previous[key as keyof Presentation] === next[key as keyof Presentation]) ? previous : next);
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-preset', 'lang', 'style', 'class'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!presentation || !preview) return;
    const documentPresentation = { ...presentation, lang: sourceLanguage || presentation.lang };
    const nextUrl = URL.createObjectURL(new Blob([previewDocument(preview.body, preview.styles, documentPresentation)], { type: 'text/html;charset=utf-8' }));
    setUrl(nextUrl);
    return () => URL.revokeObjectURL(nextUrl);
  }, [preview, presentation, sourceLanguage]);

  const title = presentation?.lang.toLowerCase().startsWith('zh') ? 'HTML 预览' : 'HTML preview';
  return <div className="html-document-preview" ref={container}>
    {url && <iframe title={title} src={url} sandbox="" referrerPolicy="no-referrer" />}
  </div>;
}
