import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';

// Use the host's actual DOM check. The PNG check and desktop observer are separate.
test('startup source inspection reuses the visible layout without guessing at blank pages', async t => {
  const src = readFileSync(new URL('../src-tauri/src/startup_composition.rs', import.meta.url), 'utf8');
  const inspect = src.match(/const INSPECT: &str = r#"([\s\S]+?)"#;/)?.[1];
  assert.ok(inspect);
  const executablePath = process.env.INKSTONE_TEST_BROWSER || process.env.INKSTONE_TEST_CHROMIUM;
  const launch = executablePath ? { executablePath }
    : process.platform === 'win32' && !existsSync(chromium.executablePath()) ? { channel: 'msedge' } : {};
  const browser = await chromium.launch({ ...launch, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, deviceScaleFactor: 1.5 });
  await page.setContent(`<html data-inkstone-ready="1"><body>
    <header class="document-header"><span class="current-file-name">文末.md</span></header>
    <textarea class="source-editor" data-inkstone-frame="1.1.1.1" readonly
      style="display:block;width:600px;height:300px;box-sizing:border-box;font:16px/24px monospace;white-space:pre-wrap;overflow-wrap:anywhere"></textarea>
    </body></html>`);
  const probe = await page.evaluateHandle(inspect);
  for (const [name, text, scroll, blank, fast, horizontal] of [
    ['empty tail', '末页 🪶\n'.repeat(400) + '\n'.repeat(180), 13200, true, true],
    ['wrapped line', 'abcdef1234 '.repeat(1000), 800, false, true],
    ['short blank run', '首\n' + '\n'.repeat(10) + '尾', 0, false],
    ['outside horizontal viewport', ' '.repeat(500) + '文末', 0, true, false, 0],
    ['horizontal gap', '开头' + ' '.repeat(500) + '🪶文末', 0, true, false, 1600],
    ['horizontal end', '开头' + ' '.repeat(500) + '🪶文末', 0, false, false, 9999],
    ['whitespace', '\n\t\u0085\uFEFF '.repeat(40), 300, true],
    ['zero width', '\u200b'.repeat(10), 0, true],
    ['mixed direction', '第一行\nאבג 🪶\n'.repeat(45), 300, false],
  ]) {
    const result = await probe.evaluate((check, { text, scroll, horizontal }) => {
      const area = document.querySelector('textarea');
      area.style.whiteSpace = horizontal == null ? 'pre-wrap' : 'pre';
      area.value = text;
      area.scrollTop = scroll;
      area.scrollLeft = horizontal ?? 0;
      const r = area.getBoundingClientRect(), px = n => Math.round(n * devicePixelRatio);
      const expected = { stage: 'body', key: [1, 1, 1, 1], offset: 0, anchor: 1,
        rect: [px(r.left), px(r.top), px(r.right) - px(r.left), px(r.bottom) - px(r.top)] };
      const changes = new MutationObserver(() => {});
      changes.observe(document.body, { childList: true });
      const first = check(expected);
      const mirrors = changes.takeRecords().length;
      changes.disconnect();
      const supported = typeof document.caretPositionFromPoint === 'function';
      Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: undefined });
      try {
        const fallback = check(expected);
        const stale = check({ ...expected, key: [1, 1, 1, 2] });
        return { first, fallback, stale, supported, mirrors };
      } finally { delete document.caretPositionFromPoint; }
    }, { text, scroll, horizontal });
    assert.ok(result.first, name);
    assert.equal(Boolean(result.first.blank), blank, name);
    assert.deepEqual(result.first, result.fallback, name);
    assert.equal(result.stale, null, name);
    if (fast && result.supported) assert.equal(result.mirrors, 0, name);
  }
  // Force the mirror path, even in Chromium versions with textarea hit testing.
  // Count actual layout queries so this regression does not depend on CPU speed.
  const tail = await probe.evaluate(check => {
    const area = document.querySelector('textarea');
    const line = '🪶 A B C D E F G\n';
    const offset = 101;
    area.dataset.offset = String(offset);
    area.style.whiteSpace = 'pre';
    area.value = line.repeat(1100);
    area.scrollTop = area.scrollHeight;
    const b = area.getBoundingClientRect(), px = n => Math.round(n * devicePixelRatio);
    const expected = { stage: 'body', key: [1, 1, 1, 1], offset,
      rect: [px(b.left), px(b.top), px(b.right) - px(b.left), px(b.bottom) - px(b.top)] };
    const methods = ['getClientRects', 'getBoundingClientRect'];
    const originals = methods.map(method => Range.prototype[method]);
    let stats, missingBounds = false;
    const measure = anchor => {
      stats = { calls: [0, 0], splits: [] };
      return { result: check({ ...expected, anchor: offset + anchor }), ...stats };
    };
    Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: undefined });
    try {
      methods.forEach((method, i) => {
        Range.prototype[method] = function () {
          stats.calls[i]++;
          for (const pos of [this.startOffset, this.endOffset]) {
            if (this.startContainer.data.codePointAt(pos - 1) > 0xffff) stats.splits.push(pos);
          }
          if (missingBounds && method === 'getBoundingClientRect') return new DOMRect();
          return originals[i].call(this);
        };
      });
      // Both saved UTF-16 positions point inside a pair. Only the first is visible.
      const anchor = area.value.length - line.length + 1;
      const results = { before: measure(anchor), after: measure(anchor), missed: measure(1) };
      // A break with no bounds must resume the search. Leave the actual
      // getClientRects() results untouched for both nonempty lines.
      area.value = '首\n' + '\n'.repeat(40) + '🪶尾';
      area.scrollTop = area.scrollHeight;
      missingBounds = true;
      return { ...results, uncertain: measure(0) };
    } finally {
      methods.forEach((method, i) => { Range.prototype[method] = originals[i]; });
      delete document.caretPositionFromPoint;
      delete area.dataset.offset;
    }
  });
  assert.deepEqual(tail.uncertain.calls, [2, 1]);
  for (const sample of [tail.before, tail.after, tail.missed, tail.uncertain]) {
    assert.equal(sample.result.blank, null);
    assert.deepEqual(sample.splits, []);
  }
  assert.deepEqual(tail.before.result, tail.after.result);
  assert.deepEqual(tail.before.calls, [1, 0]);
  assert.deepEqual(tail.after.calls, [1, 0]);
  assert.ok(tail.missed.calls[0] < 32 && tail.missed.calls[1] <= 16);
  const header = await probe.evaluate(check => {
    const expected = { stage: 'native-header', name: '文末.md' };
    const wrongSurface = check(expected);
    const slot = document.createElement('div');
    slot.className = 'native-source-slot';
    slot.id = 'document-scroll';
    slot.style.height = '300px';
    document.querySelector('textarea').replaceWith(slot);
    const title = document.querySelector('.current-file-name');
    const ready = check(expected);
    const old = check({ ...expected, name: '上一份.txt' });
    title.hidden = true;
    return { wrongSurface, ready, old, hidden: check(expected) };
  });
  assert.ok(header.ready);
  assert.equal(header.wrongSurface, null);
  assert.equal(header.old, null);
  assert.equal(header.hidden, null);
});
