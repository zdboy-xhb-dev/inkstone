import { Extension, InputRule, Node, textblockTypeInputRule, type Editor, type MarkdownToken } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { cancelFormatPreview, diagramFromFence, mathAt, mountFormatPreview, scanMarkdownFormats, type FormatInput, type FormatRenderOptions } from './formats';

const formatNames = ['inkstoneInlineMath', 'inkstoneBlockMath', 'inkstoneDiagram'];
const isFormat = (node: PMNode | null) => node && formatNames.includes(node.type.name);
const formatOptionsKey = new PluginKey('inkstoneFormatOptions');

function inputFor(node: PMNode): FormatInput {
  return node.type.name === 'inkstoneDiagram'
    ? { kind: 'diagram', language: node.attrs.language, source: node.textContent }
    : { kind: 'math', displayMode: node.attrs.displayMode, source: node.textContent };
}

function formatView(editor: Editor, initial: PMNode, getPos: () => number | undefined, getOptions: () => FormatRenderOptions) {
  const owner = editor.view.dom.ownerDocument;
  const dom = owner.createElement(initial.isInline ? 'span' : 'div');
  const contentDOM = owner.createElement(initial.isInline ? 'span' : 'pre');
  const preview = owner.createElement('span');
  dom.className = `editable-format ${initial.isInline ? 'inline-format' : 'block-format'}`;
  if (initial.type.name === 'inkstoneDiagram') dom.classList.add('editable-diagram');
  contentDOM.className = 'editable-format-source';
  preview.className = 'editable-format-preview';
  preview.contentEditable = 'false';
  preview.hidden = true;
  preview.style.cssText = 'display:none;cursor:text;position:relative';
  if (!initial.isInline) {
    dom.style.cssText = 'margin:16px 0;max-width:100%;overflow-x:auto';
    contentDOM.style.margin = '0';
  } else {
    contentDOM.style.fontFamily = 'var(--mono,monospace)';
    contentDOM.style.whiteSpace = 'pre-wrap';
    contentDOM.style.display = 'inline-block';
  }
  dom.append(contentDOM, preview);
  let current = initial;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastKey = '';
  let lastTags: FormatRenderOptions['equationTags'];
  let destroyed = false;

  const sync = () => {
    if (destroyed || editor.isDestroyed) return;
    const position = getPos();
    if (position === undefined) return;
    const selection = editor.state.selection;
    const editing = editor.isEditable && editor.isFocused && selection.head > position && selection.head < position + current.nodeSize;
    if (editing && !contentDOM.hidden) return;
    contentDOM.hidden = !editing;
    if (current.isInline) contentDOM.style.display = editing ? 'inline-block' : 'none';
    preview.hidden = editing;
    preview.style.display = editing ? 'none' : current.isInline ? 'inline-block' : 'block';
    if (editing) { cancelFormatPreview(preview); clearTimeout(timer); lastKey = ''; return; }
    const input = inputFor(current);
    const options = getOptions();
    const key = JSON.stringify([input, options.theme, options.locale]);
    if (key === lastKey && options.equationTags === lastTags) return;
    lastKey = key;
    lastTags = options.equationTags;
    const english = options.locale === 'en';
    preview.textContent = current.textContent || (input.kind === 'math' ? (english ? 'Enter a formula' : '输入公式') : (english ? 'Enter a diagram' : '输入图表'));
    preview.title = input.kind === 'math' ? (english ? 'Click to edit LaTeX' : '点击编辑 LaTeX') : (english ? 'Click to edit the diagram source' : '点击编辑图表源码');
    clearTimeout(timer);
    cancelFormatPreview(preview);
    timer = setTimeout(() => { void mountFormatPreview(preview, input, options); }, 120);
  };

  preview.addEventListener('mousedown', event => {
    if (event.button !== 0 || !editor.isEditable || (event.target as Element).classList.contains('inkstone-diagram')) return;
    const position = getPos();
    if (position === undefined) return;
    event.preventDefault();
    contentDOM.hidden = false;
    if (current.isInline) contentDOM.style.display = 'inline-block';
    preview.hidden = true;
    preview.style.display = 'none';
    editor.view.focus();
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, position + 1)));
    sync();
  });
  const schedule = () => queueMicrotask(sync);
  editor.on('transaction', schedule);
  editor.on('focus', schedule);
  editor.on('blur', schedule);
  schedule();
  return {
    dom, contentDOM,
    update(node: PMNode) { if (node.type !== current.type) return false; current = node; schedule(); return true; },
    stopEvent(event: Event) { return preview.contains(event.target as globalThis.Node); },
    ignoreMutation(mutation: { target: globalThis.Node; type: string }) {
      return mutation.type !== 'selection' && (!contentDOM.contains(mutation.target) || mutation.target === contentDOM && mutation.type === 'attributes');
    },
    destroy() {
      destroyed = true;
      clearTimeout(timer);
      cancelFormatPreview(preview);
      editor.off('transaction', schedule);
      editor.off('focus', schedule);
      editor.off('blur', schedule);
    },
  };
}

