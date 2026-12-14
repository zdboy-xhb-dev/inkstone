import type { EquationTag, FormatInput, MathFormat } from './types';

type EquationCommand = {
  kind: 'label' | 'tag' | 'ref' | 'eqref';
  value: string;
  starred: boolean;
  from: number;
  to: number;
};

function equationCommands(source: string): EquationCommand[] {
  const commands: EquationCommand[] = [];
  const tokens = /%[^\r\n]*|\\(?:[a-zA-Z]+|[^\r\n])/g;
  for (let token = tokens.exec(source); token; token = tokens.exec(source)) {
    const kind = token[0].slice(1);
    if (kind !== 'label' && kind !== 'tag' && kind !== 'ref' && kind !== 'eqref') continue;
    let at = tokens.lastIndex;
    const starred = kind === 'tag' && source[at] === '*';
    if (starred) at++;
    while (source[at] && /\s/.test(source[at])) at++;
    if (source[at] !== '{') continue;
    const valueFrom = ++at;
    let depth = 1;
    for (; at < source.length; at++) {
      if (source[at] === '\\') at++;
      else if (source[at] === '{') depth++;
      else if (source[at] === '}' && --depth === 0) break;
    }
    if (depth !== 0) continue;
    const value = source.slice(valueFrom, at).trim();
    if (kind !== 'tag' && !/^[^{}\s\\]+$/.test(value)) continue;
    tokens.lastIndex = at + 1;
    commands.push({ kind, value, starred, from: token.index, to: tokens.lastIndex });
  }
  return commands;
}

/** Collect explicit numbers and assign numbers to labelled display formulas in document order. */
export function collectEquationTags(formats: Iterable<FormatInput>): ReadonlyMap<string, EquationTag> {
  const tags = new Map<string, EquationTag>();
  let number = 0;
  for (const format of formats) {
    if (format.kind !== 'math' || !format.displayMode || !format.source.includes('\\label')) continue;
    const commands = equationCommands(format.source);
    const labels = commands.filter(command => command.kind === 'label');
    if (!labels.length) continue;
    const explicit = commands.find(command => command.kind === 'tag');
    const tag = explicit ? { text: explicit.value, starred: explicit.starred } : { text: String(++number) };
    for (const label of labels) if (!tags.has(label.value)) tags.set(label.value, tag);
  }
  return tags;
}

export function prepareEquation(format: MathFormat, tags: ReadonlyMap<string, EquationTag> = collectEquationTags([format])): string {
  const { source, displayMode } = format;
  if (!/\\(?:label|eqref|ref)\b/.test(source)) return source;
  const commands = equationCommands(source);
  let last = 0;
  let prepared = '';
  let autoTag: EquationTag | undefined;
  for (const command of commands) {
    if (command.kind === 'tag') continue;
    prepared += source.slice(last, command.from);
    last = command.to;
    const tag = tags.get(command.value);
    if (command.kind === 'label') {
      if (!displayMode) throw new Error('公式标签需要放在块公式中。');
      autoTag ??= tag;
    } else {
      if (!tag) throw new Error(`找不到公式标签 ${command.value}。`);
      prepared += command.kind === 'eqref' ? `{(${tag.text})}` : `{${tag.text}}`;
    }
  }
  prepared += source.slice(last);
  if (autoTag && !commands.some(command => command.kind === 'tag')) {
    prepared += `\n\\tag${autoTag.starred ? '*' : ''}{${autoTag.text}}`;
  }
  return prepared;
}
