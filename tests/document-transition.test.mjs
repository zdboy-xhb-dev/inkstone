import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const badge = '.document-transition__badge';
const status = '.document-transition[role="status"]';
const initialTime = new Date('2026-01-01T00:00:00Z');

const fixture = `
import React, { useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { DocumentTransition, useDocumentTransition } from '/src/DocumentTransition.tsx';
import { startupSurface } from '/src/startup-surface.ts';
import en from '/shared/locales/app.en.json';
import zh from '/shared/locales/app.zh-CN.json';
import '/src/styles.css';

const h = React.createElement;
const host = document.querySelector('#host');
const root = createRoot(host);
const reads = new Map();
const history = [];
const oldBody = Array.from({ length: 60 }, (_, line) => 'Old body ' + line).join('\\n');
const focus = () => document.activeElement.id;
let lastFeedback = '';
new MutationObserver(() => {
  const text = document.querySelector('.document-transition')?.textContent ?? '';
  if (text && lastFeedback !== text) history.push(text);
  lastFeedback = text;
}).observe(host, { childList: true, subtree: true, characterData: true });
const harness = window.fixture = { history, oldBody };

// Exercise the production presenter with individually controlled host receipts.
const calls = [], failures = [], settled = [];
function hold(method, candidate) {
  const pending = Promise.withResolvers();
  calls.push({ method, candidate, resolve: pending.resolve });
  return pending.promise;
}
const presenter = startupSurface({
  windowReady: (_name, _painted, _loading, candidate) => hold('window_ready', candidate),
  startupCandidate: candidate => hold('startup_candidate', candidate),
}, { generation: 7, requestId: 'request-7', surface: 'web', layout: 11, previewPending: true },
error => failures.push(String(error)));
window.surface = {
  present(stage) {
    const target = document.getElementById('body');
    const pending = presenter.present({ stage, name: 'old.md', target });
    void pending.then(ok => settled.push({ stage, ok }));
  },
  reply(index, status = 'presented', delta = {}, stage) {
    const call = calls[index];
    call.resolve({ key: { ...call.candidate.key, ...delta }, stage: stage ?? call.candidate.stage, status });
  },
  retry: presenter.retry,
  cancel: presenter.cancel,
  snapshot: () => ({ calls: calls.map(({ method, candidate }) => ({ method, ...candidate })), failures, settled,
    body: document.getElementById('body').value, presented: document.documentElement.dataset.inkstonePresented }),
};

function Fixture() {
  const transition = useDocumentTransition();
  const [record, setRecord] = useState({ name: 'old.md', body: oldBody });
  const [locale, setLocale] = useState('zh-CN');
  useLayoutEffect(() => {
    if (record.request) transition.finish(record.request);
  }, [record.request, transition.finish]);

  Object.assign(harness, {
    begin(name, waitForPreparation = false) {
      const request = flushSync(transition.begin);
      if (!request) return false;
      const read = Promise.withResolvers();
      const preparation = waitForPreparation ? Promise.withResolvers() : null;
      const settled = read.promise.then(async body => {
        if (preparation) await preparation.promise;
        if (!transition.isCurrent(request)) return 'stale';
        flushSync(() => setRecord({ name, body, request }));
        return 'committed';
      }).catch(() => {
        flushSync(() => transition.finish(request));
        return 'failed';
      });
      reads.set(name, { request, read, preparation, settled });
      return transition.isPending();
    },
    confirm(name) {
      flushSync(() => transition.waitForBody(reads.get(name).request));
    },
    preview(name, body) {
      const { request } = reads.get(name);
      if (!transition.isCurrent(request)) return false;
      flushSync(() => {
        transition.readable(request);
        setRecord({ name, body });
      });
      return true;
    },
    receiveBytes(name, body = 'New body') {
      harness.confirm(name);
      reads.get(name).read.resolve(body);
    },
    completePreparation(name, error) {
      const { preparation, settled } = reads.get(name);
      if (error) preparation.reject(new Error(error));
      else preparation.resolve();
      return settled;
    },
    resolve(name, body = 'New body') {
      const { read, settled } = reads.get(name);
      read.resolve(body);
      return settled;
    },
    fail(name) {
      const { read, settled } = reads.get(name);
      read.reject(new Error('Read failed'));
      return settled;
    },
    cancel(name) {
      flushSync(() => transition.finish(reads.get(name).request));
      document.querySelector('#dialog').showModal();
      return focus();
    },
    useEnglish: () => flushSync(() => setLocale('en')),
    isPending: transition.isPending,
    unmount: () => root.unmount(),
  });

  return h('section', { className: 'document-transition-anchor', style: { width: 400 } },
    h('h1', null, record.name),
    h('textarea', { id: 'body', rows: 5, value: record.body, readOnly: transition.pending,
      onChange: event => setRecord({ ...record, body: event.target.value }) }),
    h(DocumentTransition, { visible: transition.visible, label: (locale === 'en' ? en : zh).busy['opening-document'] }),
    record.name === 'slow.md' && h('img', { id: 'pending-image', src: '/pending-image.gif', alt: '', width: 1, height: 1 }),
    h('dialog', { id: 'dialog' }, h('button', { id: 'dialog-action', autoFocus: true }, 'Cancel open')));
}

flushSync(() => root.render(h(React.StrictMode, null, h(Fixture))));
`;

