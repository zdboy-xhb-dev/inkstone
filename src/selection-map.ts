import diff from 'fast-diff';
import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model';
import type { JSONContent } from '@tiptap/core';
import { markdownProjection } from './markdown-buffer';

type MarkdownCodec = { parse(markdown: string): JSONContent; serialize(document: JSONContent): string };
export type CaretRange = { anchor: number; head: number; direction?: 'forward' | 'backward' | 'none' };
type Block = { start: number; end: number; flat: number };
const clamp = (value: number, maximum: number) => Math.max(0, Math.min(value, maximum));

// Diff only Markdown representations (or two parsed text projections), never
// raw Markdown against visible text: URL targets and fence labels are not body text.
function offsets(from: string, to: string) {
  const changes = from === to ? [[0, from] as diff.Diff] : diff(from, to);
  return (position: number, affinity: 'left' | 'right' = 'right') => {
    position = clamp(position, from.length);
    let old = 0, next = 0;
    for (const [kind, text] of changes) {
      if (kind === 1) { if (old === position && affinity === 'left') return next; next += text.length; continue; }
      if (position < old + text.length) return kind === 0 ? next + position - old : next;
      if (position === old + text.length && affinity === 'left' && kind === 0) return next + text.length;
      old += text.length;
      if (kind === 0) next += text.length;
    }
    return next;
  };
}

function projection(doc: PMNode) {
  const blocks: Block[] = [];
  let text = '';
  doc.descendants((node, position) => {
    if (!node.isTextblock) return;
    if (blocks.length) text += '\n'; // Empty cells/paragraphs remain distinct.
    blocks.push({ start: position + 1, end: position + 1 + node.content.size, flat: text.length });
    text += node.textBetween(0, node.content.size, '', leaf => leaf.type.name === 'hardBreak' ? '\n' : '\ufffc');
    return false;
  });
  return {
    text, blocks,
    toFlat(position: number) {
      let chosen = blocks[0];
      for (const block of blocks) { if (block.start > position) break; chosen = block; }
      return chosen ? chosen.flat + clamp(position - chosen.start, chosen.end - chosen.start) : 0;
    },
    fromFlat(position: number) {
      let chosen = blocks[0];
      for (const block of blocks) { if (block.flat > position) break; chosen = block; }
      return chosen ? chosen.start + clamp(position - chosen.flat, chosen.end - chosen.start) : 0;
    },
  };
}

function markerFor(doc: PMNode, source: string) {
  let marker = '\ue000INKSTONESEL\ue001';
  while (source.includes(marker) || doc.textContent.includes(marker)) marker += '\ue002';
  return marker;
}

function validPoint(doc: PMNode, position: number) {
  const point = clamp(position, doc.content.size), resolved = doc.resolve(point);
  if (!resolved.parent.inlineContent) return null;
  // Browser carets cannot sit between the UTF-16 halves of one emoji.
  const before = resolved.parent.textBetween(Math.max(0, resolved.parentOffset - 1), resolved.parentOffset, '', '\ufffc');
  const after = resolved.parent.textBetween(resolved.parentOffset, Math.min(resolved.parent.content.size, resolved.parentOffset + 1), '', '\ufffc');
  return /[\uD800-\uDBFF]/.test(before) && /[\uDC00-\uDFFF]/.test(after) ? point - 1 : point;
}

