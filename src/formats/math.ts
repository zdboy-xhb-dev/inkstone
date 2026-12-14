import katex from 'katex';
import { prepareEquation } from './equations';
import { escapeHtml } from './html';
import type { FormatRenderOptions, MathFormat } from './types';

export function renderMath(input: MathFormat, options: FormatRenderOptions): string {
  const html = katex.renderToString(prepareEquation(input, options.equationTags), {
    displayMode: input.displayMode,
    output: 'htmlAndMathml',
    throwOnError: true,
    strict: 'ignore',
    trust: false,
    maxExpand: 1000,
    maxSize: 50,
    macros: { ...options.macros },
  });
  const source = escapeHtml(input.source);
  const markup = html.replace(/(<annotation encoding="application\/x-tex">)[\s\S]*?(<\/annotation>)/, (_match, open, close) => open + source + close);
  const classes = input.displayMode ? 'inkstone-math inkstone-math-display' : 'inkstone-math';
  return `<span class="${classes}">${markup}</span>`;
}
