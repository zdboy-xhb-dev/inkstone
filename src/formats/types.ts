export type DiagramLanguage = 'mermaid' | 'flow' | 'sequence';

export type MathFormat = {
  kind: 'math';
  source: string;
  displayMode: boolean;
};

export type DiagramFormat = {
  kind: 'diagram';
  source: string;
  language: DiagramLanguage;
};

export type FormatInput = (MathFormat | DiagramFormat) & { raw?: string };

export type MarkdownFormat = FormatInput & {
  from: number;
  to: number;
  sourceFrom: number;
  sourceTo: number;
  raw: string;
};

export type EquationTag = { text: string; starred?: boolean };

export type FormatRenderOptions = {
  theme?: 'light' | 'dark';
  locale?: 'zh-CN' | 'en';
  macros?: Readonly<Record<string, string>>;
  equationTags?: ReadonlyMap<string, EquationTag>;
};

export type RenderedFormat = {
  kind: FormatInput['kind'];
  html: string;
  error?: string;
};

export function formatForPath(path: string): 'mermaid' | 'xmind' | 'html' | null {
  if (/\.html?$/i.test(path)) return 'html';
  if (/\.(?:mmd|mermaid)$/i.test(path)) return 'mermaid';
  if (/\.xmind$/i.test(path)) return 'xmind';
  return null;
}

export function diagramFromFence(info: string, source: string): DiagramFormat | null {
  const language = info.trim().split(/\s/, 1)[0].toLowerCase();
  if (language === 'mermaid' || language === 'flow' || language === 'sequence') {
    return { kind: 'diagram', language, source };
  }
  return null;
}
