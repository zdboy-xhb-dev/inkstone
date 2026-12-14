import { Extension, Mark, markInputRule, markPasteRule, mergeAttributes, renderNestedMarkdownContent, textblockTypeInputRule, type Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Markdown } from '@tiptap/markdown';
import { Marked, type marked } from 'marked';
import { sourceBlocks } from './source-blocks';
import Image from '@tiptap/extension-image';
import { TableKit } from '@tiptap/extension-table';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import { ListItem } from '@tiptap/extension-list';
import Link from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import CodeBlock from '@tiptap/extension-code-block';
import { codeLanguageLabel } from './code-highlight';
import { codeHighlightPlugin } from './code-highlight-plugin';
import { codeFenceWidth, fenceOpenerInfo } from './code-fence-spelling';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { Fragment, Slice, type Node } from '@tiptap/pm/model';
import { DEFAULT_PREFERENCES, type Preferences } from './preferences';
import { normalizeLocale, translate } from './i18n-core';

export type Match = { from: number; to: number };
type SearchState = { query: string; active: number };
const searchKey = new PluginKey<SearchState>('inkstone-search');

export function findTextMatches(text: string, query: string, limit = Infinity): Match[] {
  if (!query) return [];
  // Unicode literal escapes avoid regex syntax and preserve original offsets even
  // when a character's lowercase form has a different UTF-16 length (e.g. İ).
  const pattern = Array.from(query, character => `\\u{${character.codePointAt(0)!.toString(16)}}`).join('');
  const matches: Match[] = [];
  for (const match of text.matchAll(new RegExp(pattern, 'giu'))) {
    matches.push({ from: match.index, to: match.index + match[0].length });
    if (matches.length >= limit) break;
  }
  return matches;
}

export function findMatches(doc: Node, query: string): Match[] {
  if (!query) return [];
  const matches: Match[] = [];
  doc.descendants((block, position) => {
    if (!block.isTextblock) return;
    let text = '';
    const positions: number[] = [];
    block.descendants((node, offset) => {
      if (node.isText) {
        for (let i = 0; i < (node.text?.length ?? 0); i++) positions.push(position + 1 + offset + i);
        text += node.text;
      } else if (node.isLeaf) {
        text += '\uFFFC';
        positions.push(position + 1 + offset);
      }
    });
    for (const match of findTextMatches(text, query)) matches.push({ from: positions[match.from], to: positions[match.to - 1] + 1 });
    return false;
  });
  return matches;
}

const SearchHighlight = Extension.create({
  name: 'inkstoneSearch',
  addProseMirrorPlugins() {
    return [new Plugin<SearchState>({
      key: searchKey,
      state: {
        init: () => ({ query: '', active: 0 }),
        apply: (transaction, previous) => transaction.getMeta(searchKey) ?? previous,
      },
      props: {
        decorations(state) {
          const search = searchKey.getState(state);
          if (!search?.query) return DecorationSet.empty;
          return DecorationSet.create(state.doc, findMatches(state.doc, search.query).map((match, index) =>
            Decoration.inline(match.from, match.to, { class: index === search.active ? 'search-match search-current' : 'search-match' })));
        },
      },
    })];
  },
});

export function setEditorSearch(editor: Editor, query: string, active: number) {
  editor.view.dispatch(editor.state.tr.setMeta(searchKey, { query, active }).setMeta('skipTrailingNode', true).setMeta('addToHistory', false));
}

type PreferenceReader = () => Preferences;

