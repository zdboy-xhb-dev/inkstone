import assert from 'node:assert/strict';

// This probe runs in the page. rAF samples renderer state, not DWM or desktop pixels.
// The mutation records also catch a node removed and reinserted inside a single task.
export async function watchBody(page, options) {
  const handle = await page.evaluateHandle(({ selector, title, documents, fixed = false, forbidden, source, chrome = [] }) => {
    const first = selector && document.querySelector(selector);
    const surfaces = chrome.map(css => [css, document.querySelector(css)]);
    const theme = document.documentElement.dataset.theme;
    const failures = new Map();
    const forbiddenSeen = { inserted: 0, atAnimationFrame: 0 };
    let frames = 0, frame, current = 0, previous, layout;
    const fail = (reason, detail) => {
      if (!failures.has(reason)) failures.set(reason, { frame: frames, detail });
    };
    const visible = el => {
      if (!el?.isConnected || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0 && box.x < innerWidth && box.y < innerHeight;
    };
    const base = el => Number(el.dataset.offset ?? el.closest('[data-preview-view-start]')?.dataset.previewViewStart ?? 0);
    // DOM Range cannot address a textarea's anonymous text nodes. Measure the actual
    // first visible glyph in a mirror with the same wrapping width and font metrics.
    // Cache unchanged layouts so observing a held response does not reflow every frame.
    function position(el) {
      const box = el.getBoundingClientRect(), style = getComputedStyle(el);
      const properties = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'lineHeight',
        'letterSpacing', 'wordSpacing', 'textIndent', 'textTransform', 'tabSize', 'whiteSpace', 'overflowWrap',
        'wordBreak', 'direction', 'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight'];
      const key = [el.value, base(el), el.scrollTop, el.scrollLeft, el.clientWidth, el.clientHeight,
        box.x + el.clientLeft, box.y + el.clientTop, devicePixelRatio, ...properties.map(p => style[p])];
      if (previous && key.every((v, i) => v === previous.key[i])) return previous.result;
      const mirror = document.createElement('div');
      for (const prop of properties) mirror.style[prop] = style[prop];
      Object.assign(mirror.style, { position: 'fixed', left: '0', top: '0', margin: '0', border: '0',
        width: `${el.clientWidth}px`, boxSizing: 'border-box', visibility: 'hidden', pointerEvents: 'none' });
      const text = document.createTextNode(el.value);
      mirror.append(text);
      document.body.append(mirror);
      try {
        const range = document.createRange();
        const glyph = index => {
          range.setStart(text, index);
          range.setEnd(text, index + 1);
          return range.getBoundingClientRect();
        };
        let lo = 0, hi = text.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (glyph(mid).bottom <= el.scrollTop) lo = mid + 1;
          else hi = mid;
        }
        while (lo < text.length && /\s/u.test(text.data[lo])) lo++;
        if (lo === text.length || glyph(lo).top >= el.scrollTop + el.clientHeight) {
          fail('no visible glyph');
          return;
        }
        const rect = glyph(lo);
        const result = { anchor: base(el) + lo, sample: text.data.slice(lo, lo + 16),
          x: Math.round((box.x + el.clientLeft + rect.x - el.scrollLeft) * devicePixelRatio),
          y: Math.round((box.y + el.clientTop + rect.y - el.scrollTop) * devicePixelRatio),
          lineHeight: style.lineHeight, font: style.fontFamily, size: style.fontSize };
        previous = { key, result };
        return result;
      } finally { mirror.remove(); }
    }
    function sample() {
      if (forbidden && document.querySelector(forbidden)) fail('unexpected loading or rail', forbidden);
      if (document.documentElement.dataset.theme !== theme) fail('theme changed');
      for (const [css] of surfaces) if (!visible(document.querySelector(css))) fail('chrome hidden', css);
      if (!selector) return;
      const el = document.querySelector(selector);
      if (fixed && el !== first) fail('editor replaced');
      if (!visible(el)) return fail('editor hidden');
      const body = el.value ?? el.textContent;
      if (!body?.trim()) return fail('editor empty');
      if (source !== undefined && (!el.readOnly || !Number.isSafeInteger(base(el)) || base(el) < 0 ||
          source.slice(base(el), base(el) + body.length) !== body)) {
        fail('incorrect read-only segment', { start: base(el), length: body.length, readOnly: el.readOnly });
      }
      const name = title ? document.querySelector(title)?.textContent?.trim() : undefined;
      const index = documents.findIndex(doc => (!title || doc.name === name) && body.includes(doc.marker));
      if (index < current) fail('wrong or stale body', { name, index });
      else current = index;
      if (!fixed) return;
      const actual = position(el);
      if (!layout) layout = actual;
      else if (JSON.stringify(layout) !== JSON.stringify(actual)) fail('first glyph moved', { layout, actual });
    }
    // React tracks textarea.value via an own accessor. Delegate to it, and restore
    // that exact descriptor after the observation instead of replacing React's tracker.
    let restore;
    if (fixed && first instanceof HTMLTextAreaElement) {
      const own = Object.getOwnPropertyDescriptor(first, 'value');
      const original = own ?? Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      Object.defineProperty(first, 'value', { ...original, set(value) {
        original.set.call(this, value);
        if (!this.value.trim()) fail('value cleared');
      } });
      restore = () => { if (own) Object.defineProperty(first, 'value', own); else delete first.value; };
    }
    const inspect = records => {
      for (const record of records) {
        for (const removed of record.removedNodes) {
          if (fixed && first && removed.contains(first)) fail('editor detached');
          for (const [css, el] of surfaces) if (el && removed.contains(el)) fail('chrome detached', css);
        }
        if (forbidden) for (const added of record.addedNodes) {
          if (added.matches?.(forbidden) || added.querySelector?.(forbidden)) {
            forbiddenSeen.inserted++;
            fail('unexpected loading or rail', forbidden);
          }
        }
      }
    };
    const observer = new MutationObserver(inspect);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    const tick = () => {
      frames++;
      try {
        if (forbidden && visible(document.querySelector(forbidden))) forbiddenSeen.atAnimationFrame++;
        sample();
      } catch (error) { fail('measurement failed', String(error)); }
      frame = requestAnimationFrame(tick);
    };
    sample();
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      inspect(observer.takeRecords());
      observer.disconnect();
      restore?.();
      sample();
      if (selector && current !== documents.length - 1) fail('target not reached');
      return { frames, layout, forbiddenSeen, failures: Object.fromEntries(failures) };
    };
  }, options);
  return async () => {
    try {
      const result = await handle.evaluate(async finish => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return finish();
      });
      assert.ok(result.frames >= 2, 'Missing renderer samples');
      assert.deepEqual(result.failures, {}, JSON.stringify(result));
      return result;
    } finally { await handle.dispose(); }
  };
}

export async function watchHandoff(page, name, marker) {
  return watchBody(page, { selector: 'textarea.document-preview-text, textarea.paged-text-editor',
    fixed: true, title: '.current-file-name', documents: [{ name, marker }],
    forbidden: '.document-transition__badge', chrome: ['.document-header', '.document-scroll-rail', '.status-bar'] });
}

export function selection(el) {
  const base = Number(el.dataset.offset ?? el.closest('[data-preview-view-start]')?.dataset.previewViewStart ?? 0);
  return { start: base + el.selectionStart, end: base + el.selectionEnd, direction: el.selectionDirection,
    text: el.value.slice(el.selectionStart, el.selectionEnd) };
}
