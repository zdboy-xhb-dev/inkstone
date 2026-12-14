import { escapeHtml } from './html';
import { diagramSource } from './legacy-diagrams';
import type { DiagramFormat, FormatRenderOptions } from './types';

const MAX_DIAGRAM_LENGTH = 50_000;
const FONT_FAMILY = '"Microsoft YaHei", "Segoe UI", sans-serif';
type DiagramLocale = 'zh-CN' | 'en';
type DiagramMessages = {
  tooLong: string;
  empty: string;
  offline: string;
  invalid: string;
  description: (type: string) => string;
};
const MESSAGES: Record<DiagramLocale, DiagramMessages> = {
  'zh-CN': {
    tooLong: '图表源码超过 50,000 字符。',
    empty: '请在此块输入 Mermaid 图表源码。',
    offline: '图表包含离线渲染不可用的图片或外部样式引用。',
    invalid: '无法生成图表的 SVG 预览。',
    description: (type: string) => `Mermaid 图表 (${type})`,
  },
  en: {
    tooLong: 'Diagram source exceeds 50,000 characters.',
    empty: 'Enter Mermaid diagram source in this block.',
    offline: 'The diagram contains image or external style references that cannot be rendered offline.',
    invalid: 'Could not generate the SVG diagram preview.',
    description: (type: string) => `Mermaid diagram (${type})`,
  },
} satisfies Record<DiagramLocale, DiagramMessages>;
let diagramId = 0;
let pending: Promise<unknown> = Promise.resolve();
let engine: Promise<typeof import('mermaid').default> | null = null;
const XML_ENTITIES = new Set(['amp', 'lt', 'gt', 'quot', 'apos']);
const decodedEntities = new Map<string, string>();

/** HTML labels from Mermaid may contain named entities and void tags that XML parsing rejects. */
function normalizeXmlMarkup(svg: string): string {
  const entities = svg.replace(/&([a-zA-Z][a-zA-Z0-9]+);/g, (entity, name: string) => {
    if (XML_ENTITIES.has(name)) return entity;
    let decoded = decodedEntities.get(name);
    if (decoded === undefined) {
      const decoder = document.createElement('textarea');
      decoder.innerHTML = entity;
      decoded = decoder.value === entity ? `&amp;${name};` : decoder.value;
      decodedEntities.set(name, decoded);
    }
    return decoded;
  });
  return entities.replace(
    /<(br|hr|img|input|meta|link|source|area|base|col|embed|track|wbr)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi,
    (match, tag: string, attributes: string) => attributes.trimEnd().endsWith('/') ? match : `<${tag}${attributes}/>`,
  );
}

function loadMermaid() {
  if (!engine) {
    engine = (async () => {
      const { default: mermaid } = await import('mermaid');
      const { default: elkLayouts } = await import('@mermaid-js/layout-elk');
      mermaid.registerLayoutLoaders(elkLayouts);
      return mermaid;
    })().catch(error => {
      engine = null;
      throw error;
    });
  }
  return engine;
}

/** Mermaid 11.17.2 的旧 state 渲染器缺少 db.getRootDoc；按上游建议改用等价的 stateDiagram-v2。 */
function modernStateSource(source: string): string {
  return source.replace(
    /^((?:(?:---\r?\n[\s\S]*?\r?\n---\r?\n)|(?:[ \t]*%[^\r\n]*\r?\n)|(?:[ \t]*\r?\n))*[ \t]*)stateDiagram(?!-v2)\b/,
    '$1stateDiagram-v2',
  );
}

export type DiagramImageData = { src: string; alt: string; description?: string; width?: number; height?: number };

function svgImage(svg: string, title: string, theme: FormatRenderOptions['theme'], message: DiagramMessages): DiagramImageData {
  const parsed = new DOMParser().parseFromString(normalizeXmlMarkup(svg), 'image/svg+xml');
  const element = parsed.documentElement;
  if (element.localName !== 'svg') throw new Error(message.invalid);
  const viewBox = element.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  const width = viewBox?.[2];
  const height = viewBox?.[3];
  const size = width && height && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? { width: Math.ceil(width), height: Math.ceil(height) }
    : {};
  const children = Array.from(element.children);
  const metadata = (name: string) => children.find(child => child.localName === name && child.namespaceURI === element.namespaceURI)?.textContent?.trim();
  const alt = metadata('title') || title;
  const description = metadata('desc') || undefined;
  if (theme === 'dark') (element as unknown as SVGSVGElement).style.backgroundColor = '#202328';
  // SVG loaded as an image has no script, navigation, or external resource access.
  const bytes = new TextEncoder().encode(new XMLSerializer().serializeToString(element));
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return { src: `data:image/svg+xml;base64,${btoa(binary)}`, alt, description, ...size };
}

async function render(input: DiagramFormat, theme: FormatRenderOptions['theme'], message: DiagramMessages): Promise<DiagramImageData> {
  if (input.source.length > MAX_DIAGRAM_LENGTH) throw new Error(message.tooLong);
  const source = modernStateSource(diagramSource(input));
  if (!source) throw new Error(message.empty);
  if (/<\s*(?:img|image|iframe|object|embed|video|audio|style|link)\b|!\[[^\]]*\]\s*\(|@\{[^{}]*\bimg\s*:|@import\b|\burl\s*\((?!\s*["']?#)/i.test(source)) {
    throw new Error(message.offline);
  }
  const mermaid = await loadMermaid();
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    htmlLabels: false,
    arrowMarkerAbsolute: false,
    theme: theme === 'dark' ? 'dark' : 'neutral',
    fontFamily: FONT_FAMILY,
    maxTextSize: MAX_DIAGRAM_LENGTH,
    secure: [
      'securityLevel', 'startOnLoad', 'suppressErrorRendering', 'htmlLabels', 'arrowMarkerAbsolute',
      'maxTextSize', 'maxEdges', 'themeCSS', 'fontFamily', 'altFontFamily', 'dompurifyConfig',
    ],
  });
  const sandbox = document.createElement('div');
  sandbox.style.cssText = 'position:absolute;left:-100000px;top:0;visibility:hidden;pointer-events:none;';
  sandbox.setAttribute('aria-hidden', 'true');
  document.body.append(sandbox);
  try {
    const { svg, diagramType } = await mermaid.render(`inkstone-diagram-${++diagramId}`, source, sandbox);
    return svgImage(svg, message.description(diagramType), theme, message);
  } finally {
    sandbox.remove();
  }
}

/** Mermaid stores configuration globally and its measurement DOM must be serialized. */
export function renderDiagramImage(input: DiagramFormat, theme: FormatRenderOptions['theme'], locale: DiagramLocale = 'zh-CN', isCurrent?: () => boolean) {
  const message = MESSAGES[locale] ?? MESSAGES['zh-CN'];
  const result = pending.then(() => isCurrent && !isCurrent() ? undefined : render(input, theme, message));
  pending = result.catch(() => {});
  return result;
}

export async function renderDiagram(input: DiagramFormat, theme: FormatRenderOptions['theme'], locale: DiagramLocale = 'zh-CN'): Promise<string> {
  const image = (await renderDiagramImage(input, theme, locale))!;
  const size = image.width && image.height ? ` width="${image.width}" height="${image.height}"` : '';
  const description = image.description ? ` aria-description="${escapeHtml(image.description)}"` : '';
  return `<span class="inkstone-diagram"><img src="${image.src}" alt="${escapeHtml(image.alt)}"${size}${description}></span>`;
}