function delimiterMark(name: 'highlight' | 'superscript' | 'subscript', tag: string, delimiter: string, enabled: (preferences: Preferences) => boolean, getPreferences: PreferenceReader) {
  const escaped = delimiter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const character = delimiter[0].replace(/[\\\]\-^]/g, '\\$&');
  const inner = `([^${character}\\r\\n]+?)`;
  const tokenPattern = new RegExp(`^${escaped}(?!${escaped})${inner}${escaped}(?!${escaped})`);
  const inputPattern = new RegExp(`(?:^|\\s)(${escaped}${inner}${escaped})$`);
  const pastePattern = new RegExp(`(?:^|\\s)(${escaped}${inner}${escaped})`, 'g');
  return Mark.create({
    name,
    excludes: name === 'superscript' ? 'superscript subscript' : name === 'subscript' ? 'subscript superscript' : 'highlight',
    parseHTML: () => [{ tag }],
    renderHTML: ({ HTMLAttributes }) => [tag, mergeAttributes(HTMLAttributes), 0],
    parseMarkdown(token, helpers) { return helpers.applyMark(name, helpers.parseInline(token.tokens || [])); },
    renderMarkdown(node, helpers) { return `${delimiter}${helpers.renderChildren(node)}${delimiter}`; },
    markdownTokenizer: {
      name, level: 'inline',
      start: source => enabled(getPreferences()) ? source.indexOf(delimiter) : -1,
      tokenize(source, _tokens, lexer) {
        if (!enabled(getPreferences())) return undefined;
        const match = tokenPattern.exec(source);
        if (!match || !match[1].trim()) return undefined;
        return { type: name, raw: match[0], text: match[1], tokens: lexer.inlineTokens(match[1]) };
      },
    },
    addInputRules() {
      return [markInputRule({ find: inputPattern, type: this.type, getAttributes: () => enabled(getPreferences()) && getPreferences().markdownShortcuts ? {} : false })];
    },
    addPasteRules() {
      return [markPasteRule({ find: pastePattern, type: this.type, getAttributes: () => enabled(getPreferences()) && getPreferences().pasteMarkdown ? {} : false })];
    },
  });
}

const PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '（': '）', '【': '】', '「': '」', '“': '”', '‘': '’', '"': '"', "'": "'" };

