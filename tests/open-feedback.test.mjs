import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import react from '@vitejs/plugin-react';
import { watchBody, watchHandoff } from './startup-functional-dom.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-open-feedback-'));
const defaults = JSON.parse(await fs.readFile(path.join(root, 'shared/preferences.json'), 'utf8'));
const records = [
  { path: 'C:/墨页/第一篇.md', name: '第一篇.md', markdown: '# 第一篇\n\n第一份旧正文\n', revision: 'first-v1', encoding: 'utf8' },
  { path: 'C:/墨页/第二篇.md', name: '第二篇.md', markdown: '# 第二篇\n\n第二份目标正文\n', revision: 'second-v1', encoding: 'utf8' },
  { path: 'C:/墨页/第三篇.md', name: '第三篇.md', markdown: '# 第三篇\n\n第三份目标正文\n', revision: 'third-v1', encoding: 'utf8' },
];

function installMock({ defaults, records, blankDraft = false, coldSegment = false }) {
  let menu = () => {};
  let active = records[0];
  let confirmation = 'discard';
  let confirmationDelay = 0;
  const holds = new Map();
  const witnesses = new Map();
  const calls = { reads: 0, pickers: 0, drafts: 0 };
  const tree = () => ({ root: 'C:/墨页', tree: records.map(({ name, path }) => ({ name, path, relativePath: name, kind: 'file' })), document: active });
  const recordFor = path => records.find(record => record.path === path);
  const waitFor = (key, settle) => { holds.set(key, settle); };
  window.openingFeedback = {
    calls,
    menu: action => menu(action),
    holds: () => [...holds.keys()],
    confirmBody(path) {
      const record = recordFor(path);
      if (record?.markdown.trim()) witnesses.get(path)?.(record.name);
    },
    setBody(path, markdown) { recordFor(path).markdown = markdown; },
    release(key, value = 'ok') {
      const settle = holds.get(key);
      if (!settle) throw new Error(`No held read for ${key}`);
      holds.delete(key);
      witnesses.delete(key);
      settle(value);
    },
    setConfirmation: value => { confirmation = value; },
    delayConfirmation: milliseconds => { confirmationDelay = milliseconds; },
  };
  window.inkstone = {
    getOpenRequests: async () => [],
    openRequestedFile: async () => active,
    dismissOpenRequest: async () => {},
    onOpenRequestsChanged: () => () => {},
    getWorkspace: async () => tree(),
    getWorkspaceTree: async () => tree(),
    getPreferences: async () => ({ ...defaults, uiLanguage: 'zh-CN', saveOnSwitch: false, autoSave: false, theme: 'paper' }),
    getSystemUiLanguage: async () => 'zh-CN',
    savePreferences: async patch => ({ ...defaults, ...patch }),
    resetPreferences: async () => defaults,
    syncMenuState: () => {},
    openRecentFile: async path => recordFor(path) || active,
    revealFile: async () => {},
    writeClipboard: async () => {},
    readClipboard: async () => '',
    getReference: async () => '',
    resolveImage: async ({ src }) => src.startsWith('data:') ? src : null,
    chooseWorkspace: async () => tree(),
    refreshWorkspace: async () => tree(),
    openFile: onRead => new Promise((resolve, reject) => {
      calls.pickers++;
      waitFor('picker', value => {
        if (value === 'cancel') return resolve(null);
        if (value === 'reject') return reject(new Error('Picker read failed'));
        const record = recordFor(value) || records[1];
        active = record;
        onRead?.();
        resolve(record);
      });
    }),
    readFile: (path, _encoding, onBody) => new Promise((resolve, reject) => {
      witnesses.set(path, onBody);
      calls.reads++;
      waitFor(path, value => value === 'reject' ? reject(new Error('Read failed')) : resolve(recordFor(path)));
    }),
    listDocumentSiblings: async current => ({ directory: 'C:/墨页', items: records.filter(record => record.path !== current).map(({ name, path }) => ({ name, path, relativePath: name, kind: 'file' })), truncated: false }),
    openSiblingDocument: (currentPath, path, onBody) => new Promise((resolve, reject) => {
      witnesses.set(path, onBody);
      calls.reads++;
      waitFor(path, value => {
        if (value === 'reject') return reject(new Error('Read failed'));
        active = recordFor(path);
        resolve(active);
      });
    }),
    saveFile: async input => {
      active = { ...active, markdown: input.markdown };
      return active;
    },
    createFile: async ({ name, markdown }) => {
      active = { name, path: `C:/墨页/${name}`, markdown, revision: 'created', encoding: 'utf8' };
      records.push(active);
      return { document: active, workspace: tree() };
    },
    exportFile: async input => ({ path: `C:/墨页/output.${input.format}` }),
    confirmUnsaved: async () => {
      if (confirmationDelay) {
        const wait = confirmationDelay;
        confirmationDelay = 0;
        await new Promise(resolve => setTimeout(resolve, wait));
      }
      return confirmation;
    },
    pickImage: async () => null,
    setDirty: () => {},
    onMenuAction: listener => { menu = listener; return () => {}; },
    finishClose: () => {},
  };
  if (coldSegment) {
    const identity = { sessionId: 'cold', sourceVersion: 'v1' };
    // The no-BOM fixture ends in one GB18030 double-byte character. Both
    // blocks before that suffix are ASCII with LF only.
    const head = active.bom ? 65533 : 65536;
    const first = { ...identity, ...active, text: active.markdown.slice(0, head), encodingGuessed: false,
      totalBytes: active.markdown.length + (active.bom ? 3 : 1), headBytes: 65536, textVerified: true, bom: active.bom, encoding: 'utf8' };
    delete first.invariantAscii;
    delete first.markdown;
    const offer = async ({ key, stage }) => ({ key, stage, status: 'presented' });
    Object.assign(window.inkstone, {
      getStartupState: async () => ({
        preferences: await window.inkstone.getPreferences(), workspace: { root: tree().root }, theme: 'light',
        requests: [{ id: 'cold', path: active.path, name: active.name, previewEligible: coldSegment === 'early' }],
        startupPreview: coldSegment === 'early' ? first : undefined,
        startupFlow: { requestId: 'cold', generation: 1, layout: 1, surface: 'web', previewPending: coldSegment !== 'early' },
      }),
      readDocumentPreview: async () => first,
      openRequestedFile: (id, progress, receive) => {
        calls.reads++;
        if (id !== 'cold') throw new Error('wrong activation');
        progress(active.name);
        const send = () => receive({ ...identity, start: head, end: head + 65536, text: active.markdown.slice(head, head + 65536) });
        if (coldSegment === 'early') send();
        else waitFor('segment', send);
        return new Promise(resolve => waitFor('full', () => resolve(active)));
      },
      windowReady: (_name, _painted, _loading, candidate) => offer(candidate),
      startupCandidate: offer,
    });
  }
  if (blankDraft) {
    const key = `inkstone:draft:v1:${active.path}`;
    localStorage.setItem(key, JSON.stringify({ markdown: 'prior draft', baseRevision: active.revision }));
    const stages = [];
    let allow = false;
    const offer = async ({ key, stage }) => {
      stages.push({ key, stage, occluded: !!document.querySelector('dialog[open]') });
      return { key, stage, status: stage === 'body' && !allow ? 'failed' : 'presented' };
    };
    window.draftTest = { key, stages, allow: () => { allow = true; } };
    Object.assign(window.inkstone, {
      getStartupState: async () => ({
        preferences: await window.inkstone.getPreferences(), workspace: { root: tree().root }, theme: 'light',
        requests: [{ id: 'blank', path: active.path, name: active.name, previewEligible: false }],
        startupFlow: { requestId: 'blank', generation: 1, layout: 1, surface: 'web', previewPending: false },
      }),
      windowReady: (_name, _painted, _loading, candidate) => offer(candidate),
      startupCandidate: offer,
    });
  }
}

