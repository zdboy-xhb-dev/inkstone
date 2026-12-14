import type { Node } from '@tiptap/pm/model';
import diff from 'fast-diff';

const opening = /^((?:[\t >]|(?:[-+*]|\d{1,9}[.)])(?=[\t ]))*)(`{3,}|~{3,})(.*)$/;
// Marked accepts a trailing run of either marker after the opening marker matches.
const closing = /^([\t >]*)(`{3,}|~{3,})([`~]*[\t ]*)$/;
const closingInBody = /^ {0,3}(`{3,}|~{3,})[`~]*[\t ]*$/;

type Body = { before: string; after: string; info: string; occurrence: number };
type Line = { text: string; eol: string; start: number };
type FenceEdit = { from: number; to: number; nextLine: number; text: string; repaired: string };

export function fenceOpenerInfo(line: string): string | undefined {
  const fence = /^(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
  if (!fence || fence[1][0] === '`' && fence[2].includes('`')) return undefined;
  return fence[2].trim().replace(/\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/g, '$1');
}

export function codeFenceWidth(body: string, marker: string) {
  let width = 3;
  for (const line of body.split('\n')) {
    const run = closingInBody.exec(line)?.[1];
    if (run?.[0] === marker) width = Math.max(width, run.length + 1);
  }
  return width;
}

function codeBodyChanges(before: readonly Node[], after: readonly Node[]) {
  const changes: Body[] = [];
  const occurrences = new Map<string, number>();
  function visit(oldNode: Node, newNode: Node): boolean {
    if (!oldNode.sameMarkup(newNode)) return false;
    if (oldNode.type.name === 'codeBlock') {
      const before = oldNode.textContent;
      const after = newNode.textContent;
      const info = oldNode.attrs.language || '';
      const key = JSON.stringify([info, before]);
      const occurrence = occurrences.get(key) ?? 0;
      occurrences.set(key, occurrence + 1);
      if (before !== after) changes.push({ before, after, info, occurrence });
      return true;
    }
    if (oldNode.isLeaf) return oldNode.eq(newNode);
    if (oldNode.childCount !== newNode.childCount) return false;
    for (let index = 0; index < oldNode.childCount; index++) {
      if (!visit(oldNode.child(index), newNode.child(index))) return false;
    }
    return true;
  }
  return before.length === after.length && before.every((node, index) => visit(node, after[index])) ? changes : [];
}

function rewriteBody(raw: string, lines: Line[], body: Body, expected: string[], openerEnding: string) {
  let offset = 0;
  const locations = lines.map((line, index) => {
    const text = expected[index];
    const prefix = line.text.slice(0, line.text.length - text.length);
    const location = { ...line, prefix, offset, end: line.start + line.text.length };
    offset += text.length + 1;
    return location;
  });
  const first = locations[0];
  const last = locations[locations.length - 1];
  let position = 0;
  let lineIndex = 0;
  let result = '';
  function at(point: number) {
    while (lineIndex + 1 < locations.length && locations[lineIndex + 1].offset <= point) lineIndex++;
    const line = locations[lineIndex];
    return { line, rawOffset: line.start + line.prefix.length + point - line.offset };
  }
  for (const [kind, text] of diff(body.before, body.after)) {
    if (kind === diff.INSERT) {
      const { line } = at(position);
      result += text.replace(/\n/g, (line.eol || first.eol || openerEnding) + line.prefix);
    } else {
      if (kind === diff.EQUAL) result += raw.slice(at(position).rawOffset, at(position + text.length).rawOffset);
      position += text.length;
    }
  }
  return raw.slice(first.start, first.start + first.prefix.length) + result + last.eol;
}

function *fenceEdits(raw: string, lines: Line[], body: Body, start: number): Generator<FenceEdit> {
  const expected = body.before.split('\n');
  const initialEnding = lines[0]?.eol || '\n';
  for (let index = start; index < lines.length; index++) {
    const line = lines[index];
    const opener = opening.exec(line.text);
    if (!opener || fenceOpenerInfo(opener[2] + opener[3]) !== body.info) continue;
    const marker = opener[2][0];
    const width = opener[2].length;
    for (const length of body.before ? [expected.length] : [1, 0]) {
      const middle = lines.slice(index + 1, index + length + 1);
      if (middle.length !== length || middle.some(({ text }, part) => !text.endsWith(expected[part]) || !/^[\t >]*$/.test(text.slice(0, text.length - expected[part].length)))) continue;
      const next = lines[index + length + 1];
      const close = next && closing.exec(next.text);
      const closer = close && close[2][0] === marker && close[2].length >= width ? close : null;
      const prefix = closer?.[1] ?? opener[1].replace(/(?:[-+*]|\d{1,9}[.)])(?=[\t ])/g, match => ' '.repeat(match.length));
      const ending = line.eol || lines[index - 1]?.eol || initialEnding;
      const bodyText = length ? rewriteBody(raw, middle, body, expected, ending) : prefix + body.after.replace(/\n/g, ending + prefix) + (closer ? ending : '');
      const end = closer ? next : middle.at(-1) ?? line;
      const spell = (size: number) => opener[1] + marker.repeat(size) + opener[3] + ending + bodyText
        + (closer ? closer[1] + marker.repeat(Math.max(size, closer[2].length)) + closer[3] + next.eol : '');
      yield { from: line.start, to: end.start + end.text.length + end.eol.length, nextLine: index + length + (closer ? 2 : 1),
        text: spell(width), repaired: spell(Math.max(width, codeFenceWidth(body.after, marker))) };
    }
  }
}

/** Preserve raw spelling for body-only edits to closed or open Markdown fences.
 * `accepts` compares the complete candidate with the intended document.
 */
export function preserveCodeFence(raw: string, oldNodes: readonly Node[], newNodes: readonly Node[], accepts: (candidate: string, expected: readonly Node[]) => boolean): string | undefined {
  const bodies = codeBodyChanges(oldNodes, newNodes);
  if (!bodies.length) return undefined;
  const pieces = raw.split(/(\r\n|\r|\n)/);
  const lines: Line[] = [];
  let start = 0;
  for (let index = 0; index < pieces.length; index += 2) {
    const text = pieces[index], eol = pieces[index + 1] || '';
    if (text || eol) lines.push({ text, eol, start });
    start += text.length + eol.length;
  }

  function splice(edits: FenceEdit[], repair: boolean) {
    let position = 0;
    const parts = [];
    for (const edit of edits) {
      parts.push(raw.slice(position, edit.from), repair ? edit.repaired : edit.text);
      position = edit.to;
    }
    return parts.join('') + raw.slice(position);
  }

  // Tiptap can append an empty editing paragraph after a final code block.
  // Preserve any raw trailing whitespace while validating a history replay.
  let last = newNodes.length;
  while (last > 0 && newNodes[last - 1].type.name === 'paragraph' && !newNodes[last - 1].content.size
    && newNodes[last - 1].eq(oldNodes[last - 1])) last--;
  const withoutTrailing = last < newNodes.length ? newNodes.slice(0, last) : undefined;
  const valid = (candidate: string) => accepts(candidate, newNodes) || (withoutTrailing && accepts(candidate, withoutTrailing));

  // Prefer the matching occurrence among unchanged sibling fences before
  // trying ambiguous raw candidates such as an opener inside another block.
  const preferred: FenceEdit[] = [];
  for (const body of bodies) {
    let index = 0;
    let previousStart = -1;
    for (const edit of fenceEdits(raw, lines, body, 0)) {
      if (edit.from === previousStart) continue;
      previousStart = edit.from;
      if (index++ !== body.occurrence) continue;
      if (!preferred.length || edit.from >= preferred.at(-1)!.to) preferred.push(edit);
      break;
    }
  }
  if (preferred.length === bodies.length) {
    const original = splice(preferred, false);
    if (valid(original)) return original;
    const repaired = splice(preferred, true);
    if (repaired !== original && valid(repaired)) return repaired;
  }

  // A container can contain indistinguishable fence openers. Try occurrences in
  // document order, validating the full splice before accepting any of them.
  const edits: FenceEdit[] = [];
  const choices = [fenceEdits(raw, lines, bodies[0], 0)];
  let backtracks = 0;
  while (choices.length && backtracks < 64) {
    const index = choices.length - 1;
    const choice = choices[index].next();
    if (choice.done) { choices.pop(); backtracks++; continue; }
    edits[index] = choice.value;
    if (index + 1 < bodies.length) { choices.push(fenceEdits(raw, lines, bodies[index + 1], choice.value.nextLine)); continue; }
    backtracks++;
    const original = splice(edits, false);
    if (valid(original)) return original;
    const repaired = splice(edits, true);
    if (repaired !== original && valid(repaired)) return repaired;
  }
}
