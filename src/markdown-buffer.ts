import { preserveCodeFence } from './code-fence-spelling';
import { Extension, type Editor, type JSONContent } from '@tiptap/core';
import { extractAbsorbedBlankLines, type MarkdownManager } from '@tiptap/markdown';
import type { Node } from '@tiptap/pm/model';
import { closeHistory, isHistoryTransaction, undoDepth } from '@tiptap/pm/history';
import { EditorState, Plugin, PluginKey, Selection } from '@tiptap/pm/state';
import diff from 'fast-diff';

// The disk bridge normally supplies LF text and separate BOM metadata. Keeping this
// projection reversible also lets the editor use a buffer containing literal EOLs.
export function lineEndingProjection(source: string, omitBOM = false) {
  const start = omitBOM && source.startsWith('\uFEFF') ? 1 : 0;
  const breaks: number[] = [];
  let shrink = 0;
  const text = source.slice(start).replace(/\r\n?/g, (ending, offset: number) => {
    if (ending.length === 2) { breaks.push(offset - shrink); shrink++; }
    return '\n';
  });
  const upperBound = (length: number, test: (index: number) => boolean) => {
    let low = 0;
    while (low < length) {
      const middle = (low + length) >>> 1;
      if (test(middle)) low = middle + 1;
      else length = middle;
    }
    return low;
  };
  return {
    text,
    toRaw: (offset: number) => start + offset + upperBound(breaks.length, index => breaks[index] < offset),
    toText: (offset: number) => Math.max(0, offset - start - upperBound(breaks.length, index => start + breaks[index] + index < offset)),
  };
}

export const markdownProjection = (source: string) => lineEndingProjection(source, true);

export function applyTextareaEdit(source: string, edited: string) {
  if (!source.includes('\r')) return edited;
  const { text, toRaw } = lineEndingProjection(source);
  let offset = 0;
  const ending = source.match(/\r\n|\r|\n/)![0];
  return diff(text, edited).map(([kind, chunk]) => {
    if (kind === diff.INSERT) return chunk.replace(/\n/g, ending);
    const start = offset;
    offset += chunk.length;
    return kind === diff.EQUAL ? source.slice(toRaw(start), toRaw(offset)) : '';
  }).join('');
}

type SourceRange = { from: number; to: number; nodes: readonly Node[] };
type Snapshot = { doc: Node; source: string; ranges: SourceRange[] };
type BufferState = { current: Snapshot; undo: Snapshot[]; redo: Snapshot[] };
type Edit = { from: number; to: number; value: string; nodes: readonly Node[] };
type PreparedRange = { from: number; to: number; count: number };
export type PreparedMarkdown = { doc: JSONContent; ranges: PreparedRange[] };
const sourceKey = new PluginKey<BufferState | null>('inkstoneMarkdownBuffer');
const emptyParagraph = (node: Node) => node.type.name === 'paragraph' && node.content.size === 0;
const tail = /\n[^\S\n]*(?:\n[^\S\n]*)*$/;

function sourceRanges(source: string, nodes: readonly Node[], codec: MarkdownManager): SourceRange[] | null {
  const projected = markdownProjection(source);
  const tokens = extractAbsorbedBlankLines(codec.instance.lexer(projected.text));
  const ranges: SourceRange[] = [];
  let offset = 0;
  let child = 0;
  const record = (from: number, to: number, count = 1) => {
    ranges.push({ from: projected.toRaw(from), to: projected.toRaw(to), nodes: nodes.slice(child, child + count) });
    child += count;
  };
  for (const [index, token] of tokens.entries()) {
    const raw = token.raw || '';
    if (!projected.text.startsWith(raw, offset)) return null;
    if (token.type === 'space') {
      const implicit = Array.from(raw.matchAll(/\n\n/g));
      if (index > 0 && index + 1 < tokens.length) implicit.shift();
      for (const gap of implicit) {
        if (!nodes[child] || !emptyParagraph(nodes[child])) break;
        const point = offset + gap.index + 1;
        record(point, point);
      }
    } else {
      const count = token.type === 'list' ? codec.parse(raw).content?.length || 1 : 1;
      if (child + count > nodes.length) return null;
      const end = offset + raw.length - (raw.match(tail)?.[0].length || 0);
      record(offset, end, count);
    }
    offset += raw.length;
  }
  if (offset !== projected.text.length) return null;
  while (child < nodes.length && emptyParagraph(nodes[child])) record(offset, offset);
  return child === nodes.length ? ranges : null;
}

