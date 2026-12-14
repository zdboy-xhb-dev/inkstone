import { diagramFromFence, type MarkdownFormat } from './types.ts';

function escaped(text: string, at: number) {
  let before = at;
  while (before > 0 && text[before - 1] === '\\') before--;
  return (at - before) % 2 !== 0;
}

function lineEnd(text: string, start: number) {
  const end = /[\r\n]/g;
  end.lastIndex = start;
  return end.exec(text)?.index ?? text.length;
}

function nextLine(text: string, end: number) {
  if (text.startsWith('\r\n', end)) return end + 2;
  return end < text.length ? end + 1 : end;
}

function delimitedMath(text: string, from: number): MarkdownFormat | null {
  const opener = text.startsWith('$$', from) ? '$$' : text.slice(from, from + 2);
  const displayMode = opener === '$$' || opener === '\\[';
  const opening = displayMode || opener === '\\(' ? opener : '$';
  const closing = opening === '\\[' ? '\\]' : opening === '\\(' ? '\\)' : opening;
  const sourceFrom = from + opening.length;
  if (escaped(text, from) || (opening.startsWith('$') && text[from - 1] === '$')) return null;
  if (opening === '$' && (!text[sourceFrom] || /[\s$]/.test(text[sourceFrom]))) return null;

  const end = displayMode ? text.length : lineEnd(text, sourceFrom);
  // An amount followed by prose is not an opening delimiter. Numeric expressions
  // and `$100$` still work, including an operator preceded by a space.
  if (opening === '$') {
    const amount = /^\d+(?:[,.]\d+)*/.exec(text.slice(sourceFrom, end));
    if (amount) {
      const next = text[sourceFrom + amount[0].length];
      if (next && /[\s\p{Script=Han}\p{Punctuation}]/u.test(next) && next !== '$' &&
          !/^[\t ]*[+\-*/=<>^_\\.,]/.test(text.slice(sourceFrom + amount[0].length, end))) return null;
    }
  }

  for (let at = text.indexOf(closing, sourceFrom); at >= 0 && at < end; at = text.indexOf(closing, at + closing.length)) {
    if (escaped(text, at)) continue;
    if (closing.startsWith('$') && (text[at - 1] === '$' || text[at + closing.length] === '$')) continue;
    if (closing === '$' && (/\s/.test(text[at - 1]) || /\d/.test(text[at + 1] ?? ''))) return null;
    const source = text.slice(sourceFrom, at);
    if (!source.trim()) return null;
    const to = at + closing.length;
    return { kind: 'math', source, displayMode, from, to, sourceFrom, sourceTo: at, raw: text.slice(from, to) };
  }
  return null;
}

/** Read a formula at a position already known to be Markdown text. */
export function mathAt(text: string, from = 0): MarkdownFormat | null {
  if (text[from] === '$' || text.startsWith('\\(', from) || text.startsWith('\\[', from)) return delimitedMath(text, from);
  const reference = text[from] === '\\' && !escaped(text, from) && /^\\(?:eqref|ref)\{[^{}\s\\]+\}/.exec(text.slice(from));
  if (!reference) return null;
  const raw = reference[0];
  const to = from + raw.length;
  return { kind: 'math', source: raw, displayMode: false, raw, from, to, sourceFrom: from, sourceTo: to };
}

function fenceAt(text: string, from: number, end: number) {
  const line = text.slice(from, end);
  const opening = /^ {0,3}(?:(?:>[\t ]?)+[\t ]*)?(`{3,}|~{3,})(.*)$/.exec(line);
  if (!opening || (opening[1][0] === '`' && opening[2].includes('`'))) return null;
  const [, marker, info] = opening;
  const quotes = (line.slice(0, opening[0].indexOf(marker)).match(/>/g) ?? []).length;
  const sourceFrom = nextLine(text, end);
  for (let start = sourceFrom; start < text.length;) {
    const finish = lineEnd(text, start);
    const closing = /^ {0,3}((?:>[\t ]?)*)(`{3,}|~{3,})[\t ]*$/.exec(text.slice(start, finish));
    if (closing && closing[2][0] === marker[0] && closing[2].length >= marker.length &&
        (closing[1].match(/>/g) ?? []).length === quotes) {
      const diagram = quotes ? null : diagramFromFence(info, text.slice(sourceFrom, start));
      const format: MarkdownFormat | null = diagram && {
        ...diagram, from, to: finish, sourceFrom, sourceTo: start, raw: text.slice(from, finish),
      };
      return { next: nextLine(text, finish), format };
    }
    // A fenced block inside a quote ends with its containing Markdown block.
    if (quotes && !/^ {0,3}>/.test(text.slice(start, finish))) return { next: start, format: null };
    start = nextLine(text, finish);
  }
  return { next: text.length, format: null };
}

