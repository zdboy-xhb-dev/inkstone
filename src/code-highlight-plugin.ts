import type { Node } from '@tiptap/pm/model';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { AddMarkStep, AddNodeMarkStep, AttrStep, DocAttrStep, RemoveMarkStep, RemoveNodeMarkStep } from '@tiptap/pm/transform';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { codeLanguageFailed, codeLanguageReady, highlightCode, highlightLanguage, loadCodeLanguage, type CodeHighlight } from './code-highlight';

type Block = { node: Node; pos: number };
type CodeHighlights = { decorations: DecorationSet; pending: Map<string, Block[]> };
const key = new PluginKey<CodeHighlights>('inkstoneCodeHighlight');
type Range = { from: number; to: number };

function changedRanges(transaction: Transaction) {
  const old: Range[] = [];
  const current: Range[] = [];
  const { mapping } = transaction;
  for (const [index, step] of transaction.steps.entries()) {
    const before = mapping.slice(0, index).invert();
    const after = mapping.slice(index + 1);
    const record = (from: number, to: number, start: number, end: number) => {
      old.push({ from: before.map(from, -1), to: before.map(to, 1) });
      current.push({ from: after.map(start, -1), to: after.map(end, 1) });
    };
    let hasRange = false;
    mapping.maps[index].forEach((from, to, start, end) => {
      hasRange = true;
      record(from, to, start, end);
    });
    if (step instanceof AttrStep || step instanceof AddNodeMarkStep || step instanceof RemoveNodeMarkStep) {
      record(step.pos, step.pos + 1, step.pos, step.pos + 1);
    } else if (!hasRange && !(step instanceof DocAttrStep || step instanceof AddMarkStep || step instanceof RemoveMarkStep)) return undefined;
  }
  return { old, current };
}

function blocksIn(doc: Node, ranges: Range[]) {
  const blocks = new Map<number, Node>();
  for (const { from, to } of ranges) {
    // Include the boundary around zero-width deletes and structural changes.
    doc.nodesBetween(Math.max(0, from - 1), Math.min(doc.content.size, to + 1), (node, pos) => {
      if (node.type.name === 'codeBlock') blocks.set(pos, node);
      return !node.isTextblock;
    });
  }
  return blocks;
}

export function codeHighlightPlugin() {
  // ProseMirror reuses unchanged nodes, including when positions move or when
  // an enclosing list changes. Cache relative offsets with those nodes.
  const cache = new WeakMap<Node, CodeHighlight[]>();
  function decorate(block: Block, language: string, result: Decoration[]) {
    const { node, pos } = block;
    let spans = cache.get(node);
    if (!spans) {
      spans = highlightCode(language, node.textContent);
      cache.set(node, spans);
    }
    for (const { from, to, className } of spans) result.push(Decoration.inline(pos + 1 + from, pos + 1 + to, { class: className }));
  }

  function addPending(pending: CodeHighlights['pending'], language: string, block: Block) {
    const blocks = pending.get(language) ?? [];
    blocks.push(block);
    pending.set(language, blocks);
  }

  function collectBlocks(blocks: Map<number, Node>, pending: CodeHighlights['pending']) {
    const decorations: Decoration[] = [];
    for (const [pos, node] of blocks) {
      const language = highlightLanguage(node.attrs.language, node.content.size);
      if (!language || codeLanguageFailed(language)) continue;
      if (codeLanguageReady(language)) decorate({ node, pos }, language, decorations);
      else addPending(pending, language, { node, pos });
    }
    return decorations;
  }

  function collect(doc: Node): CodeHighlights {
    const pending = new Map<string, Block[]>();
    const blocks = blocksIn(doc, [{ from: 0, to: doc.content.size }]);
    return { decorations: DecorationSet.create(doc, collectBlocks(blocks, pending)), pending };
  }

  function update(transaction: Transaction, previous: CodeHighlights): CodeHighlights {
    const ranges = changedRanges(transaction);
    const { before, doc, mapping } = transaction;
    if (!ranges || ranges.old.some(range => range.from === 0 && range.to === before.content.size)) return collect(doc);

    const current = blocksIn(doc, ranges.current);
    const removed: Decoration[] = [];
    for (const [pos, node] of blocksIn(before, ranges.old)) {
      const mapped = mapping.map(pos, 1);
      // Boundary edits can move a still-intact block outside the changed ranges.
      if (doc.nodeAt(mapped) === node) current.set(mapped, node);
      removed.push(...previous.decorations.find(pos + 1, pos + node.nodeSize - 1));
    }
    const mapped = previous.decorations.remove(removed).map(mapping, doc);
    const stale: Decoration[] = [];
    for (const [pos, node] of current) stale.push(...mapped.find(pos + 1, pos + node.nodeSize - 1));

    const pending = new Map<string, Block[]>();
    for (const [language, blocks] of previous.pending) {
      for (const { node, pos } of blocks) {
        const next = mapping.map(pos, 1);
        if (!current.has(next) && doc.nodeAt(next) === node) addPending(pending, language, { node, pos: next });
      }
    }
    const decorations = mapped.remove(stale).add(doc, collectBlocks(current, pending));
    return { decorations, pending };
  }

  return new Plugin<CodeHighlights>({
    key,
    state: {
      init: (_, state) => collect(state.doc),
      apply(transaction, previous) {
        if (transaction.docChanged) return update(transaction, previous);
        const settled = transaction.getMeta(key) as Set<string> | undefined;
        if (!settled) return previous;
        const pending = new Map(previous.pending);
        const added: Decoration[] = [];
        for (const language of settled) {
          const blocks = pending.get(language) ?? [];
          pending.delete(language);
          if (!codeLanguageReady(language)) continue;
          for (const block of blocks) {
            // The current document must still own this exact immutable node,
            // including its language, text, and range.
            if (transaction.doc.nodeAt(block.pos) === block.node) decorate(block, language, added);
          }
        }
        return { decorations: previous.decorations.add(transaction.doc, added), pending };
      },
    },
    props: { decorations: state => key.getState(state)?.decorations },
    view(view) {
      let alive = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const observed = new Set<string>();
      const settled = new Set<string>();
      function flush() {
        timer = undefined;
        const pending = key.getState(view.state)?.pending;
        const current = new Set(Array.from(settled).filter(language => pending?.has(language)));
        if (current.size && view.composing) { timer = setTimeout(flush, 32); return; }
        settled.clear();
        if (current.size) view.dispatch(view.state.tr.setMeta(key, current).setMeta('addToHistory', false).setMeta('skipTrailingNode', true));
      }
      function observe() {
        for (const language of key.getState(view.state)?.pending.keys() ?? []) {
          if (observed.has(language)) continue;
          observed.add(language);
          void loadCodeLanguage(language).then(() => {
            if (!alive) return;
            observed.delete(language);
            settled.add(language);
            timer ??= setTimeout(flush, 0);
          });
        }
      }
      observe();
      return {
        update: observe,
        destroy() { alive = false; clearTimeout(timer); },
      };
    },
  });
}