test('document open receipt and confirmed-body loading stay independent', { timeout: 90_000 }, async t => {
  const config = {
    root, configFile: false, base: './', cacheDir: path.join(temporary, 'vite'),
    logLevel: 'error', build: { outDir: path.join(temporary, 'dist'), target: 'es2022' },
    plugins: [react()],
  };
  await build(config);
  const server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } });
  const url = `http://127.0.0.1:${server.httpServer.address().port}/`;
  const executablePath = process.env.INKSTONE_TEST_BROWSER;
  const launch = executablePath ? { executablePath }
    : process.platform === 'win32' && !existsSync(chromium.executablePath()) ? { channel: 'msedge' } : {};
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.close();
    await fs.rm(temporary, { recursive: true, force: true });
  });
  browser = await chromium.launch({ ...launch, headless: true });

  async function openPage(reducedMotion = false) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.stack || error.message));
    await page.addInitScript(() => { try { localStorage.clear(); } catch { /* Storage may be unavailable in an isolated run. */ } });
    if (reducedMotion) await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(installMock, { defaults, records });
    await page.goto(url);
    await page.waitForFunction(() => document.querySelectorAll('.file-row').length === 2 &&
      !document.querySelector('.open-button')?.disabled &&
      document.querySelector('.paper-column:not([hidden]) .tiptap')?.getAttribute('contenteditable') === 'true');
    return { page, errors };
  }

  const { page, errors } = await openPage();
  const title = page.locator('.current-file-name');
  const rich = page.locator('.paper-column:not([hidden]) .tiptap');
  const row = name => page.locator('.file-row').filter({ hasText: name });
  const waitForBody = name => page.waitForFunction(expected => document.querySelector('.current-file-name')?.textContent === expected &&
    document.querySelector('.paper-column:not([hidden]) .tiptap')?.getAttribute('contenteditable') === 'true', name);

  await t.test('a clicked row shows a visual receipt under 50 ms without a live announcement', async () => {
    const sample = await page.evaluate(async name => {
      const button = [...document.querySelectorAll('.file-row')].find(node => node.textContent?.includes(name));
      if (!button) throw new Error(`Missing row ${name}`);
      const live = document.querySelector('.document-transition[role="status"]');
      const started = performance.now();
      let received = null;
      let badgeAt = null;
      let announcedAtReceipt = false;
      let colorAtReceipt = null;
      const read = () => {
        if (received === null && button.classList.contains('is-open-pending')) {
          received = performance.now() - started;
          announcedAtReceipt = Boolean(live?.textContent);
          colorAtReceipt = getComputedStyle(button).backgroundColor;
        }
        if (badgeAt === null && document.querySelector('.document-transition__badge')) badgeAt = performance.now() - started;
      };
      const observer = new MutationObserver(read);
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      button.click();
      read();
      await new Promise(resolve => setTimeout(resolve, 80));
      const early = {
        pending: button.classList.contains('is-open-pending'),
        badge: Boolean(document.querySelector('.document-transition__badge')),
        live: live?.textContent ?? '',
        title: document.querySelector('.current-file-name')?.textContent,
      };
      const confirmedAt = performance.now() - started;
      window.openingFeedback.confirmBody('C:/墨页/第二篇.md');
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      read();
      observer.disconnect();
      return { received, announcedAtReceipt, colorAtReceipt, badgeAt, confirmedAt, early, lateTitle: document.querySelector('.current-file-name')?.textContent };
    }, '第二篇.md');
    assert.ok(sample.received !== null && sample.received < 50, JSON.stringify(sample));
    assert.equal(sample.announcedAtReceipt, false);
    assert.equal(sample.early.pending, true);
    assert.equal(sample.early.badge, false);
    assert.equal(sample.early.live, '');
    assert.equal(sample.early.title, '第一篇.md');
    assert.ok(sample.badgeAt !== null && sample.badgeAt >= sample.confirmedAt && sample.badgeAt - sample.confirmedAt < 80, JSON.stringify(sample));
    assert.equal(sample.lateTitle, '第一篇.md');
    const rowReceipt = await page.locator('.file-row.is-open-pending').evaluate(element => {
      const dot = getComputedStyle(element, '::after');
      return { width: dot.width, height: dot.height, color: dot.backgroundColor, background: getComputedStyle(element).backgroundColor, animation: dot.animationName };
    });
    assert.deepEqual([rowReceipt.width, rowReceipt.height], ['7px', '7px']);
    assert.notEqual(rowReceipt.color, 'rgba(0, 0, 0, 0)');
    assert.notEqual(rowReceipt.background, 'rgba(0, 0, 0, 0)');
    assert.equal(sample.colorAtReceipt, rowReceipt.background);
    assert.equal(rowReceipt.animation, 'none');
    await page.evaluate(() => window.openingFeedback.release('C:/墨页/第二篇.md'));
    await waitForBody('第二篇.md');
    await page.waitForFunction(() => !document.querySelector('.file-row.is-open-pending') && !document.querySelector('.document-transition__badge'));
    assert.equal(await rich.getAttribute('contenteditable'), 'true');
    await rich.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' 可立即接收输入');
    assert.match(await rich.textContent(), /可立即接收输入/);
  });

  await t.test('the same workspace path only focuses the existing dirty buffer', async () => {
    const before = await page.evaluate(() => window.openingFeedback.calls.reads);
    await page.locator('[data-file-scope="workspace"]').click();
    await page.locator('.file-row[aria-current="page"]').evaluate(button => button.click());
    await page.waitForFunction(() => document.activeElement?.classList.contains('tiptap'));
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => window.openingFeedback.calls.reads), before);
    assert.equal(await page.locator('.file-row.is-open-pending').count(), 0);
    assert.equal(await page.locator('.document-transition__badge').count(), 0);
    assert.equal(await title.textContent(), '第二篇.md');
    assert.match(await rich.textContent(), /可立即接收输入/);
    await page.locator('[data-file-scope="directory"]').click();
  });

  await t.test('the open control shows a receipt while the native picker is pending and keeps the body editable', async () => {
    const sample = await page.evaluate(async () => {
      const button = document.querySelector('.open-button');
      const started = performance.now();
      let received = null;
      const observer = new MutationObserver(() => {
        if (received === null && button.classList.contains('is-open-pending')) received = performance.now() - started;
      });
      observer.observe(button, { attributes: true, attributeFilter: ['class'] });
      button.click();
      await new Promise(resolve => setTimeout(resolve, 80));
      observer.disconnect();
      return {
        received,
        pending: button.classList.contains('is-open-pending'),
        badge: Boolean(document.querySelector('.document-transition__badge')),
        live: document.querySelector('.document-transition[role="status"]')?.textContent ?? '',
        editable: document.querySelector('.paper-column:not([hidden]) .tiptap')?.getAttribute('contenteditable'),
      };
    });
    assert.ok(sample.received !== null && sample.received < 50, JSON.stringify(sample));
    assert.equal(sample.pending, true);
    assert.equal(sample.badge, false);
    assert.equal(sample.live, '');
    assert.equal(sample.editable, 'true');
    const buttonReceipt = await page.locator('.open-button.is-open-pending').evaluate(element => {
      const dot = getComputedStyle(element, '::after');
      return { width: dot.width, height: dot.height, color: dot.backgroundColor, opacity: getComputedStyle(element).opacity, animation: dot.animationName };
    });
    assert.deepEqual([buttonReceipt.width, buttonReceipt.height], ['6px', '6px']);
    assert.notEqual(buttonReceipt.color, 'rgba(0, 0, 0, 0)');
    assert.equal(buttonReceipt.opacity, '1');
    assert.equal(buttonReceipt.animation, 'none');
    await page.evaluate(() => window.openingFeedback.release('picker', 'cancel'));
    await page.waitForFunction(() => !document.querySelector('.open-button.is-open-pending'));
    assert.equal(await title.textContent(), '第二篇.md');
    assert.match(await rich.textContent(), /可立即接收输入/);
  });

  await t.test('a programmatic menu open has no control receipt and does not lock the body', async () => {
    await page.evaluate(() => window.openingFeedback.menu('open'));
    await page.waitForFunction(() => window.openingFeedback.calls.pickers === 2);
    await page.waitForTimeout(80);
    assert.equal(await page.locator('.open-button.is-open-pending').count(), 0);
    assert.equal(await page.locator('.document-transition__badge').count(), 0);
    assert.equal(await rich.getAttribute('contenteditable'), 'true');
    await page.evaluate(() => window.openingFeedback.release('picker', 'cancel'));
    await page.waitForFunction(() => window.openingFeedback.calls.pickers === 2 && !document.querySelector('.open-button').disabled);
    assert.equal(await title.textContent(), '第二篇.md');
  });

  await t.test('a selected picker file commits and clears the receipt', async () => {
    await page.locator('.open-button').click();
    await page.waitForFunction(() => document.querySelector('.open-button.is-open-pending'));
    await page.evaluate(() => window.openingFeedback.release('picker', 'C:/墨页/第三篇.md'));
    await waitForBody('第三篇.md');
    await page.waitForFunction(() => !document.querySelector('.open-button.is-open-pending') && !document.querySelector('.document-transition__badge'));
    assert.equal(await rich.getAttribute('contenteditable'), 'true');
  });

  await t.test('an unsaved cancellation clears the receipt without reading the target', async () => {
    await rich.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' 未保存修改');
    const reads = await page.evaluate(() => window.openingFeedback.calls.reads);
    await page.evaluate(() => {
      window.openingFeedback.setConfirmation('cancel');
      window.openingFeedback.delayConfirmation(180);
    });
    await row('第一篇.md').evaluate(button => button.click());
    await page.waitForFunction(() => document.querySelector('.file-row.is-open-pending'));
    await page.waitForTimeout(60);
    assert.equal(await page.locator('.document-transition__badge').count(), 0);
    assert.equal(await title.textContent(), '第三篇.md');
    assert.equal(await rich.evaluate(editor => document.activeElement === editor), true);
    await page.waitForFunction(() => !document.querySelector('.file-row.is-open-pending'));
    assert.equal(await page.evaluate(() => window.openingFeedback.calls.reads), reads);
    assert.equal(await title.textContent(), '第三篇.md');
    assert.match(await rich.textContent(), /未保存修改/);
    assert.equal(await rich.getAttribute('contenteditable'), 'true');
    await page.evaluate(() => window.openingFeedback.setConfirmation('discard'));
  });

  await t.test('Escape cancels a held read, clears the receipt and restores editor focus', async () => {
    await rich.focus();
    await row('第一篇.md').evaluate(button => button.click());
    await page.waitForFunction(() => document.querySelector('.file-row.is-open-pending'));
    await page.evaluate(() => window.openingFeedback.confirmBody('C:/墨页/第一篇.md'));
    await page.waitForFunction(() => document.querySelector('.document-transition__badge'));
    await page.keyboard.press('Escape');
    await waitForBody('第三篇.md');
    await page.waitForFunction(() => !document.querySelector('.file-row.is-open-pending') && !document.querySelector('.document-transition__badge'));
    assert.equal(await title.textContent(), '第三篇.md');
    // Focus restoration is scheduled on the next animation frame.
    await page.waitForFunction(() => document.activeElement?.matches('.tiptap'), null, { timeout: 2000 });
    assert.equal(await rich.evaluate(editor => document.activeElement === editor), true);
    await page.evaluate(() => window.openingFeedback.release('C:/墨页/第一篇.md'));
  });

  await t.test('late read and progress after a fast switch cannot flash a stale document or unlock the wrong editor', async () => {
    const fresh = await openPage();
    try {
      const { page } = fresh;
      const finish = await watchBody(page, { selector: '.paper-column:not([hidden]) .tiptap', title: '.current-file-name',
        chrome: ['.document-header', '.status-bar'], documents: [
          { name: '第一篇.md', marker: '第一份旧正文' }, { name: '第三篇.md', marker: '第三份目标正文' },
        ] });
      const click = name => page.locator('.file-row').filter({ hasText: name }).evaluate(el => el.click());
      const [, stale, winner] = records.map(record => record.path);
      await click('第二篇.md');
      await page.waitForFunction(path => window.openingFeedback.holds().includes(path), stale);
      await page.keyboard.press('Escape');
      await page.locator('.open-button:enabled').waitFor();
      await click('第三篇.md');
      await page.waitForFunction(path => window.openingFeedback.holds().includes(path), winner);
      await page.evaluate(path => window.openingFeedback.confirmBody(path), stale);
      assert.equal(await page.locator('.document-transition__badge').count(), 0);
      assert.equal(await page.locator('.paper-column:not([hidden]) .tiptap').getAttribute('contenteditable'), 'false');
      await page.evaluate(path => window.openingFeedback.release(path), winner);
      await page.waitForFunction(() => document.querySelector('.current-file-name')?.textContent === '第三篇.md' &&
        document.querySelector('.paper-column:not([hidden]) .tiptap')?.isContentEditable);
      await page.evaluate(path => window.openingFeedback.release(path), stale);
      await finish();
      assert.equal(await page.locator('.document-transition__badge').count(), 0);
      assert.equal(await page.locator('.file-row.is-open-pending').count(), 0);
      assert.deepEqual(fresh.errors, []);
    } finally { await fresh.page.close(); }
  });

  await t.test('a failed read clears the receipt and keeps the old body', async () => {
    await row('第一篇.md').evaluate(button => button.click());
    await page.waitForFunction(() => document.querySelector('.file-row.is-open-pending'));
    await page.evaluate(() => window.openingFeedback.release('C:/墨页/第一篇.md', 'reject'));
    await page.locator('.toast-error[role="alert"]').waitFor();
    await page.waitForFunction(() => !document.querySelector('.file-row.is-open-pending') && !document.querySelector('.document-transition__badge'));
    assert.equal(await title.textContent(), '第三篇.md');
    assert.match(await rich.textContent(), /第三份目标正文/);
    assert.equal(await rich.getAttribute('contenteditable'), 'true');
  });
  await t.test('empty and whitespace-only targets stay free of a loading ring', async () => {
    for (const [name, text] of [['第一篇.md', ''], ['第二篇.md', " \n\t\u3000"]]) {
      const target = `C:/墨页/${name}`;
      await page.evaluate(({ target, text }) => window.openingFeedback.setBody(target, text), { target, text });
      const finish = await watchBody(page, { forbidden: '.document-transition__badge', chrome: ['.document-header', '.status-bar'] });
      await row(name).evaluate(button => button.click());
      await page.waitForFunction(target => window.openingFeedback.holds().includes(target), target);
      await page.evaluate(target => window.openingFeedback.confirmBody(target), target);
      assert.equal(await page.locator('.document-transition__badge').count(), 0);
      await page.evaluate(target => window.openingFeedback.release(target), target);
      await waitForBody(name);
      assert.equal(await page.locator('.document-transition__badge').count(), 0);
      assert.equal(await page.locator('.document-scroll-rail').count(), 0);
      await finish();
    }
  });
  assert.deepEqual(errors, []);

  for (const timing of ['early', 'late', 'legacy']) await t.test(`cold TXT ${timing} suffix stays readable through a held full reply`, async child => {
    const attempt = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    child.after(() => attempt.close());
    const name = 'cold.txt';
    const marker = 'COLD-SECOND';
    const before = 'COLD-FIRST\n' + 'a short row\n'.repeat(7200);
    const legacy = timing === 'legacy';
    const text = before + marker + '\n' + 'rest of text\n'.repeat(96_000) + (legacy ? '中' : 'COLD-END');
    await attempt.addInitScript(installMock, { defaults, coldSegment: legacy ? 'early' : timing, records: [
      { name, path: 'C:/墨页/cold.txt', markdown: text, revision: 'disk', bom: !legacy, encoding: legacy ? 'gb18030' : 'utf8', format: 'txt',
        invariantAscii: legacy ? { sessionId: 'cold', sourceVersion: 'v1', units: 131072 } : undefined },
    ] });
    await attempt.goto(url);
    const area = attempt.locator('textarea.source-editor');
    await attempt.waitForFunction(() => document.documentElement.dataset.inkstonePresented === 'true' &&
      document.querySelector('textarea.document-preview-text[readonly]'), null, { timeout: 5000 });
    assert.equal((await area.inputValue()) === text.slice(0, legacy ? 65536 : 65533), true);
    assert.equal(await attempt.locator('.document-transition__badge').count(), 0);
    if (timing === 'early') {
      assert.equal(await attempt.locator('.document-scroll-rail').getAttribute('aria-label'), '滚动文稿');
      const top = await area.evaluate(el => { el.focus(); el.scrollTop = 420; return el.scrollTop; });
      assert.ok(top > 0);
      await attempt.keyboard.type('UNSAVED PREVIEW TEXT');
      assert.deepEqual(await area.evaluate(async el => {
        const seen = new Set();
        for (let i = 0; i < 18; i++) {
          await new Promise(requestAnimationFrame);
          seen.add(el.scrollTop);
        }
        return [...seen];
      }), [top]);
      assert.deepEqual(await area.evaluate(el => [{ key: ' ' }, { key: ' ', isComposing: true }, { key: 'PageDown' }].map(options =>
        el.dispatchEvent(new KeyboardEvent('keydown', { ...options, bubbles: true, cancelable: true })))), [false, true, true]);
      assert.equal((await area.inputValue()) === text.slice(0, 65533), true);
    }
    if (timing === 'late') await attempt.evaluate(() => window.openingFeedback.release('segment'));
    await area.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await attempt.waitForFunction(marker => document.querySelector('textarea.source-editor').value.includes(marker), marker, { timeout: 5000 });
    assert.equal((await area.inputValue()) === text.slice(0, 119000), true);
    assert.equal(await area.isEditable(), false);
    await area.evaluate((el, at) => {
      el.setSelectionRange(at, at + 11, 'backward');
      const style = getComputedStyle(el);
      el.scrollTop = parseFloat(style.paddingTop) + (el.value.slice(0, at).split('\n').length - 1) * parseFloat(style.lineHeight);
    }, before.length);
    const finish = await watchHandoff(attempt, name, marker);
    await attempt.evaluate(() => window.openingFeedback.release('full'));
    await attempt.locator('textarea.paged-text-editor:not([readonly])').waitFor({ timeout: 6000 });
    const result = await finish();
    assert.equal(result.layout.anchor, before.length);
    assert.deepEqual(result.forbiddenSeen, { inserted: 0, atAnimationFrame: 0 });
    assert.deepEqual(await area.evaluate(el => [el.selectionStart, el.selectionEnd, el.selectionDirection]),
      [before.length, before.length + marker.length, 'backward']);
    assert.equal(await attempt.evaluate(() => window.openingFeedback.calls.reads), 1);
    if (timing === 'early') {
      await area.press('Space');
      assert.equal((await area.inputValue()).slice(before.length, before.length + 2), ' \n');
    }
  });

  for (const mismatch of [{ sessionId: 'previous' }, { sourceVersion: 'v0' }, { units: 65535 }]) {
    await t.test(`ASCII preview rejects incompatible ${Object.keys(mismatch)[0]} evidence`, async child => {
      const attempt = await browser.newPage({ viewport: { width: 1280, height: 880 } });
      child.after(() => attempt.close());
      const markdown = 'a short row\n'.repeat(96_000) + '中';
      await attempt.addInitScript(installMock, { defaults, coldSegment: 'early', records: [
        { name: 'cold.txt', path: 'C:/墨页/cold.txt', markdown, revision: 'disk', bom: false, encoding: 'gb18030', format: 'txt',
          invariantAscii: { sessionId: 'cold', sourceVersion: 'v1', units: 131072, ...mismatch } },
      ] });
      await attempt.goto(url);
      const area = attempt.locator('textarea.source-editor');
      await attempt.waitForFunction(() => document.documentElement.dataset.inkstonePresented === 'true' &&
        document.querySelector('textarea.document-preview-text[readonly]'), null, { timeout: 5000 });
      await area.evaluate(el => { el.setSelectionRange(200, 213, 'backward'); el.scrollTop = 420; });
      await attempt.evaluate(() => window.openingFeedback.release('full'));
      await attempt.locator('.toast-error[role="alert"]', { hasText: '文件已变化' }).waitFor({ timeout: 5000 });
      await attempt.locator('textarea.paged-text-editor:not([readonly])').waitFor({ timeout: 5000 });
      assert.equal(Number(await area.getAttribute('data-total-length')), markdown.length);
      assert.equal(await area.evaluate(el => el.scrollTop), 0);
      assert.deepEqual(await area.evaluate(el => [el.selectionStart, el.selectionEnd]), [0, 0]);
      await area.press('x');
      assert.equal((await area.inputValue()).slice(0, 256), `x${markdown.slice(0, 255)}`);
    });
  }

  await t.test('a draft over a blank initial viewport neither covers retry nor unlocks editing before a decision', async child => {
    const attempt = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    child.after(() => attempt.close());
    const disk = '\n'.repeat(200) + 'A';
    await attempt.addInitScript(installMock, { defaults, blankDraft: true, records: [
      { name: 'blank.txt', path: 'C:/墨页/blank.txt', markdown: disk, revision: 'disk', encoding: 'utf8', format: 'txt' },
    ] });
    await attempt.goto(url);
    await attempt.waitForFunction(() => window.draftTest.stages.some(item => item.stage === 'recovery'), null, { timeout: 6000 });
    const area = attempt.locator('textarea.source-editor');
    const dialog = attempt.locator('dialog[open]');
    assert.equal(await area.inputValue(), disk);
    assert.equal(await area.isEditable(), false);
    assert.equal(await dialog.count(), 0);
    assert.equal(await attempt.evaluate(() => JSON.parse(localStorage.getItem(window.draftTest.key)).markdown), 'prior draft');
    await attempt.evaluate(() => window.draftTest.allow());
    await attempt.locator('.startup-presentation-failed button').click({ timeout: 3000 });
    await dialog.waitFor({ timeout: 5000 });
    const stages = await attempt.evaluate(() => window.draftTest.stages);
    assert.equal(stages.every(item => !item.occluded), true);
    assert.equal(stages.at(-1).stage, 'body');
    assert.equal(await area.isEditable(), false);
    assert.equal(await area.inputValue(), disk);
    await dialog.locator('.modal-actions .secondary-button').click();
    await attempt.waitForFunction(() => document.querySelector('textarea.source-editor:not([readonly])') && !localStorage.getItem(window.draftTest.key), null, { timeout: 5000 });
    assert.equal(await area.inputValue(), disk);
    assert.equal(await attempt.locator('.startup-presentation-failed, dialog[open]').count(), 0);
  });

  await t.test('reduced motion keeps static receipt and slow-read state', async () => {
    const reduced = await openPage(true);
    try {
      const localRich = reduced.page.locator('.paper-column:not([hidden]) .tiptap');
      await reduced.page.locator('.file-row').filter({ hasText: '第二篇.md' }).evaluate(button => button.click());
      await reduced.page.waitForFunction(() => document.querySelector('.file-row.is-open-pending'));
      assert.equal(await reduced.page.locator('.file-row.is-open-pending').evaluate(element => getComputedStyle(element, '::after').animationName), 'none');
      await reduced.page.evaluate(() => window.openingFeedback.confirmBody('C:/墨页/第二篇.md'));
      await reduced.page.waitForFunction(() => document.querySelector('.document-transition__badge'));
      assert.equal(await reduced.page.locator('.document-transition__indicator').evaluate(element => getComputedStyle(element).animationName), 'none');
      assert.match(await reduced.page.locator('.document-transition[role="status"]').textContent(), /正在打开文稿/);
      await reduced.page.evaluate(() => window.openingFeedback.release('C:/墨页/第二篇.md'));
      await reduced.page.waitForFunction(() => document.querySelector('.current-file-name')?.textContent === '第二篇.md' &&
        document.querySelector('.paper-column:not([hidden]) .tiptap')?.getAttribute('contenteditable') === 'true');
      assert.equal(await localRich.getAttribute('contenteditable'), 'true');
      assert.deepEqual(reduced.errors, []);
    } finally {
      await reduced.page.close();
    }
  });
});