function preferenceEditing(getPreferences: PreferenceReader) {
  return Extension.create({
    name: 'preferenceEditing', priority: 1100,
    addProseMirrorPlugins() {
      const editor = this.editor;
      return [new Plugin({ props: {
        handleTextInput(view, from, to, text) {
          if (view.composing) return false;
          const preferences = getPreferences();
          const selection = view.state.selection;
          const code = selection.$from.parent.type.spec.code || (view.state.storedMarks || selection.$from.marks()).some(mark => mark.type.spec.code);
          if (!code && text.length === 1 && selection.$from.sameParent(selection.$to)) {
            const before = view.state.doc.textBetween(Math.max(0, from - 1), from);
            const next = view.state.doc.textBetween(to, Math.min(view.state.doc.content.size, to + 1));
            const quote = text === '"' || text === "'";
            const pairing = quote ? preferences.autoPairQuotes : preferences.autoPairBrackets;
            if (pairing && from === to && (Object.values(PAIRS).includes(text) || quote) && next === text) {
              view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, to + 1)));
              return true;
            }
            let opening = text;
            let closing = PAIRS[text];
            if (preferences.smartPunctuation && quote) {
              const starts = !before || /[\s([{（【「“‘]/.test(before);
              if (!starts) {
                const smartClose = text === '"' ? '”' : '’';
                if (from === to && next === smartClose) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, to + 1)));
                else view.dispatch(view.state.tr.insertText(smartClose, from, to));
                return true;
              }
              opening = text === '"' ? '“' : '‘';
              closing = PAIRS[opening];
            }
            if (pairing && closing && (!quote || !/[\p{L}\p{N}]/u.test(before))) {
              const selected = view.state.doc.textBetween(from, to);
              const transaction = view.state.tr.insertText(opening + selected + closing, from, to);
              transaction.setSelection(TextSelection.create(transaction.doc, from + opening.length, from + opening.length + selected.length));
              view.dispatch(transaction);
              return true;
            }
            if (opening !== text) { view.dispatch(view.state.tr.insertText(opening, from, to)); return true; }
          }
          // Rule registration happens when the editor is created. Intercepting here
          // lets the preference disable those rules immediately without losing history.
          if (!preferences.markdownShortcuts) { view.dispatch(view.state.tr.insertText(text, from, to)); return true; }
          return false;
        },
        handleKeyDown(view, event) {
          if (event.key !== 'Backspace' || event.isComposing || !view.state.selection.empty) return false;
          const { $from } = view.state.selection;
          if ($from.parent.type.spec.code) return false;
          const from = $from.pos;
          const before = view.state.doc.textBetween(Math.max(0, from - 1), from);
          const after = view.state.doc.textBetween(from, Math.min(view.state.doc.content.size, from + 1));
          const preferences = getPreferences();
          const quote = ['"', "'", '“', '‘'].includes(before);
          if (PAIRS[before] === after && (quote ? preferences.autoPairQuotes : preferences.autoPairBrackets)) {
            view.dispatch(view.state.tr.delete(from - 1, from + 1)); return true;
          }
          return false;
        },
        handlePaste(view, event) {
          const clipboard = event.clipboardData;
          const text = clipboard?.getData('text/plain');
          if (!text || view.state.selection.$from.parent.type.spec.code) return false;
          if (!getPreferences().pasteMarkdown) {
            const paragraphs = text.replace(/\r\n/g, '\n').split('\n').map(line => view.state.schema.nodes.paragraph.create(null, line ? view.state.schema.text(line) : null));
            view.dispatch(view.state.tr.replaceSelection(new Slice(Fragment.fromArray(paragraphs), 1, 1)).scrollIntoView());
            return true;
          }
          if (!clipboard?.getData('text/html') && /(^ {0,3}(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>|`{3}|~{3})|\*\*.+?\*\*|==.+?==|\[[^\]]+\]\([^\s]+\))/m.test(text)) {
            return editor.commands.insertContent(text, { contentType: 'markdown' });
          }
          return false;
        },
      } })];
    },
  });
}

export function markdownDestination(value: string) {
  return /[\s()<>]/.test(value) ? `<${value.replace(/[\\<>]/g, '\\$&')}>` : value;
}

function resolvedImage(resolveImage?: (src: string) => Promise<string | null>) {
  return Image.extend({
    renderMarkdown(node) {
      const source = markdownDestination(String(node.attrs?.src || ''));
      const alt = String(node.attrs?.alt || '').replace(/[\\\[\]]/g, '\\$&');
      const title = String(node.attrs?.title || '').replace(/[\\"]/g, '\\$&');
      return `![${alt}](${source}${title ? ` "${title}"` : ''})`;
    },
    addNodeView() {
      return ({ node, editor }) => {
        const container = document.createElement('figure');
        container.className = 'inkstone-image';
        container.style.margin = '20px 0';
        const image = document.createElement('img');
        const notice = document.createElement('figcaption');
        notice.style.cssText = 'font:12px/1.6 var(--mono);color:var(--muted);padding:10px 0;';
        container.append(image, notice);
        let alive = true;
        let serial = 0;
        let previousSource: string | null = null;
        let current = node;
        let status: 'decoding' | 'remote' | 'loading' | 'missing' | 'unreadable' = 'loading';
        const updateLabels = () => {
          const locale = normalizeLocale(document.documentElement.lang) ?? 'zh-CN';
          image.alt = String(current.attrs.alt || translate(locale, 'editor.imagePreview.alt'));
          notice.textContent = translate(locale, `editor.imagePreview.${status}`, { name: String(current.attrs.alt || previousSource || '') });
        };
        image.onerror = () => {
          if (!alive) return;
          image.hidden = true;
          notice.hidden = false;
          status = 'decoding';
          updateLabels();
        };
        const paint = (next: Node) => {
          current = next;
          image.title = String(current.attrs.title || '');
          const raw = String(current.attrs.src || '');
          if (raw === previousSource) { updateLabels(); return; }
          previousSource = raw;
          const request = ++serial;
          image.removeAttribute('src');
          image.hidden = true;
          notice.hidden = false;
          status = /^https?:/i.test(raw) ? 'remote' : 'loading';
          updateLabels();
          const resolved = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,/i.test(raw) ? Promise.resolve(raw) : /^https?:\/\//i.test(raw) ? Promise.resolve(null) : resolveImage?.(raw) || Promise.resolve(null);
          void resolved.then(src => {
            if (!alive || serial !== request) return;
            if (src && /^data:image\/(?:png|jpeg|gif|webp|avif);base64,/i.test(src)) { image.src = src; image.hidden = false; notice.hidden = true; }
            else {
              status = /^https?:/i.test(raw) ? 'remote' : 'missing';
              updateLabels();
            }
          }).catch(() => {
            if (!alive || serial !== request) return;
            status = 'unreadable';
            updateLabels();
          });
        };
        paint(node);
        let documentLocale = document.documentElement.lang;
        const refreshLanguage = () => {
          if (documentLocale === document.documentElement.lang) return;
          documentLocale = document.documentElement.lang;
          updateLabels();
        };
        editor.on('transaction', refreshLanguage);
        return {
          dom: container,
          update(next) { if (next.type.name !== 'image') return false; paint(next); return true; },
          ignoreMutation: () => true,
          destroy() { alive = false; serial++; image.onerror = null; editor.off('transaction', refreshLanguage); },
        };
      };
    },
  }).configure({ allowBase64: true });
}

// The native clipboard sanitizer retains classes on code elements. Encode the
// full info in a separate class so it survives HTML copy without adding styles.
const codeInfoClass = 'inkstone-code-info-';

function pastedCodeInfo(element: HTMLElement) {
  for (const name of element.firstElementChild?.classList ?? []) {
    if (!name.startsWith(codeInfoClass)) continue;
    try {
      const info: unknown = JSON.parse(decodeURIComponent(name.slice(codeInfoClass.length)));
      if (typeof info === 'string' && !/[\r\n\u0000]/.test(info)) return info;
    } catch { /* Foreign HTML can carry unrelated or malformed classes. */ }
  }
}

export function createExtensions(getPreferences: PreferenceReader = () => DEFAULT_PREFERENCES, resolveImage?: (src: string) => Promise<string | null>, placeholder = () => '从一个想法开始，或输入 # 写下标题…') {
  const configuredItem = ListItem.extend({
    renderMarkdown(node, helpers, context) {
      return renderNestedMarkdownContent(node, helpers, current => current?.parentType === 'orderedList' ? `${Number(current.meta?.parentAttrs?.start || 1) + Number(current.index || 0)}. ` : `${getPreferences().markdownBullet} `, context, { alignNestedToPrefix: context?.parentType === 'orderedList' });
    },
  });
  const configuredTaskItem = TaskItem.extend({
    renderMarkdown(node, helpers, context) { return renderNestedMarkdownContent(node, helpers, `${getPreferences().markdownBullet} [${node.attrs?.checked ? 'x' : ' '}] `, context); },
  }).configure({ nested: true });
  const codeBlock = CodeBlock.extend({
    addProseMirrorPlugins() { return [...(this.parent?.() ?? []), codeHighlightPlugin()]; },
    addAttributes() {
      const parent = this.parent?.();
      const language = parent && 'language' in parent ? parent.language : undefined;
      return { language: { ...language, parseHTML: element => pastedCodeInfo(element) ?? language?.parseHTML?.(element) ?? null } };
    },
    addInputRules() {
      return [textblockTypeInputRule({
        type: this.type,
        find: text => {
          const shortFence = /^(`{3,}|~{3,})[ \t]$/;
          if (!text.endsWith('\n') && !shortFence.test(text)) return null;
          const info = fenceOpenerInfo(text.slice(0, -1));
          return info === undefined ? null : { index: 0, text, data: { language: info || null } };
        },
        getAttributes: match => ({ language: match.data?.language ?? null }),
      })];
    },
    parseMarkdown(token, helpers) {
      return helpers.createNode('codeBlock', { language: token.lang || null }, token.text ? [helpers.createTextNode(token.text)] : []);
    },
    renderHTML({ node, HTMLAttributes }) {
      const info = node.attrs.language;
      const label = codeLanguageLabel(info);
      const classes = [];
      if (label) classes.push(this.options.languageClassPrefix + label);
      if (typeof info === 'string' && info && info !== label) classes.push(codeInfoClass + encodeURIComponent(JSON.stringify(info)));
      return ['pre', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), ['code', { class: classes.join(' ') || null }, 0]];
    },
    renderMarkdown(node, helpers) {
      const body = helpers.renderChildren(node.content || []);
      const info = String(node.attrs?.language || '');
      const marker = info.includes('`') ? '~' : '`';
      const fence = marker.repeat(codeFenceWidth(body, marker));
      const spacing = info.startsWith(marker) ? ' ' : '';
      return `${fence}${spacing}${info.replace(/\\/g, '\\\\')}\n${body}\n${fence}`;
    },
  });
  return [
    StarterKit.configure({ codeBlock: false, listItem: false, link: false }),
    Link.extend({
      renderMarkdown(node, helpers) {
        const href = String(node.attrs?.href || '');
        const title = String(node.attrs?.title || '').replace(/[\\"]/g, '\\$&');
        const destination = markdownDestination(href);
        return `[${helpers.renderChildren(node)}](${destination}${title ? ` "${title}"` : ''})`;
      },
    }).configure({ openOnClick: false, HTMLAttributes: { rel: 'noopener noreferrer' } }),
    configuredItem,
    Markdown.configure({ indentation: { style: 'space', size: 2 }, marked: new Marked() as unknown as typeof marked }),
    resolvedImage(resolveImage),
    TableKit.configure({ table: { resizable: true } }),
    TaskList,
    configuredTaskItem,
    codeBlock,
    ...sourceBlocks,
    Placeholder.configure({ placeholder }),
    SearchHighlight,
    delimiterMark('highlight', 'mark', '==', preferences => preferences.highlightEnabled, getPreferences),
    delimiterMark('superscript', 'sup', '^', preferences => preferences.superscriptEnabled, getPreferences),
    delimiterMark('subscript', 'sub', '~', preferences => preferences.subscriptEnabled, getPreferences),
    preferenceEditing(getPreferences),
  ];
}

export function unsupportedSyntax(markdown: string, preferences: Preferences = DEFAULT_PREFERENCES): string[] {
  const results: string[] = [];
  if (/^\uFEFF?---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/.test(markdown)) results.push('Frontmatter');
  if (/^\s*```\s*mermaid\b/im.test(markdown)) results.push('Mermaid');
  if (/\$\$[\s\S]*?\$\$|(?<![\\\w])\$[^$\r\n]+\$|\\\[[\s\S]*?\\\]|\\\([^\r\n]*?\\\)/.test(markdown)) results.push('数学公式');
  if (/\[\^[^\]]+\]/.test(markdown)) results.push('脚注');
  if (/<\/?[a-zA-Z][^>]*>|<!--[\s\S]*?-->/.test(markdown)) results.push('原始 HTML');
  const prose = markdown.replace(/(^|\n) {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n {0,3}\2[^\n]*(?=\n|$)/g, '').replace(/`+[^`\n]*`+/g, '');
  if (!preferences.highlightEnabled && /==[^=\r\n]+==/.test(prose)) results.push('已关闭的高亮语法');
  if (!preferences.superscriptEnabled && /\^[^^\r\n]+\^/.test(prose)) results.push('已关闭的上标语法');
  if (!preferences.subscriptEnabled && /(?<!~)~(?!~)[^~\r\n]+~(?!~)/.test(prose)) results.push('已关闭的下标语法');
  return results;
}

export type Heading = { level: number; text: string; offset: number };
export function getHeadings(markdown: string): Heading[] {
  const result: Heading[] = [];
  let offset = 0;
  let fence = '';
  let previous: { text: string; offset: number } | null = null;
  const metadata = /^(?:\uFEFF)?---[\t ]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[\t ]*(?=\r?\n|$)/.exec(markdown)?.[0].length || 0;
  for (const line of markdown.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (offset < metadata) {
      previous = null;
    } else if (marker && (!fence || marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2])) {
      fence = fence ? '' : marker[1];
      previous = null;
    } else if (!fence) {
      const match = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      const setext = line.match(/^ {0,3}(={2,}|-{2,})\s*$/);
      if (match) { result.push({ level: match[1].length, text: match[2].replace(/[*_`]/g, ''), offset }); previous = null; }
      else if (setext && previous) { result.push({ level: setext[1][0] === '=' ? 1 : 2, text: previous.text.replace(/[*_`]/g, ''), offset: previous.offset }); previous = null; }
      else previous = line.trim() && !/^\s*(?:>|[-+*]\s|\d+[.)]\s|\|)/.test(line) ? { text: line.trim(), offset } : null;
    }
    offset += line.length + 1;
  }
  return result;
}

export function escapeHTML(text: string) {
  return text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}