test('document open feedback', { timeout: 60_000 }, async t => {
  const outputs = await build({ root, configFile: false, logLevel: 'silent', plugins: [{
    name: 'document-transition-test-harness',
    resolveId(id) { if (id === 'virtual:document-transition') return '\0document-transition'; },
    load(id) { if (id === '\0document-transition') return fixture; },
  }], build: { write: false, rollupOptions: { input: 'virtual:document-transition', output: { entryFileNames: 'harness.js' } } } });
  const assets = new Map(outputs.output.map(item => ['/' + item.fileName, item]));
  const styles = [...assets.keys()].filter(name => name.endsWith('.css')).map(name => `<link rel="stylesheet" href="${name}">`).join('');
  const server = createServer((request, response) => {
    if (request.url === '/') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(`<!doctype html><html lang="zh-CN"><head>${styles}</head><body><div id="host"></div><script type="module" src="/harness.js"></script></body></html>`);
      return;
    }
    const asset = assets.get(request.url);
    if (!asset) { response.writeHead(404).end(); return; }
    response.setHeader('Content-Type', asset.type === 'chunk' ? 'text/javascript' : 'text/css');
    response.end(asset.type === 'chunk' ? asset.code : asset.source);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  t.after(async () => { await browser?.close(); await new Promise(resolve => server.close(resolve)); });
  const executablePath = process.env.INKSTONE_TEST_CHROMIUM;
  const launch = executablePath ? { executablePath } : process.platform === 'win32' && !existsSync(chromium.executablePath()) ? { channel: 'msedge' } : {};
  browser = await chromium.launch({ ...launch, headless: true });

  async function openPage(subtest) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    subtest.after(async () => { await page.close(); assert.deepEqual(errors, []); });
    await page.clock.install({ time: initialTime });
    await page.clock.pauseAt(new Date(initialTime.getTime() + 1000));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    return page;
  }

  await t.test('the first reveal is unique and a late loading receipt cannot present the body', async subtest => {
    const page = await openPage(subtest);
    const snapshot = () => page.evaluate(() => window.surface.snapshot());
    await page.evaluate(() => {
      window.surface.present('loading');
      window.surface.present('body');
      window.surface.reply(0);
    });
    const waiting = await snapshot();
    assert.deepEqual(waiting.calls.map(c => [c.method, c.stage]), [['window_ready', 'loading'], ['startup_candidate', 'body']]);
    assert.deepEqual(waiting.settled, [{ stage: 'loading', ok: false }]);
    assert.equal(waiting.presented, undefined);
    assert.deepEqual(waiting.failures, []);
    await page.evaluate(() => window.surface.reply(1));
    assert.deepEqual((await snapshot()).settled.at(-1), { stage: 'body', ok: true });
    assert.equal((await snapshot()).presented, 'true');
  });

  await t.test('after loading is presented, viewport and layout changes invalidate older body receipts', async subtest => {
    const page = await openPage(subtest);
    const snapshot = () => page.evaluate(() => window.surface.snapshot());
    await page.evaluate(() => { window.surface.present('loading'); window.surface.reply(0); });
    await page.evaluate(() => window.surface.present('body'));
    await page.locator('#body').evaluate(el => { el.scrollTop = 72; el.dispatchEvent(new Event('scroll')); });
    await page.clock.runFor(33);
    await page.locator('#body').evaluate(el => { el.style.width = '350px'; window.dispatchEvent(new Event('resize')); });
    await page.clock.runFor(33);
    const { calls } = await snapshot();
    assert.deepEqual(calls.map(c => c.method), ['window_ready', 'startup_candidate', 'startup_candidate', 'startup_candidate']);
    for (const [i, call] of calls.entries()) {
      assert.equal(call.key.generation, 7);
      assert.equal(call.requestId, 'request-7');
      assert.equal(call.surface, 'web');
      assert.ok(call.rect.width > 0 && call.rect.height > 0);
      if (i) assert.ok(call.key.paint > calls[i - 1].key.paint);
    }
    assert.ok(calls[2].key.viewport > calls[1].key.viewport);
    assert.ok(calls[2].anchor > calls[1].anchor);
    assert.ok(calls[3].key.layout > calls[2].key.layout);
    assert.notEqual(calls[3].rect.width, calls[2].rect.width);
    await page.evaluate(() => { window.surface.reply(2); window.surface.reply(1, 'failed'); });
    assert.deepEqual((await snapshot()).settled, [{ stage: 'loading', ok: true }]);
    assert.deepEqual((await snapshot()).failures, []);
    await page.evaluate(() => window.surface.reply(3));
    assert.deepEqual((await snapshot()).settled.at(-1), { stage: 'body', ok: true });
  });

  await t.test('wrong key, stage and timeout keep the visible page pending until the latest retry succeeds', async subtest => {
    const page = await openPage(subtest);
    const snapshot = () => page.evaluate(() => window.surface.snapshot());
    await page.evaluate(() => { window.surface.present('loading'); window.surface.reply(0); });
    await page.evaluate(() => window.surface.present('body'));
    const first = await snapshot();
    for (const [i, args] of [['presented', { generation: 6 }], ['presented', { viewport: 0 }], ['presented', { layout: 0 }],
      ['presented', { paint: 0 }], ['presented', {}, 'empty'], ['timeout'], ['failed']].entries()) {
      const index = (await snapshot()).calls.length - 1;
      await page.evaluate(([index, ...args]) => window.surface.reply(index, ...args), [index, ...args]);
      if (args[0] === 'timeout') {
        // The first timeout gets one automatic fresh paint. Neither attempt
        // can unlock the body, and the second timeout must still expose Retry.
        const retrying = await snapshot();
        assert.equal(retrying.calls.length, index + 2);
        assert.ok(retrying.calls[index + 1].key.paint > retrying.calls[index].key.paint);
        assert.deepEqual(retrying.settled, [{ stage: 'loading', ok: true }]);
        assert.equal(retrying.body, first.body);
        await page.evaluate(n => window.surface.reply(n, 'timeout'), index + 1);
      }
      const waiting = await snapshot();
      assert.equal(waiting.failures.length, i + 1);
      assert.deepEqual(waiting.settled, [{ stage: 'loading', ok: true }]);
      assert.equal(waiting.presented, 'true');
      assert.equal(waiting.body, first.body);
      await page.evaluate(() => window.surface.retry());
      await page.clock.runFor(17);
      const { calls } = await snapshot();
      assert.equal(calls.length, waiting.calls.length + 1);
      assert.equal(calls.at(-1).method, 'startup_candidate');
      assert.ok(calls.at(-1).key.paint > calls.at(-2).key.paint);
    }
    assert.equal((await snapshot()).calls.length, 10);
    await page.evaluate(() => window.surface.reply(9));
    assert.deepEqual((await snapshot()).settled.at(-1), { stage: 'body', ok: true });
  });

  await t.test('readable preview keeps the edit lock and never reinserts loading during full commit', async subtest => {
    const page = await openPage(subtest);
    const state = await page.evaluate(async () => {
      const h = window.fixture;
      const el = document.querySelector('#body');
      const badge = '.document-transition__badge';
      h.begin('slow.txt');
      h.confirm('slow.txt');
      const waiting = !!document.querySelector(badge);
      h.preview('slow.txt', 'preview');
      const pending = [h.isPending(), el.readOnly, el.value, !!document.querySelector(badge)];
      const inserted = nodes => nodes.some(record => [...record.addedNodes].some(node => node.matches?.(badge) || node.querySelector?.(badge)));
      let transient = false;
      const handoff = new MutationObserver(items => { transient ||= inserted(items); });
      handoff.observe(document.body, { childList: true, subtree: true });
      h.confirm('slow.txt');
      const late = inserted(handoff.takeRecords());
      await h.resolve('slow.txt', 'preview plus full body');
      transient ||= inserted(handoff.takeRecords());
      handoff.disconnect();
      return { waiting, pending, late, transient,
        final: [h.isPending(), el.readOnly, el.value, !!document.querySelector(badge), el === document.querySelector('#body')] };
    });
    assert.deepEqual(state, { waiting: true, pending: [true, true, 'preview', false], late: false, transient: false,
      final: [false, false, 'preview plus full body', false, true] });
  });

  await t.test('an open without waiting defers no artificial progress announcement', async subtest => {
    const page = await openPage(subtest);
    assert.equal(await page.evaluate(() => window.fixture.begin('fast.md')), true);
    await page.clock.runFor(139);
    assert.equal(await page.locator(badge).count(), 0);
    assert.equal(await page.locator('h1').textContent(), 'old.md');
    assert.equal(await page.locator('#body').evaluate(element => element.readOnly), true);
    assert.equal(await page.evaluate(() => window.fixture.resolve('fast.md')), 'committed');
    await page.clock.runFor(1000);
    assert.equal(await page.locator(status).textContent(), '');
    assert.deepEqual(await page.evaluate(() => window.fixture.history), []);
    assert.equal(await page.locator('h1').textContent(), 'fast.md');
  });

  await t.test('slow preparation keeps the old edit context and unlocks at the body commit', async subtest => {
    const page = await openPage(subtest);
    const image = Promise.withResolvers();
    await page.route('**/pending-image.gif', async route => {
      await image.promise;
      await route.abort();
    });
    subtest.after(() => image.resolve());
    const before = await page.locator('#body').evaluate(element => {
      element.focus();
      element.setSelectionRange(2, 7, 'backward');
      element.scrollTop = 61;
      return [element.value, element.selectionStart, element.selectionEnd, element.selectionDirection, element.scrollTop];
    });
    await page.evaluate(() => window.fixture.begin('slow.md', true));
    await page.clock.runFor(80);
    await page.evaluate(() => window.fixture.receiveBytes('slow.md'));
    assert.equal(await page.locator(badge).count(), 1);
    assert.equal(await page.locator(status).textContent(), '正在打开文稿…');
    assert.equal(await page.locator(status).evaluate(element => getComputedStyle(element).pointerEvents), 'none');
    const cdp = await page.context().newCDPSession(page);
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    await cdp.detach();
    const liveRegions = nodes.filter(node => !node.ignored && node.properties?.some(property => property.name === 'live'));
    assert.equal(liveRegions.length, 1);
    assert.equal(liveRegions[0].role.value, 'status');
    const properties = Object.fromEntries(liveRegions[0].properties.map(property => [property.name, property.value.value]));
    assert.equal(properties.live, 'polite');
    assert.equal(properties.atomic, true);
    assert.notEqual(properties.focusable, true);
    assert.match(await page.getByRole('status').ariaSnapshot(), /正在打开文稿…/);
    assert.equal(await page.locator('h1').textContent(), 'old.md');
    assert.deepEqual(await page.locator('#body').evaluate(element => [element.value, element.selectionStart, element.selectionEnd, element.selectionDirection, element.scrollTop]), before);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'body');
    await page.clock.runFor(500);
    assert.equal(await page.evaluate(() => window.fixture.completePreparation('slow.md')), 'committed');
    assert.equal(await page.locator(badge).count(), 0);
    assert.equal(await page.locator('#body').evaluate(element => element.readOnly), false);
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    assert.equal(await page.locator('#body').inputValue(), 'New body!');
    assert.equal(await page.locator('#pending-image').evaluate(element => element.complete), false);
    image.resolve();
    assert.deepEqual(await page.evaluate(() => window.fixture.history), ['正在打开文稿…']);
  });

  await t.test('cancellation hands focus to the dialog and a later read cannot change it', async subtest => {
    const page = await openPage(subtest);
    await page.locator('#body').focus();
    await page.evaluate(() => {
      window.fixture.begin('cancel.md', true);
      window.fixture.receiveBytes('cancel.md');
    });
    await page.clock.runFor(140);
    await page.locator(badge).waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.fixture.cancel('cancel.md')), 'dialog-action');
    assert.equal(await page.locator(badge).count(), 0);
    assert.equal(await page.evaluate(() => window.fixture.completePreparation('cancel.md')), 'stale');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'dialog-action');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'body');
    assert.equal(await page.locator('h1').textContent(), 'old.md');
  });

  await t.test('failed reads clear feedback before and after the body is known', async subtest => {
    const page = await openPage(subtest);
    await page.evaluate(() => window.fixture.begin('early-fail.md'));
    await page.clock.runFor(139);
    assert.equal(await page.evaluate(() => window.fixture.fail('early-fail.md')), 'failed');
    await page.clock.runFor(140);
    assert.deepEqual(await page.evaluate(() => window.fixture.history), []);
    await page.evaluate(() => {
      window.fixture.begin('late-fail.md');
      window.fixture.confirm('late-fail.md');
    });
    await page.locator(badge).waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.fixture.fail('late-fail.md')), 'failed');
    assert.equal(await page.locator(badge).count(), 0);
    assert.equal(await page.locator('h1').textContent(), 'old.md');
    assert.equal(await page.locator('#body').evaluate(element => element.readOnly), false);
  });

  await t.test('failed body preparation keeps the old title, body and edit context', async subtest => {
    const page = await openPage(subtest);
    await page.locator('#body').focus();
    await page.evaluate(() => {
      window.fixture.begin('invalid.md', true);
      window.fixture.receiveBytes('invalid.md');
    });
    await page.clock.runFor(140);
    await page.locator(badge).waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.fixture.completePreparation('invalid.md', 'Preparation failed')), 'failed');
    assert.equal(await page.locator(badge).count(), 0);
    assert.equal(await page.locator('h1').textContent(), 'old.md');
    assert.equal(await page.locator('#body').inputValue(), await page.evaluate(() => window.fixture.oldBody));
    assert.equal(await page.locator('#body').evaluate(element => element.readOnly), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'body');
  });

  await t.test('rapid replacements ignore stale progress, successes and failures', async subtest => {
    const page = await openPage(subtest);
    await page.evaluate(() => window.fixture.begin('first.md'));
    await page.clock.runFor(100);
    await page.evaluate(() => window.fixture.begin('second.md'));
    await page.evaluate(() => window.fixture.confirm('first.md'));
    assert.equal(await page.locator(badge).count(), 0);
    assert.equal(await page.evaluate(() => window.fixture.resolve('first.md')), 'stale');
    await page.evaluate(() => window.fixture.confirm('second.md'));
    await page.locator(badge).waitFor({ state: 'visible' });
    await page.evaluate(() => window.fixture.begin('third.md'));
    assert.equal(await page.locator(badge).count(), 0);
    await page.evaluate(() => window.fixture.confirm('third.md'));
    await page.locator(badge).waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.fixture.fail('second.md')), 'failed');
    assert.equal(await page.locator(badge).count(), 1);
    assert.equal(await page.evaluate(() => window.fixture.resolve('third.md', 'Latest body')), 'committed');
    assert.equal(await page.locator('h1').textContent(), 'third.md');
    assert.equal(await page.locator('#body').inputValue(), 'Latest body');
    assert.equal(await page.locator(badge).count(), 0);
  });

  await t.test('unmount invalidates delayed reads and captured callbacks', async subtest => {
    const page = await openPage(subtest);
    await page.evaluate(() => window.fixture.begin('unmount.md'));
    await page.clock.runFor(80);
    await page.evaluate(() => window.fixture.unmount());
    assert.equal(await page.evaluate(() => window.fixture.isPending()), false);
    assert.equal(await page.evaluate(() => window.fixture.begin('after-unmount.md')), false);
    await page.clock.runFor(500);
    assert.equal(await page.evaluate(() => window.fixture.resolve('unmount.md')), 'stale');
    assert.equal(await page.locator(status).count(), 0);
  });

  await t.test('the dark palette and English label work with a static reduced-motion indicator', async subtest => {
    const page = await openPage(subtest);
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
      window.fixture.useEnglish();
      window.fixture.begin('english.md');
      window.fixture.confirm('english.md');
    });
    await page.clock.runFor(140);
    await page.locator(badge).waitFor({ state: 'visible' });
    assert.equal(await page.locator(status).textContent(), 'Opening document…');
    assert.equal(await page.locator(badge).evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(39, 44, 41)');
    const indicator = page.locator('.document-transition__indicator');
    assert.equal(await indicator.evaluate(element => getComputedStyle(element).animationName), 'document-transition-spin');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.deepEqual(await indicator.evaluate(element => {
      const style = getComputedStyle(element);
      return [style.animationName, style.borderTopColor, style.borderBottomColor];
    }), ['none', 'rgb(114, 220, 195)', 'rgb(114, 220, 195)']);
  });
});