function children(doc: Node): Node[] {
  const nodes: Node[] = [];
  doc.forEach(node => nodes.push(node));
  return nodes;
}

function snapshot(doc: Node, source: string, codec: MarkdownManager): Snapshot {
  const nodes = children(doc);
  const ranges = sourceRanges(source, nodes, codec) ?? [];
  return { doc, source, ranges };
}

function render(nodes: readonly Node[], codec: MarkdownManager) {
  return codec.serialize({ type: 'doc', content: nodes.map(node => node.toJSON()) });
}

// Rebase the serializer's edit onto the same block in the original spelling.
// Diff boundaries can be ambiguous at a closing marker or a raw-only space.
// The local Markdown parse below decides which spelling still denotes the edit.
function rebase(raw: string, before: string, after: string, insertOnLeft: boolean): string | null {
  const projected = lineEndingProjection(raw);
  const mapping = diff(before, projected.text);
  const ending = raw.match(/\r\n|\r|\n/)?.[0] || '\n';
  const position = (target: number, left: boolean) => {
    let canonical = 0;
    let source = 0;
    for (const [operation, value] of mapping) {
      if (operation === diff.INSERT) {
        if (left && canonical === target) return source;
        source += value.length;
      } else {
        if (canonical + value.length > target || left && canonical + value.length === target) {
          return source + (operation === diff.EQUAL ? target - canonical : 0);
        }
        canonical += value.length;
        if (operation === diff.EQUAL) source += value.length;
      }
    }
    return source;
  };
  const changes = diff(before, after);
  let cursor = 0;
  let copied = 0;
  const parts: string[] = [];
  for (let index = 0; index < changes.length;) {
    const [operation, value] = changes[index];
    if (operation === diff.EQUAL) { cursor += value.length; index++; continue; }
    const start = cursor;
    let insertion = '';
    while (index < changes.length && changes[index][0] !== diff.EQUAL) {
      const [operation, value] = changes[index++];
      if (operation === diff.DELETE) cursor += value.length;
      else insertion += value;
    }
    const from = projected.toRaw(position(start, cursor === start && insertOnLeft));
    const to = cursor === start ? from : projected.toRaw(position(cursor, true));
    if (from < copied || to < from) return null;
    parts.push(raw.slice(copied, from), insertion.replace(/\n/g, ending));
    copied = to;
  }
  return parts.join('') + raw.slice(copied);
}

function sameMarkdown(candidate: string, expected: string, definitions: string, codec: MarkdownManager) {
  if (candidate === expected) return true;
  const normalized = markdownProjection(candidate).text;
  return codec.serialize(codec.parse(normalized + definitions)) === codec.serialize(codec.parse(expected + definitions));
}

function editSpelling(raw: string, oldNodes: readonly Node[], newNodes: readonly Node[], definitions: string, codec: MarkdownManager) {
  if (!newNodes.length) return '';
  const before = render(oldNodes, codec);
  const canonical = render(newNodes, codec);
  if (raw && before !== canonical) {
    const fence = preserveCodeFence(raw, oldNodes, newNodes, (candidate, expected) =>
      sameMarkdown(candidate, expected === newNodes ? canonical : render(expected, codec), definitions, codec));
    if (fence !== undefined) return fence;
  }
  if (!raw || before === raw) return canonical;
  if (before === canonical) return raw;
  for (const side of [true, false]) {
    const candidate = rebase(raw, before, canonical, side);
    // Native files carry LF here; avoid placing a new LF inside a literal CRLF.
    if (candidate !== null && sameMarkdown(candidate, canonical, definitions, codec)) return candidate;
  }
  return canonical;
}

