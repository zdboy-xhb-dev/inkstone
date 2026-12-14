import { Editor } from '@tiptap/core';
import { DOMSerializer, Fragment, Slice } from '@tiptap/pm/model';
import { undoDepth } from '@tiptap/pm/history';
import { codeGrammars } from '../src/code-grammars';
import { codeLanguageReady, highlightCode, highlightLanguage, loadCodeLanguage, MAX_HIGHLIGHT_LENGTH, resolveCodeLanguage } from '../src/code-highlight';
import { codeHighlightStylesheet, createCodeClipboardSerializer, highlightCodeDOM, highlightReadyCodeDOM } from '../src/code-highlight-export';
import { preserveCodeFence } from '../src/code-fence-spelling';
import { createExtensions, findMatches, setEditorSearch } from '../src/editor';
import { formatNodes } from '../src/editor-formats';
import { bufferedMarkdown, markdownBuffer, markdownProjection, putMarkdown } from '../src/markdown-buffer';
import { renderFormatPlaceholders } from '../src/formats';
import '../src/styles.css';
import '../src/preferences-effects.css';
import '../src/code-highlight.css';

const target = document.querySelector<HTMLElement>('#editor')!;
const errors: string[] = [];
const editor = new Editor({ element: target, extensions: [...createExtensions(), ...formatNodes(() => ({}), () => true), markdownBuffer(() => errors.push('buffer edit blocked'))] });
editor.view.setProps({ clipboardSerializer: createCodeClipboardSerializer(editor.schema) });
const transactions: { docChanged: boolean; history: unknown; trailing: unknown }[] = [];
editor.on('transaction', ({ transaction }) => transactions.push({ docChanged: transaction.docChanged, history: transaction.getMeta('addToHistory'), trailing: transaction.getMeta('skipTrailingNode') }));

function replace(find: string, text: string) {
  const match = findMatches(editor.state.doc, find)[0];
  editor.view.dispatch(editor.state.tr.insertText(text, match.from, match.to));
  return bufferedMarkdown(editor);
}

function rewriteFence(source: string, before: string, after: string) {
  const codec = editor.markdown!;
  const parse = (value: string) => editor.schema.nodeFromJSON(codec.parse(markdownProjection(value).text));
  const oldDoc = parse(source);
  const matches = findMatches(oldDoc, before).reverse();
  const newDoc = matches.reduce((doc, match) => doc.replace(match.from, match.to, new Slice(Fragment.from(editor.schema.text(after)), 0, 0)), oldDoc);
  const bom = source.startsWith('\ufeff') ? '\ufeff' : '';
  const candidate = preserveCodeFence(source.slice(bom.length), oldDoc.content.content, newDoc.content.content, value => parse(value).eq(newDoc));
  return candidate === undefined ? undefined : bom + candidate;
}

async function serialize(source?: string) {
  const template = document.createElement('template');
  const doc = source === undefined ? editor.state.doc : editor.schema.nodeFromJSON(editor.markdown!.parse(markdownProjection(source).text));
  template.content.append(DOMSerializer.fromSchema(editor.schema).serializeFragment(doc.content, { document: template.content.ownerDocument }));
  const before = Array.from(template.content.querySelectorAll('pre > code'), node => node.textContent);
  const highlighted = await highlightCodeDOM(template.content);
  const after = Array.from(template.content.querySelectorAll('pre > code'), node => node.textContent);
  const { css } = await renderFormatPlaceholders(template.content);
  return { before, after, highlighted, html: template.innerHTML, css: [highlighted ? codeHighlightStylesheet : '', css].join('\n') };
}

function copyFirstCodeBlock() {
  const slice = new Slice(Fragment.from(editor.state.doc.firstChild!), 0, 0);
  const { dom, text } = editor.view.serializeForClipboard(slice);
  return { html: dom.innerHTML, text };
}

Object.assign(window, {
  editor, errors, transactions, replace, rewriteFence, serialize, copyFirstCodeBlock, findMatches,
  search: (query: string) => setEditorSearch(editor, query, 0), putMarkdown: (text: string) => putMarkdown(editor, text, false),
  raw: () => bufferedMarkdown(editor), depth: () => undoDepth(editor.state),
  codeLanguageReady, highlightCode, highlightLanguage, loadCodeLanguage, MAX_HIGHLIGHT_LENGTH, resolveCodeLanguage,
  codeGrammars, codeHighlightStylesheet, highlightReadyCodeDOM,
});
