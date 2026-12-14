import type { LanguageFn, Mode } from 'highlight.js';
import { createLowlight } from 'lowlight';
import { codeGrammars } from './code-grammars';

export const MAX_HIGHLIGHT_LENGTH = 32 * 1024;
const MAX_HIGHLIGHT_SPANS = 4096;
const lowlight = createLowlight();
const names = new Map<string, string>();
const ready = new Set<string>();
const failed = new Set<string>();
const registrations = new Map<string, Promise<boolean>>();
const requests = new Map<string, Promise<boolean>>();

export function codeLanguageLabel(info: unknown) {
  return typeof info === 'string' ? /^[\t ]*([a-z0-9][a-z0-9_.+#-]{0,63})(?=\s|$)/i.exec(info)?.[1] : undefined;
}

export function resolveCodeLanguage(info: unknown) {
  const label = codeLanguageLabel(info)?.toLowerCase();
  return label ? names.get(label) : undefined;
}

export function highlightLanguage(info: unknown, length: number) {
  if (!length || length > MAX_HIGHLIGHT_LENGTH) return undefined;
  const language = resolveCodeLanguage(info);
  return language === 'plaintext' ? undefined : language;
}

// HTTP's upstream empty sublanguage list probes every registered grammar. Keep
// HTTP headers and request/response syntax colored, with a plain body.
const httpHeaders: (grammar: LanguageFn) => LanguageFn = grammar => core => {
  const definition = grammar(core);
  const visited = new Set<Mode>();
  function visit(mode: Mode) {
    if (visited.has(mode)) return;
    visited.add(mode);
    if (Array.isArray(mode.subLanguage) && mode.subLanguage.length === 0) delete mode.subLanguage;
    if (mode.starts) visit(mode.starts);
    for (const next of mode.contains ?? []) if (typeof next !== 'string') visit(next);
  }
  visit(definition);
  return definition;
};

for (const [language, entry] of Object.entries(codeGrammars)) {
  names.set(language, language);
  for (const alias of entry.aliases ?? []) names.set(alias, language);
  if (entry.grammar) {
    lowlight.register(language, entry.grammar);
    ready.add(language);
  }
}

function register(language: string): Promise<boolean> {
  const load = codeGrammars[language]?.load;
  if (!load) return Promise.resolve(ready.has(language));
  let pending = registrations.get(language);
  if (!pending) {
    pending = load().then(({ default: grammar }) => {
      lowlight.register(language, language === 'http' ? httpHeaders(grammar) : grammar);
      return lowlight.registered(language);
    }).catch(() => false);
    registrations.set(language, pending);
  }
  return pending;
}

export const codeLanguageReady = (language: string) => ready.has(language);
export const codeLanguageFailed = (language: string) => failed.has(language);

/** Register the selected grammar and its embedded grammars in the shared instance. */
export function loadCodeLanguage(language: string): Promise<boolean> {
  if (codeLanguageReady(language)) return Promise.resolve(true);
  if (!names.has(language) || names.get(language) !== language || language === 'plaintext') return Promise.resolve(false);
  let pending = requests.get(language);
  if (!pending) {
    const dependencies = new Set<string>();
    const collect = (name: string) => {
      if (ready.has(name) || dependencies.has(name)) return;
      dependencies.add(name);
      for (const dependency of codeGrammars[name].requires ?? []) collect(dependency);
    };
    collect(language);
    pending = Promise.all(Array.from(dependencies, register)).then(outcomes => {
      if (!outcomes.every(Boolean)) {
        failed.add(language);
        return false;
      }
      for (const name of dependencies) ready.add(name);
      return true;
    });
    requests.set(language, pending);
  }
  return pending;
}

export type CodeHighlight = { from: number; to: number; className: string };

/** Offsets refer to UTF-16 positions in the original text. */
export function highlightCode(language: string, text: string): CodeHighlight[] {
  if (!text.length || text.length > MAX_HIGHLIGHT_LENGTH || !codeLanguageReady(language)) return [];
  try {
    const tree = lowlight.highlight(language, text);
    const spans: CodeHighlight[] = [];
    let offset = 0;
    const visit = (children: typeof tree.children, parent: string): boolean => {
      for (const node of children) {
        if (node.type === 'text') {
          if (!text.startsWith(node.value, offset)) return false;
          const from = offset;
          offset += node.value.length;
          if (!parent || offset === from) continue;
          const prior = spans.at(-1);
          if (prior?.to === from && prior.className === parent) prior.to = offset;
          else spans.push({ from, to: offset, className: parent });
          if (spans.length > MAX_HIGHLIGHT_SPANS) return false;
        } else if (node.type === 'element' && node.tagName === 'span') {
          const value = node.properties.className;
          const classes = Array.isArray(value) ? value.filter(item => typeof item === 'string' && /^(?:hljs-[a-z0-9_-]+|[a-z]+_+)$/i.test(item)) : [];
          if (!visit(node.children, classes.length ? [parent, ...classes].filter(Boolean).join(' ') : parent)) return false;
        } else return false;
      }
      return true;
    };
    return visit(tree.children, '') && offset === text.length ? spans : [];
  } catch {
    return [];
  }
}