function applyLocal(snapshot: Snapshot, next: Node, codec: MarkdownManager): Snapshot | null {
  if (snapshot.doc.eq(next)) return { ...snapshot, doc: next };
  if (!snapshot.ranges.length) return null;
  const { source, ranges } = snapshot;
  const updated = children(next);
  const definitions = ranges.filter(range => range.nodes[0].attrs.kind === 'reference')
    .map(range => '\n\n' + markdownProjection(source.slice(range.from, range.to)).text).join('');
  const positions = new Map<Node, number>();
  updated.forEach((node, index) => positions.set(node, positions.has(node) ? -1 : index));
  const output: (Edit | SourceRange)[] = [];
  let previous: SourceRange | undefined;
  let previousIndex = 0;
  let nextIndex = 0;
  const line = source.match(/\r\n|\n|\r/)?.[0] || '\n';
  const separator = line + line;

  function replace(until: number, index: number, following?: SourceRange) {
    const removed = ranges.slice(previousIndex, until);
    const nodes = updated.slice(nextIndex, index);
    if (!removed.length && !nodes.length) return;
    const from = removed[0]?.from ?? previous?.to ?? following?.from ?? source.length;
    const to = removed.at(-1)?.to ?? from;
    const oldNodes = removed.flatMap(range => range.nodes);
    const raw = source.slice(from, to);
    let value = editSpelling(raw, oldNodes, nodes, definitions, codec);
    if (!removed.length && nodes.every(emptyParagraph) && !following) value = '';
    else if (nodes.length && !raw) {
      // Add the separator needed by an inserted block. The existing gap is
      // still copied independently, including its tabs and trailing spaces.
      if (previous && previous.to === from && previous.from !== previous.to) value = separator + value;
      else if (previous && !/[\r\n][^\S\r\n]*[\r\n]/.test(source.slice(previous.to, from))) value = line + value;
      if (following && following.from === to && following.from !== following.to) value += separator;
      else if (following && !/[\r\n][^\S\r\n]*[\r\n]/.test(source.slice(to, following.from))) value += line;
    }
    output.push({ from, to, value, nodes });
  }

  ranges.forEach((range, oldIndex) => {
    const index = positions.get(range.nodes[0]);
    if (index === undefined || index < nextIndex || !range.nodes.every((node, offset) => updated[index + offset] === node)) return;
    replace(oldIndex, index, range);
    output.push(range);
    previous = range;
    previousIndex = oldIndex + 1;
    nextIndex = index + range.nodes.length;
  });
  replace(ranges.length, updated.length);

  let copied = 0;
  let length = 0;
  const parts: string[] = [];
  const nextRanges: SourceRange[] = [];
  for (const edit of output) {
    if (edit.from < copied) return null;
    const gap = source.slice(copied, edit.from);
    parts.push(gap);
    length += gap.length;
    const text = 'value' in edit ? edit.value : source.slice(edit.from, edit.to);
    const from = length;
    parts.push(text);
    length += text.length;
    if (edit.nodes.length) {
      // A split or paste introduces new blocks. Find their ranges only inside
      // the splice, retaining the known ranges of every other block.
      const local = 'value' in edit && edit.nodes.length > 1 ? sourceRanges(text, edit.nodes, codec) : null;
      if (local?.length) nextRanges.push(...local.map(range => ({ ...range, from: range.from + from, to: range.to + from })));
      else {
        const prefix = 'value' in edit && text ? text.match(/^(?:\r\n|\r|\n)+/)?.[0].length ?? 0 : 0;
        const suffix = 'value' in edit && text ? text.match(/(?:\r\n|\r|\n)+$/)?.[0].length ?? 0 : 0;
        nextRanges.push({ from: from + Math.min(prefix, text.length - suffix), to: length - suffix, nodes: edit.nodes });
      }
    }
    copied = edit.to;
  }
  parts.push(source.slice(copied));
  return { doc: next, source: parts.join(''), ranges: nextRanges };
}