function mathToken(text: string, at: number, type: string): MarkdownToken | undefined {
  const result = mathAt(text, at);
  if (!result || result.kind !== 'math') return undefined;
  return { type, raw: result.raw, text: result.source, displayMode: result.displayMode,
    open: text.slice(result.from, result.sourceFrom), close: text.slice(result.sourceTo, result.to) };
}

function mathNode(block: boolean, options: () => FormatRenderOptions, shortcuts: () => boolean) {
  const name = block ? 'inkstoneBlockMath' : 'inkstoneInlineMath';
  return Node.create({
    name, group: block ? 'block' : 'inline', inline: !block, content: 'text*', marks: '', code: true, isolating: true,
    addAttributes: () => ({
      open: { default: block ? '$$\n' : '$', parseHTML: element => element.getAttribute('data-open'), rendered: false },
      close: { default: block ? '\n$$' : '$', parseHTML: element => element.getAttribute('data-close'), rendered: false },
      displayMode: { default: block, parseHTML: element => element.dataset.display === 'block', rendered: false },
    }),
    parseHTML: () => [{ tag: `span[data-inkstone-format="math"][data-math-block="${block}"]`, preserveWhitespace: 'full' }],
    renderHTML: ({ node }) => ['span', { 'data-inkstone-format': 'math', 'data-math-block': String(block),
      'data-display': node.attrs.displayMode ? 'block' : 'inline', 'data-open': node.attrs.open, 'data-close': node.attrs.close }, 0],
    parseMarkdown(token, helpers) {
      return helpers.createNode(name, { open: token.open, close: token.close, displayMode: token.displayMode }, token.text ? [helpers.createTextNode(token.text)] : []);
    },
    renderMarkdown(node, helpers) { return `${node.attrs?.open || ''}${helpers.renderChildren(node.content || [])}${node.attrs?.close || ''}`; },
    markdownTokenizer: {
      name, level: block ? 'block' : 'inline',
      start(source) {
        return block ? source.search(/(?:^|\n) {0,3}(?:\$\$|\\\[)/) : source.search(/\$|\\(?:\(|\[|eqref\{|ref\{)/);
      },
      tokenize(source) {
        if (!block) return mathToken(source, 0, name);
        const indent = /^ {0,3}(?=\$\$|\\\[)/.exec(source)?.[0];
        if (indent === undefined) return undefined;
        const token = mathToken(source, indent.length, name);
        if (!token || !token.displayMode) return undefined;
        const trailing = /^[\t ]*(?=\n|$)/.exec(source.slice(indent.length + token.raw!.length));
        if (!trailing) return undefined;
        return { ...token, raw: indent + token.raw + trailing[0], open: indent + token.open, close: token.close + trailing[0] };
      },
    },
    addInputRules() {
      return [new InputRule({
        find(text) {
          if (!shortcuts() || !/[\$)\]}]$/.test(text)) return null;
          const match = scanMarkdownFormats(text).find(item => item.kind === 'math' && item.to === text.length);
          if (match?.kind !== 'math' || (match.displayMode && match.from === 0) !== block) return null;
          return { index: match.from, text: match.raw, data: mathToken(text, match.from, name) };
        },
        handler: ({ state, range, match }) => {
          const token = match.data;
          if (!token) return null;
          const tr = state.tr;
          const caret = tr.doc.resolve(range.from);
          if (block && (caret.parent.type.name !== 'paragraph' || range.from !== caret.start() || range.to !== caret.end())) return null;
          const formula = this.type.create({ open: token.open, close: token.close, displayMode: token.displayMode }, token.text ? state.schema.text(token.text) : null);
          if (block) {
            const start = caret.before();
            tr.replaceWith(start, caret.after(), formula);
            tr.setSelection(TextSelection.create(tr.doc, start + formula.nodeSize - 1));
          } else {
            tr.replaceWith(range.from, range.to, formula);
            tr.setSelection(TextSelection.create(tr.doc, range.from + formula.nodeSize));
          }
        },
      })];
    },
    addNodeView() { return ({ editor, node, getPos }) => formatView(editor, node, getPos, options); },
  });
}

function diagramNode(options: () => FormatRenderOptions, shortcuts: () => boolean) {
  return Node.create({
    name: 'inkstoneDiagram', priority: 101, group: 'block', content: 'text*', marks: '', code: true, defining: true, isolating: true,
    addAttributes: () => ({
      language: { default: 'mermaid', parseHTML: element => element.dataset.language, rendered: false },
      info: { default: 'mermaid', parseHTML: element => element.dataset.info, rendered: false },
    }),
    parseHTML: () => [{ tag: 'span[data-inkstone-format="diagram"]', preserveWhitespace: 'full' }],
    renderHTML: ({ node }) => ['span', { 'data-inkstone-format': 'diagram', 'data-language': node.attrs.language, 'data-info': node.attrs.info }, 0],
    markdownTokenName: 'code',
    parseMarkdown(token, helpers) {
      const diagram = diagramFromFence(token.lang || '', token.text || '');
      if (!diagram || token.codeBlockStyle === 'indented') return [];
      return helpers.createNode('inkstoneDiagram', { language: diagram.language, info: token.lang }, diagram.source ? [helpers.createTextNode(diagram.source)] : []);
    },
    renderMarkdown(node, helpers) {
      const source = helpers.renderChildren(node.content || []);
      let length = 3;
      for (const match of source.matchAll(/`{3,}/g)) length = Math.max(length, match[0].length + 1);
      const fence = '`'.repeat(length);
      return `${fence}${node.attrs?.info || 'mermaid'}\n${source}\n${fence}`;
    },
    addInputRules() {
      return [textblockTypeInputRule({
        find: text => {
          if (!shortcuts()) return null;
          const match = /^(?:`{3,}|~{3,})(mermaid|flow|sequence)[\t \n]$/i.exec(text);
          return match ? { text: match[0], index: 0, data: { language: match[1].toLowerCase(), info: match[1] } } : null;
        },
        type: this.type,
        getAttributes: match => match.data || {},
      })];
    },
    addNodeView() { return ({ editor, node, getPos }) => formatView(editor, node, getPos, options); },
  });
}

export function formatNodes(options: () => FormatRenderOptions, shortcuts: () => boolean) {
  return [mathNode(true, options, shortcuts), mathNode(false, options, shortcuts), diagramNode(options, shortcuts), Extension.create({
    name: 'inkstoneFormatNavigation',
    addProseMirrorPlugins() {
      return [new Plugin({ props: {
        handleDOMEvents: {
          beforeinput(view, event) {
            const input = event as InputEvent;
            const { $from, $to } = view.state.selection;
            if (view.composing || input.isComposing || input.inputType !== 'insertText' || !input.data ||
                !$from.sameParent($to) || !$from.parent.isInline || !isFormat($from.parent)) return false;
            // Blink can place text beside an inline node when its DOM caret is at
            // the node's first or last character. Use the actual model selection.
            event.preventDefault();
            view.dispatch(view.state.tr.insertText(input.data));
            return true;
          },
        },
        handleKeyDown(view, event) {
          if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
          const { selection, doc } = view.state;
          if (!selection.empty) return false;
          const { $head } = selection;
          const left = event.key === 'ArrowLeft', right = event.key === 'ArrowRight';
          if (left && isFormat($head.nodeBefore)) {
            view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, $head.pos - 1)));
            return true;
          }
          if (right && isFormat($head.nodeAfter)) {
            view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, $head.pos + 1)));
            return true;
          }
          if (event.key === 'Enter' && $head.parent.isInline && isFormat($head.parent)) {
            view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, $head.after())));
            return true;
          }
          if ((event.key === 'ArrowDown' || right) && isFormat($head.parent) && !$head.parent.isInline &&
              $head.parentOffset === $head.parent.content.size && $head.after() === doc.content.size) {
            const end = doc.content.size;
            const transaction = view.state.tr.insert(end, view.state.schema.nodes.paragraph.create());
            view.dispatch(transaction.setSelection(TextSelection.create(transaction.doc, end + 1)).scrollIntoView());
            return true;
          }
          return false;
        },
      } })];
    },
  })];
}

export function refreshFormatViews(editor: Editor) {
  editor.view.dispatch(editor.state.tr.setMeta(formatOptionsKey, true).setMeta('skipTrailingNode', true).setMeta('addToHistory', false));
}
