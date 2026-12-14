import { Extension, Node, type MarkdownToken, type MarkdownParseHelpers } from '@tiptap/core';

const labels: Record<string, string> = {
  frontmatter: 'YAML 元信息', footnote: '脚注定义', reference: '引用式链接定义', html: 'HTML 源码',
};

function rawBlock(kind: string, token: MarkdownToken, helpers: MarkdownParseHelpers) {
  const text = (token.raw || '').replace(/\n[^\S\n]*(?:\n[^\S\n]*)*$/, '');
  return helpers.createNode('inkstoneSourceBlock', { kind }, text ? [helpers.createTextNode(text)] : []);
}

const SourceBlock = Node.create({
  name: 'inkstoneSourceBlock',
  group: 'block', content: 'text*', marks: '', code: true, defining: true, isolating: true,
  addAttributes: () => ({ kind: { default: 'html', parseHTML: element => element.dataset.inkstoneSource, rendered: false } }),
  parseHTML: () => [{ tag: 'pre[data-inkstone-source]', preserveWhitespace: 'full' }],
  renderHTML: ({ node }) => ['pre', { 'data-inkstone-source': node.attrs.kind, 'aria-label': labels[node.attrs.kind] || 'Markdown 源码片段' }, ['code', 0]],
  parseMarkdown: (token, helpers) => rawBlock(String(token.kind), token, helpers),
  renderMarkdown: (node, helpers) => helpers.renderChildren(node.content || []),
  markdownTokenizer: {
    name: 'inkstoneSourceBlock', level: 'block',
    start: source => source.search(/(?:^|\n) {0,3}\[\^[^\]\n]+\]:/m),
    tokenize(source, tokens) {
      const metadata = !tokens.length ? /^---[ \t]*\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?=\n|$)/.exec(source) : null;
      if (metadata) return { type: 'inkstoneSourceBlock', kind: 'frontmatter', raw: metadata[0] };
      const note = /^ {0,3}\[\^[^\]\n]+\]:[^\n]*(?:\n(?:[ \t]*\n)*(?: {4}|\t)[^\n]*)*/.exec(source);
      return note ? { type: 'inkstoneSourceBlock', kind: 'footnote', raw: note[0] } : undefined;
    },
  },
});

const ReferenceDefinition = Extension.create({
  name: 'inkstoneReferenceDefinition',
  markdownTokenName: 'def',
  parseMarkdown: (token, helpers) => rawBlock('reference', token, helpers),
});

const RawHtmlBlock = Extension.create({
  name: 'inkstoneRawHtmlBlock',
  markdownTokenName: 'html',
  parseMarkdown: (token, helpers) => token.block ? rawBlock('html', token, helpers) : [],
});

const Footnote = Node.create({
  name: 'inkstoneFootnote',
  group: 'inline', inline: true, atom: true, selectable: true,
  addAttributes: () => ({ label: { default: '', parseHTML: element => element.dataset.inkstoneFootnote, rendered: false } }),
  parseHTML: () => [{ tag: 'span[data-inkstone-footnote]' }],
  renderHTML: ({ node }) => ['span', { 'data-inkstone-footnote': node.attrs.label }, `[^${node.attrs.label}]`],
  renderText: ({ node }) => `[^${node.attrs.label}]`,
  parseMarkdown: (token, helpers) => helpers.createNode('inkstoneFootnote', { label: token.label }),
  renderMarkdown: node => `[^${node.attrs?.label || ''}]`,
  markdownTokenizer: {
    name: 'inkstoneFootnote', level: 'inline', start: source => source.indexOf('[^'),
    tokenize(source) {
      const match = /^\[\^([^\]\n]+)\](?![\[(])/.exec(source);
      return match ? { type: 'inkstoneFootnote', raw: match[0], label: match[1] } : undefined;
    },
  },
});

export const sourceBlocks = [SourceBlock, ReferenceDefinition, RawHtmlBlock, Footnote];
