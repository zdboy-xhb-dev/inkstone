import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';
import { watchBody, watchHandoff } from './startup-functional-dom.mjs';

// Synthetic positives for the DOM observer. These samples make no claim about
// screen capture, IPC, the application, or desktop keyboard routing.
test('DOM handoff observer detects transient loss even when final text and geometry match', { timeout: 30000 }, async t => {
  const executablePath = process.env.INKSTONE_TEST_BROWSER || process.env.INKSTONE_TEST_CHROMIUM;
  const launch = executablePath ? { executablePath }
    : process.platform === 'win32' && !existsSync(chromium.executablePath()) ? { channel: 'msedge' } : {};
  const browser = await chromium.launch({ ...launch, headless: true, args: ['--disable-background-networking', '--disable-extensions'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, deviceScaleFactor: 1.5 });
  const body = '甲𠀀 MARKER\n乙\n丙\n丁\n';
  const start = async () => {
    await page.setContent(`<header class="document-header"><span class="current-file-name">fixture.txt</span></header>
      <div data-preview-view-start="500"><textarea class="document-preview-text" readonly rows="4" cols="32" style="font:16px/24px monospace">${body}</textarea></div>
      <div class="document-scroll-rail">rail</div><footer class="status-bar">status</footer>`);
    return watchHandoff(page, 'fixture.txt', 'MARKER');
  };
  await t.test('an unchanged visible line survives a different local offset and writable upgrade', async () => {
    const finish = await start();
    await page.locator('textarea').evaluate(el => {
      el.dataset.offset = '498';
      el.value = `先\n${el.value}后\n`;
      el.className = 'paged-text-editor';
      el.readOnly = false;
      el.scrollTop = 24;
    });
    const result = await finish();
    assert.equal(result.layout.anchor, 500);
  });
  await t.test('identical markers cannot conceal one stale page at a new global offset', async () => {
    await page.setContent(`<textarea readonly data-offset="0">${body}</textarea>`);
    const next = body.replace('乙', '晚');
    const finish = await watchBody(page, { selector: 'textarea', source: body + next, documents: [{ marker: 'MARKER' }] });
    await page.locator('textarea').evaluate(async (el, next) => {
      el.dataset.offset = String(el.value.length);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      el.value = next;
    }, next);
    assert.equal(await page.locator('textarea').inputValue(), next);
    await assert.rejects(finish, /incorrect read-only segment/);
  });
  for (const [kind, expected] of [['empty', /editor empty/], ['hide', /editor hidden/], ['chrome', /chrome hidden/],
    ['replace', /editor replaced/], ['move', /first glyph moved/], ['detach', /editor detached/],
    ['clear', /value cleared/], ['ring', /unexpected loading or rail/], ['wrong', /wrong or stale body/]]) {
    await t.test(kind, async () => {
      const finish = await start();
      await page.locator('textarea').evaluate(async (el, kind) => {
        const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const header = document.querySelector('.document-header');
        const original = el.value;
        await nextFrame();
        if (kind === 'detach') { const host = el.parentElement; el.remove(); host.append(el); }
        if (kind === 'clear') { el.value = ''; el.value = original; }
        if (kind === 'ring') { const ring = document.createElement('i'); ring.className = 'document-transition__badge'; header.append(ring); ring.remove(); }
        if (kind === 'replace') { const other = el.cloneNode(true); el.replaceWith(other); await nextFrame(); other.replaceWith(el); }
        if (kind === 'empty') el.value = '';
        if (kind === 'hide') el.parentElement.style.opacity = '0';
        if (kind === 'chrome') header.style.visibility = 'hidden';
        if (kind === 'move') el.style.transform = 'translateY(1px)';
        if (kind === 'wrong') el.value = 'wrong page';
        await nextFrame();
        el.value = original;
        el.style.transform = '';
        el.parentElement.style.opacity = '';
        header.style.visibility = '';
      }, kind);
      assert.equal(await page.locator('textarea').inputValue(), body);
      await assert.rejects(finish, expected);
    });
  }
});
