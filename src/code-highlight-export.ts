import { DOMSerializer, type Schema } from '@tiptap/pm/model';
import { highlightCode, highlightLanguage, loadCodeLanguage } from './code-highlight';
import codeHighlightStylesheet from './code-highlight.css?raw';
export { codeHighlightStylesheet };

// DOMSerializer emits language classes but has no access to Decorations.
// inkstoneSourceBlock uses a separate pre even when its text contains a fence.
const selector = 'pre:not([data-inkstone-source]) > code[class^="language-"]';
const languagePrefix = 'language-';
const maxExportHTMLBytes = 40 * 1024 * 1024;
type Root = DocumentFragment | Element;
type HighlightOptions = { inlineColors?: boolean; maxHTMLBytes?: number };
const utf8 = new TextEncoder();
let clipboardColors: { selector: string; color: string }[] | undefined;

// Native rich clipboard sanitization retains span colors and removes style tags.
function inlineColorRules() {
  if (clipboardColors) return clipboardColors;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(codeHighlightStylesheet);
  const rules = Array.from(sheet.cssRules).filter(rule => rule instanceof CSSStyleRule);
  const palette = rules[0].style;
  clipboardColors = [];
  for (const { selectorText, style } of rules.reverse()) {
    const token = /^var\((--syntax-[a-z-]+)\)$/.exec(style.getPropertyValue('color'))?.[1];
    const color = token && palette.getPropertyValue(token).trim();
    if (color && /^#[a-f0-9]{6}$/i.test(color)) clipboardColors.push({ selector: selectorText, color });
  }
  return clipboardColors;
}

function codeBlocks(root: Root) {
  return Array.from(root.querySelectorAll<HTMLElement>(selector), code => {
    const text = code.textContent ?? '';
    const info = code.getAttribute('class')?.slice(languagePrefix.length);
    return { code, text, language: highlightLanguage(info, text.length) };
  });
}

function htmlBytes(root: Root) {
  const template = root.ownerDocument.createElement('template');
  let bytes = 0;
  for (const node of root.childNodes) {
    if (node.nodeType === 1) bytes += utf8.encode((node as Element).outerHTML).length;
    else {
      template.content.replaceChildren(node.cloneNode(true));
      bytes += utf8.encode(template.innerHTML).length;
    }
  }
  return bytes;
}

function applyHighlights(root: Root, blocks: ReturnType<typeof codeBlocks>, options?: HighlightOptions) {
  if (!blocks.some(({ language }) => language)) return 0;
  const colorRules = options?.inlineColors ? inlineColorRules() : [];
  const maxHTML = Math.min(options?.maxHTMLBytes ?? maxExportHTMLBytes, maxExportHTMLBytes);
  let remaining = maxHTML - htmlBytes(root);
  let count = 0;
  for (const { code, text, language } of blocks) {
    if (!language || remaining <= 0 || !root.contains(code) || code.textContent !== text) continue;
    const spans = highlightCode(language, text);
    if (!spans.length) continue;
    // Token class names are ASCII. Escaping source text costs the same before
    // and after wrapping, so only the added markup counts against this budget.
    const perSpanMarkup = colorRules.length ? 46 : 22;
    const overhead = spans.reduce((size, span) => size + span.className.length + perSpanMarkup, 32);
    if (overhead > remaining) continue;
    remaining -= overhead;
    const fragment = code.ownerDocument.createDocumentFragment();
    let offset = 0;
    for (const { from, to, className } of spans) {
      if (from > offset) fragment.append(text.slice(offset, from));
      const span = code.ownerDocument.createElement('span');
      span.className = className;
      span.textContent = text.slice(from, to);
      fragment.append(span);
      offset = to;
    }
    if (offset < text.length) fragment.append(text.slice(offset));
    code.replaceChildren(fragment);
    code.classList.add('inkstone-highlight');
    if (colorRules.length) {
      for (const span of code.children) {
        const rule = colorRules.find(({ selector }) => span.matches(selector));
        if (rule) span.setAttribute('style', `color:${rule.color}`);
      }
    }
    count++;
  }
  return count;
}

/** Highlight a detached DOMSerializer snapshot. Resolves after local grammar loads. */
export async function highlightCodeDOM(root: Root, options?: HighlightOptions) {
  const blocks = codeBlocks(root);
  const languages = new Set(blocks.flatMap(block => block.language ? [block.language] : []));
  await Promise.all(Array.from(languages, loadCodeLanguage));
  return applyHighlights(root, blocks, options);
}

/** Highlight already-loaded grammars while a DOM ClipboardEvent is still active. */
export function highlightReadyCodeDOM(root: Root, options?: HighlightOptions) {
  return applyHighlights(root, codeBlocks(root), options);
}

/** Use for ProseMirror's synchronous rich ClipboardEvent path. */
export function createCodeClipboardSerializer(schema: Schema) {
  const base = DOMSerializer.fromSchema(schema);
  const serializer = new DOMSerializer(base.nodes, base.marks);
  serializer.serializeFragment = (fragment, options, target) => {
    const dom = base.serializeFragment(fragment, options, target);
    highlightReadyCodeDOM(dom, { inlineColors: true });
    return dom;
  };
  return serializer;
}