/** Read-only selection mapping. Temporary markers exist only in immutable clones. */
export function createSelectionMap(doc: PMNode, raw: string, codec: MarkdownCodec) {
  const projectedSource = markdownProjection(raw);
  const source = projectedSource.text;
  const canonical = codec.serialize(doc.toJSON());
  const canonicalToSource = offsets(canonical, source);
  const marker = markerFor(doc, source + canonical);
  let replacementUnit = '\ufdd0';
  while ((source + canonical).includes(replacementUnit) || doc.textContent.includes(replacementUnit)) replacementUnit += '\ufdd1';
  const originalProjection = projection(doc);

  function probe(document: PMNode, baseline: string, position: number): number | null {
    const point = validPoint(document, position);
    if (point === null) return null;
    const resolved = document.resolve(point);
    // A table serializer pads every cell to the longest column. Inserting a
    // marker changes that padding; replacing one character with an equally
    // wide marker can preserve every byte outside the replaced character.
    const after = resolved.nodeAfter, before = resolved.nodeBefore;
    const character = after?.isText ? Array.from(after.text!)[0] : before?.isText ? Array.from(before.text!).at(-1) : undefined;
    if (character) {
      const following = !!after?.isText;
      const from = following ? point : point - character.length;
      const marks = (following ? after : before)!.marks;
      for (let width = 1; width <= 8; width++) {
        const replacement = replacementUnit.repeat(width);
        const changed = document.replace(from, from + character.length, new Slice(Fragment.from(document.type.schema.text(replacement, marks)), 0, 0));
        const output = codec.serialize(changed.toJSON());
        const index = output.indexOf(replacement);
        if (index < 0 || output.indexOf(replacement, index + replacement.length) >= 0) continue;
        const prefix = output.slice(0, index), suffix = output.slice(index + replacement.length);
        if (!baseline.startsWith(prefix) || !baseline.endsWith(suffix) || baseline.length < prefix.length + suffix.length) continue;
        const original = baseline.slice(prefix.length, baseline.length - suffix.length);
        if (!original || original.length > 16) continue;
        if (original !== character) {
          const escaped = original === '\\' + character;
          const entity = /^&(?:#[0-9]+|#x[a-f0-9]+|[a-z][a-z0-9]+);$/i.test(original);
          if ((!escaped && !entity) || document.type.schema.nodeFromJSON(codec.parse(original)).textContent !== character) continue;
        }
        return following ? index : index + original.length;
      }
    }
    const marked = document.replace(point, point, new Slice(Fragment.from(document.type.schema.text(marker, resolved.marks())), 0, 0));
    const output = codec.serialize(marked.toJSON());
    const index = output.indexOf(marker);
    if (index < 0 || output.indexOf(marker, index + marker.length) >= 0) return null;
    // Inserting text can change whitespace/mark delimiters. Such a probe is
    // not a source map and must never be used as a monotone binary-search key.
    return output.slice(0, index) + output.slice(index + marker.length) === baseline ? index : null;
  }

  function stableProbe(document: PMNode, baseline: string, position: number) {
    const direct = probe(document, baseline, position);
    if (direct !== null) return direct;
    const point = validPoint(document, position);
    if (point === null) return null;
    const resolved = document.resolve(point), parent = resolved.parent;
    let start = -1, end = -1;
    if (parent.type.spec.code) { start = resolved.start(); end = start + parent.content.size; }
    else {
      let run = -1;
      parent.forEach((child, offset) => {
        const code = child.isText && child.marks.some(mark => mark.type.spec.code);
        if (code && run < 0) run = offset;
        if (!code && run >= 0) { if (resolved.parentOffset >= run && resolved.parentOffset <= offset) { start = resolved.start() + run; end = resolved.start() + offset; } run = -1; }
      });
      if (run >= 0 && resolved.parentOffset >= run) { start = resolved.start() + run; end = resolved.end(); }
    }
    if (start < 0 || end <= start) return null;
    const body = document.textBetween(start, end, '', '\ufffc');
    const first = body.match(/^`+/)?.[0].length || (body.codePointAt(0)! > 0xffff ? 2 : 1);
    const neighbor = Math.min(end, start + first);
    const offset = probe(document, baseline, neighbor);
    if (offset === null) return null;
    const bodyStart = offset - (neighbor - start);
    // A marker inside a backtick run can change its delimiter. A neighboring
    // stable marker plus an exact contiguous literal-code witness resolves it.
    return baseline.slice(bodyStart, bodyStart + body.length) === body ? bodyStart + point - start : null;
  }

  function parsePoint(position: number): number | null {
    const marked = doc.type.schema.nodeFromJSON(codec.parse(source.slice(0, position) + marker + source.slice(position)));
    const found: number[] = [];
    marked.descendants((node, offset) => {
      if (!node.isText) return;
      let index = node.text!.indexOf(marker);
      while (index >= 0) { found.push(offset + index); index = node.text!.indexOf(marker, index + marker.length); }
    });
    if (found.length !== 1) return null;
    const point = found[0];
    const unmarked = marked.replace(point, point + marker.length, Slice.empty);
    // This proves the point belongs to precisely the document being displayed,
    // including all structural offsets; no token-count or text-search guess.
    return unmarked.eq(doc) && validPoint(doc, point) !== null ? validPoint(doc, point) : null;
  }

  let normalized: ReturnType<typeof normalizedContext> | undefined;
  function normalizedContext() {
    const document = doc.type.schema.nodeFromJSON(codec.parse(canonical));
    const baseline = codec.serialize(document.toJSON());
    const projected = projection(document);
    const originalToNormal = offsets(originalProjection.text, projected.text);
    const normalToOriginal = offsets(projected.text, originalProjection.text);
    const points = projected.blocks.map(block => ({ ...block, index: 0 }));
    let count = 0;
    for (const block of points) { block.index = count; count += block.end - block.start + 1; }
    const cached = new Map<number, number | null>();
    function positionAt(index: number) {
      let low = 0, high = points.length - 1;
      while (low < high) { const middle = Math.ceil((low + high) / 2); if (points[middle].index <= index) low = middle; else high = middle - 1; }
      const block = points[low];
      return block ? validPoint(document, block.start + index - block.index) ?? block.start : 0;
    }
    function at(index: number) {
      const position = positionAt(index);
      if (!cached.has(position)) cached.set(position, stableProbe(document, baseline, position));
      return { position, offset: cached.get(position)! };
    }
    return {
      document, baseline, count, at,
      fromOriginal: (position: number) => projected.fromFlat(originalToNormal(originalProjection.toFlat(position))),
      toOriginal: (position: number) => originalProjection.fromFlat(normalToOriginal(projected.toFlat(position))),
      toSource: offsets(baseline, source), fromSource: offsets(source, baseline),
    };
  }
  const normal = () => normalized ??= normalizedContext();

  function toSource(position: number) {
    const resolved = doc.resolve(clamp(position, doc.content.size));
    const previousMarks = resolved.nodeBefore?.marks ?? [], nextMarks = resolved.nodeAfter?.marks ?? [];
    const opensMark = nextMarks.some(mark => !previousMarks.some(previous => previous.eq(mark)));
    const affinity = !opensMark && (resolved.parentOffset === resolved.parent.content.size || previousMarks.some(mark => !nextMarks.some(next => next.eq(mark)))) ? 'left' : 'right';
    const direct = stableProbe(doc, canonical, position);
    if (direct !== null) return canonicalToSource(direct, affinity);
    const context = normal();
    const mapped = stableProbe(context.document, context.baseline, context.fromOriginal(position));
    if (mapped !== null) return context.toSource(mapped, affinity);
    // Some source-only/atomic positions have no textual counterpart. Choose
    // the nearest stable editable neighbor, never a stale position in another doc.
    const nearest = context.fromOriginal(position);
    for (let distance = 1; distance <= 32; distance++) for (const direction of [-1, 1]) {
      const point = nearest + direction * distance;
      if (point < 0 || point > context.document.content.size) continue;
      const offset = probe(context.document, context.baseline, point);
      if (offset !== null) return context.toSource(offset);
    }
    return 0;
  }

  function toRich(position: number) {
    position = clamp(position, source.length);
    const exact = parsePoint(position);
    if (exact !== null) return exact;
    const context = normal();
    const target = context.fromSource(position);
    let low = 0, high = context.count - 1;
    let before = { position: 0, offset: -1 }, after = { position: context.document.content.size, offset: context.baseline.length + 1 };
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      let index = middle, candidate = context.at(index);
      // Whitespace at a mark boundary may not be stable. Inspect a bounded
      // neighborhood instead of treating an unstable marker as a numeric key.
      for (let distance = 1; candidate.offset === null && distance <= 8; distance++) {
        for (const next of [middle - distance, middle + distance]) {
          if (next < low || next > high) continue;
          const tested = context.at(next);
          if (tested.offset !== null) { candidate = tested; index = next; break; }
        }
      }
      if (candidate.offset === null || candidate.offset < before.offset || candidate.offset > after.offset) break;
      const stable = { position: candidate.position, offset: candidate.offset };
      if (stable.offset <= target) { before = stable; low = index + 1; }
      else { after = stable; high = index - 1; }
    }
    const choice = before.offset < 0 ? after : after.offset > context.baseline.length ? before : target - before.offset <= after.offset - target ? before : after;
    return context.toOriginal(choice.position);
  }
  return {
    toSource: (position: number) => projectedSource.toRaw(toSource(position)),
    toRich: (position: number) => toRich(projectedSource.toText(position)),
  };
}
