import type { DiagramFormat } from './types';

const FLOW_SHAPES: Record<string, readonly [string, string]> = {
  start: ['([', '])'],
  end: ['([', '])'],
  operation: ['[', ']'],
  subroutine: ['[[', ']]'],
  condition: ['{', '}'],
  inputoutput: ['[/', '/]'],
  input: ['[/', '/]'],
  output: ['[/', '/]'],
  parallel: ['{{', '}}'],
};

function textLabel(text: string) {
  return text.replace(/[#"<>&;%|]/g, character => `#${character.charCodeAt(0)};`);
}

function diagramLines(source: string) {
  return source.split(/\r\n|\n|\r/).map((text, index) => ({ text: text.trim(), line: index + 1 }))
    .filter(({ text }) => text && !text.startsWith('%%') && !text.startsWith('//'));
}

function unsupported(language: string, line: number): never {
  throw new Error(`第 ${line} 行使用了当前未支持的 ${language} 写法，可继续编辑原图表源码。`);
}

function convertFlow(source: string): string {
  const nodes = new Map<string, string>();
  const edges: ReturnType<typeof diagramLines> = [];
  const output = ['flowchart TD'];
  for (const { text, line } of diagramLines(source)) {
    const declaration = /^([\w.-]+)\s*=>\s*([a-z]+)\s*:\s*(.+)$/.exec(text);
    if (!declaration) {
      edges.push({ text, line });
      continue;
    }
    const [, name, type, label] = declaration;
    if (!Object.hasOwn(FLOW_SHAPES, type) || nodes.has(name) || /\||:>/.test(label)) unsupported('flow', line);
    const id = `n${nodes.size}`;
    nodes.set(name, id);
    const [open, close] = FLOW_SHAPES[type];
    output.push(`  ${id}${open}"${textLabel(label)}"${close}`);
  }
  if (!nodes.size) throw new Error('flow 围栏需要至少一个主题定义，例如 start=>start: 开始。');
  for (const { text, line } of edges) {
    const chain = text.split(/\s*->\s*/).map(part => {
      const element = /^([\w.-]+)(?:\((yes|no)\))?$/.exec(part);
      if (!element || !nodes.has(element[1])) unsupported('flow', line);
      return { id: nodes.get(element[1])!, branch: element[2] };
    });
    if (chain.length < 2 || chain.at(-1)?.branch) unsupported('flow', line);
    for (let index = 1; index < chain.length; index++) {
      const previous = chain[index - 1];
      output.push(`  ${previous.id} -->${previous.branch ? `|${previous.branch}|` : ''} ${chain[index].id}`);
    }
  }
  return output.join('\n');
}

function convertSequence(source: string): string {
  const participants = new Map<string, string>();
  const output = ['sequenceDiagram'];
  const participant = (name: string, alias = name) => {
    const existing = participants.get(name);
    if (existing) return existing;
    const id = `p${participants.size}`;
    participants.set(name, id);
    output.push(`  participant ${id} as ${textLabel(alias)}`);
    return id;
  };
  const arrows = { '->': '->>', '-->': '-->>', '->>': '-)', '-->>': '--)' } as const;
  for (const { text, line } of diagramLines(source)) {
    const title = /^title\s*:\s*(.+)$/i.exec(text);
    if (title) {
      output.push(`  title ${textLabel(title[1])}`);
      continue;
    }
    const declaration = /^participant\s+([^:]+?)(?:\s+as\s+(.+))?$/i.exec(text);
    if (declaration) {
      participant(declaration[1], declaration[2]);
      continue;
    }
    const note = /^note\s+(left of|right of|over)\s+([^:]+):\s*(.*)$/i.exec(text);
    if (note) {
      const targets = note[2].split(',').map(name => name.trim());
      if (targets.some(name => !name) || targets.length > (note[1].toLowerCase() === 'over' ? 2 : 1)) unsupported('sequence', line);
      output.push(`  Note ${note[1].toLowerCase()} ${targets.map(name => participant(name)).join(',')}: ${textLabel(note[3])}`);
      continue;
    }
    const message = /^(.+?)\s*(--?>>?)\s*([^:]+):\s*(.*)$/.exec(text);
    if (!message) unsupported('sequence', line);
    const from = participant(message[1].trim());
    const to = participant(message[3].trim());
    output.push(`  ${from}${arrows[message[2] as keyof typeof arrows]}${to}: ${textLabel(message[4])}`);
  }
  if (!participants.size) throw new Error('sequence 围栏需要至少一个参与者或消息。');
  return output.join('\n');
}

export function diagramSource(input: DiagramFormat): string {
  const source = input.source.trim();
  if (input.language === 'flow' && !/^(?:graph|flowchart)\b/i.test(source)) return convertFlow(source);
  if (input.language === 'sequence' && !/^sequenceDiagram\b/.test(source)) return convertSequence(source);
  return source;
}