function codeSpanEnd(text: string, start: number, length: number) {
  for (let at = start + length; at < text.length;) {
    if (text[at] === '`') {
      let end = at + 1;
      while (text[end] === '`') end++;
      if (end - at === length) return end;
      at = end;
      continue;
    }
    if (text[at] === '\r' || text[at] === '\n') {
      const next = nextLine(text, at);
      if (/^ {0,3}(?:$|[`~]{3,}|#{1,6}[\t ]|>)/.test(text.slice(next, lineEnd(text, next)))) break;
      at = next;
    } else at++;
  }
  return start + length;
}

function linkDestinationEnd(text: string, start: number) {
  let depth = 1;
  const end = lineEnd(text, start);
  for (let at = start + 1; at < end; at++) {
    if (text[at] === '\\') at++;
    else if (text[at] === '(') depth++;
    else if (text[at] === ')' && --depth === 0) return at + 1;
  }
  return start;
}

function frontMatterEnd(text: string) {
  const first = lineEnd(text, 0);
  if (!/^\uFEFF?---[\t ]*$/.test(text.slice(0, first))) return 0;
  for (let at = nextLine(text, first); at < text.length;) {
    const end = lineEnd(text, at);
    if (/^(?:---|\.\.\.)[\t ]*$/.test(text.slice(at, end))) return nextLine(text, end);
    at = nextLine(text, end);
  }
  return 0;
}

/** Find exact UTF-16 source ranges without rewriting Markdown or rendering code examples. */
export function scanMarkdownFormats(text: string): MarkdownFormat[] {
  const formats: MarkdownFormat[] = [];
  for (let at = frontMatterEnd(text); at < text.length;) {
    if (at === 0 || text[at - 1] === '\n' || text[at - 1] === '\r') {
      const end = lineEnd(text, at);
      const fence = fenceAt(text, at, end);
      if (fence) {
        if (fence.format) formats.push(fence.format);
        at = fence.next;
        continue;
      }
      if (/^(?: {4}|\t| {0,3}\[[^\]\r\n]+\]:)/.test(text.slice(at, end))) {
        at = nextLine(text, end);
        continue;
      }
    }
    if (text[at] === '`' && !escaped(text, at)) {
      let end = at + 1;
      while (text[end] === '`') end++;
      at = codeSpanEnd(text, at, end - at);
      continue;
    }
    if (text[at] === '<' && !escaped(text, at)) {
      if (text.startsWith('<!--', at)) {
        const end = text.indexOf('-->', at + 4);
        at = end < 0 ? text.length : end + 3;
        continue;
      }
      const opaque = /^<(pre|code|script|style|textarea)(?:\s|>)/i.exec(text.slice(at, lineEnd(text, at)));
      if (opaque) {
        const close = new RegExp(`</${opaque[1]}\\s*>`, 'ig');
        close.lastIndex = at + opaque[0].length - 1;
        const end = close.exec(text);
        at = end ? close.lastIndex : text.length;
        continue;
      }
      const tag = /^(?:<\/?[a-z][\w:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^"'<>])*)?\s*\/?>|<[^\s<>]+(?:[:@])[^\s<>]+>)/i.exec(text.slice(at, lineEnd(text, at)));
      if (tag) {
        at += tag[0].length;
        continue;
      }
    }
    if (text[at] === '(' && text[at - 1] === ']' && !escaped(text, at - 1)) {
      const end = linkDestinationEnd(text, at);
      if (end !== at) {
        at = end;
        continue;
      }
    }
    const format = mathAt(text, at);
    if (format) {
      formats.push(format);
      at = format.to;
    } else at++;
  }
  return formats;
}
