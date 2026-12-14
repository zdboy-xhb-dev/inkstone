// Geometry comes from the live textarea's computed layout, including soft wraps.
// https://developer.mozilla.org/en-US/docs/Web/API/HTMLTextAreaElement/setSelectionRange
// https://developer.mozilla.org/en-US/docs/Web/API/Element/scrollTo
export function revealSourceRange(textarea: HTMLTextAreaElement, from: number, to = from, align: 'start' | 'center' = 'start', direction: 'forward' | 'backward' | 'none' = 'none', caret = from) {
  if (textarea.dataset.paged === 'true') {
    const base = Number(textarea.dataset.offset || 0);
    const pageEnd = base + textarea.value.length;
    if (from < base || from > pageEnd || (pageEnd < Number(textarea.dataset.totalLength) && (from === pageEnd || to > pageEnd))) {
      textarea.dispatchEvent(new CustomEvent('inkstone:source-range', { detail: { from, to, align, direction, caret } }));
      return;
    }
    from -= base; to = Math.min(to - base, textarea.value.length); caret -= base;
  }
  const start = Math.max(0, Math.min(from, textarea.value.length));
  const end = Math.max(start, Math.min(to, textarea.value.length));
  const style = getComputedStyle(textarea);
  if (textarea.value.length > 1024 * 1024 && textarea.wrap === 'off') {
    // Long text is unwrapped. Locate its line without cloning the entire document
    // into a hidden DOM mirror, which otherwise doubles layout and memory costs.
    let line = 0, last = -1, next = textarea.value.indexOf('\n');
    while (next >= 0 && next < start) { line++; last = next; next = textarea.value.indexOf('\n', next + 1); }
    const lineHeight = parseFloat(style.lineHeight) || 28;
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (context) context.font = `${style.fontSize} ${style.fontFamily}`;
    const column = start - last - 1;
    const x = column <= 10000 ? context?.measureText(textarea.value.slice(last + 1, start)).width || 0 : textarea.scrollWidth * column / Math.max(column, (next < 0 ? textarea.value.length : next) - last - 1);
    textarea.setSelectionRange(start, end, direction);
    textarea.scrollTo({ top: Math.max(0, line * lineHeight - textarea.clientHeight / 2), left: Math.max(0, x - textarea.clientWidth / 2), behavior: 'instant' });
    return;
  }
  const mirror = document.createElement('div');
  Object.assign(mirror.style, sourceLayout(textarea), { position: 'fixed', left: '-100000px', top: '0', height: 'auto', boxSizing: 'border-box', border: '0', margin: '0', visibility: 'hidden', pointerEvents: 'none' });
  const head = Math.max(0, Math.min(caret, textarea.value.length));
  mirror.textContent = textarea.value.slice(0, head);
  const marker = document.createElement('span');
  marker.textContent = textarea.value.slice(head, head + 1) || '\u200b';
  mirror.append(marker);
  document.body.append(mirror);
  try {
    const bounds = marker.getBoundingClientRect(), origin = mirror.getBoundingClientRect();
    const top = bounds.top - origin.top;
    const x = bounds.left - origin.left;
    const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.8;
    const inset = align === 'center' ? Math.max(0, (textarea.clientHeight - lineHeight) / 2) : Math.min(32, textarea.clientHeight / 4);
    textarea.setSelectionRange(start, end, direction);
    const currentLeft = textarea.scrollLeft;
    const left = x < currentLeft + 8 || x + bounds.width > currentLeft + textarea.clientWidth - 12 ? Math.max(0, x - textarea.clientWidth / 3) : currentLeft;
    textarea.scrollTo({ top: Math.max(0, top - inset), left, behavior: 'instant' });
  } finally { mirror.remove(); }
}

// A textarea keeps its pixel scrollTop when its width changes, but the text at
// that pixel changes after wrapping. Preserve the first visible character.
export function sourceLayout(textarea: HTMLTextAreaElement) {
  // A computed style object is live. Copy just the metrics needed to measure
  // a previous wrap after a resize, without mirroring the page on every scroll.
  const style = getComputedStyle(textarea);
  const metrics = { width: `${textarea.clientWidth}px`, lineHeight: style.lineHeight } as Record<string, string>;
  for (const property of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'letterSpacing', 'wordSpacing', 'textIndent', 'textTransform', 'tabSize', 'whiteSpace', 'overflowWrap', 'wordBreak', 'direction', 'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight'] as const) metrics[property] = style[property];
  return metrics;
}

function measureSourceText<T>(textarea: HTMLTextAreaElement, measure: (text: Text, topOf: (index: number) => number) => T, layout = sourceLayout(textarea)): T {
  const mirror = document.createElement('div');
  Object.assign(mirror.style, layout, { position: 'fixed', left: '-100000px', top: '0', height: 'auto', boxSizing: 'border-box', border: '0', margin: '0', visibility: 'hidden', pointerEvents: 'none' });
  const text = document.createTextNode(textarea.value || '\u200b');
  mirror.append(text);
  document.body.append(mirror);
  const range = document.createRange();
  const topOf = (index: number) => {
    const start = Math.max(0, Math.min(index, text.length - 1));
    range.setStart(text, start);
    range.setEnd(text, start + 1);
    return range.getBoundingClientRect().top - mirror.getBoundingClientRect().top;
  };
  try { return measure(text, topOf); }
  finally { range.detach(); mirror.remove(); }
}

export type SourceScrollAnchor = { index: number; inset: number; offset: number };
export function captureSourceScroll(textarea: HTMLTextAreaElement, line: 'visible' | 'fully-visible' = 'visible', layout = sourceLayout(textarea), scrollTop = textarea.scrollTop): SourceScrollAnchor {
  return measureSourceText(textarea, (text, topOf) => {
    let low = 0, high = Math.max(0, text.length - 1);
    const lineHeight = parseFloat(layout.lineHeight) || 24;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const top = topOf(middle);
      const above = line === 'fully-visible' ? top < scrollTop : top + lineHeight <= scrollTop;
      if (above) low = middle + 1;
      else high = middle;
    }
    return { index: low, inset: topOf(low) - scrollTop, offset: Number(textarea.dataset.offset || 0) };
  }, layout);
}

export function restoreSourceScroll(textarea: HTMLTextAreaElement, anchor: SourceScrollAnchor) {
  if (Number(textarea.dataset.offset || 0) !== anchor.offset) return;
  measureSourceText(textarea, (_text, topOf) => {
    textarea.scrollTop = Math.max(0, topOf(anchor.index) - anchor.inset);
  });
}