/** The raw buffer participates in the same history events as the rendered document. */
export function markdownBuffer(onBlocked: () => void, acceptsEdits = () => true) {
  return Extension.create({
    name: 'inkstoneMarkdownBuffer',
    priority: 1, // Read the new history depth after the undo/redo plugin applies.
    addProseMirrorPlugins() {
      const editor = this.editor;
      const staged = new WeakMap<object, Snapshot>();
      return [new Plugin<BufferState | null>({
        key: sourceKey,
        filterTransaction(transaction, state) {
          if (!transaction.docChanged || transaction.getMeta(sourceKey) !== undefined) return true;
          if (!acceptsEdits()) return false;
          const previous = sourceKey.getState(state);
          if (!previous) return true;
          const codec = editor.markdown!;
          const recorded = isHistoryTransaction(transaction)
            ? [previous.undo.at(-1), previous.redo.at(-1)].find(item => item?.doc.eq(transaction.doc))
            : undefined;
          try {
            const current = recorded ? snapshot(transaction.doc, recorded.source, codec) : applyLocal(previous.current, transaction.doc, codec);
            if (current) { staged.set(transaction, current); return true; }
          } catch { /* The previous raw buffer remains authoritative if it cannot be mapped. */ }
          queueMicrotask(onBlocked);
          return false;
        },
        state: {
          init: () => null,
          apply(transaction, previous, oldState, nextState) {
            const source = transaction.getMeta(sourceKey) as string | { source: string; ranges: PreparedRange[] } | undefined;
            const current = source === undefined ? staged.get(transaction)
              : typeof source === 'string' ? snapshot(transaction.doc, source, editor.markdown!)
              : fromPreparedRanges(transaction.doc, source.source, source.ranges);
            if (!current) return previous;
            if (!previous) return { current, undo: [], redo: [] };
            const depth = undoDepth(nextState) - undoDepth(oldState);
            if (isHistoryTransaction(transaction)) {
              if (depth < 0) return { current, undo: previous.undo.slice(0, -1), redo: [...previous.redo, previous.current] };
              return { current, undo: [...previous.undo, previous.current], redo: previous.redo.slice(0, -1) };
            }
            const retained = undoDepth(nextState);
            const newGroup = depth !== 0 && transaction.getMeta('addToHistory') !== false;
            const undo = newGroup ? [...previous.undo, previous.current].slice(-retained) : previous.undo;
            return { current, undo, redo: transaction.getMeta('addToHistory') === false ? previous.redo : [] };
          },
        },
      })];
    },
  });
}

export const bufferedMarkdown = (editor: Editor) => sourceKey.getState(editor.state)?.current.source;

function markdownTransaction(editor: Editor, state: EditorState, source: string, recordHistory: boolean) {
  const parsed = editor.schema.nodeFromJSON(editor.markdown!.parse(markdownProjection(source).text));
  const content = parsed.childCount ? parsed.content : editor.schema.topNodeType.createAndFill()!.content;
  const transaction = closeHistory(state.tr.replaceWith(0, state.doc.content.size, content));
  return transaction.setMeta(sourceKey, source).setMeta('preventUpdate', true)
    .setMeta('skipTrailingNode', true).setMeta('addToHistory', recordHistory);
}

function fromPreparedRanges(doc: Node, source: string, ranges: PreparedRange[]): Snapshot {
  const nodes = children(doc);
  let index = 0;
  return { doc, source, ranges: ranges.map(({ from, to, count }) => {
    const matched = nodes.slice(index, index + count);
    index += count;
    return { from, to, nodes: matched };
  }) };
}

/** Parse and locate all raw block ranges with the same codec used by the live editor. */
export function prepareMarkdownModel(editor: Editor, source: string): PreparedMarkdown {
  const { doc } = markdownTransaction(editor, editor.state, source, false);
  const ranges = snapshot(doc, source, editor.markdown!).ranges.map(({ from, to, nodes }) => ({ from, to, count: nodes.length }));
  return { doc: doc.toJSON(), ranges };
}

/** Prepare the model and its byte ranges before replacing the active document. */
export function prepareDocumentState(editor: Editor, source?: string, prepared?: PreparedMarkdown) {
  const { schema, plugins } = editor.state;
  const state = EditorState.create({ schema, plugins, doc: prepared && schema.nodeFromJSON(prepared.doc) });
  if (source === undefined) return state;
  if (!prepared) {
    // Replacing the blank document maps its caret to the end of the inserted
    // content. Start like the worker path, before applying any saved view.
    const tr = markdownTransaction(editor, state, source, false);
    return state.apply(tr.setSelection(Selection.atStart(tr.doc)));
  }
  return state.apply(state.tr.setMeta(sourceKey, { source, ranges: prepared.ranges })
    .setMeta('skipTrailingNode', true).setMeta('addToHistory', false));
}

export function putMarkdown(editor: Editor, source: string, recordHistory = true) {
  editor.view.dispatch(markdownTransaction(editor, editor.state, source, recordHistory));
}
