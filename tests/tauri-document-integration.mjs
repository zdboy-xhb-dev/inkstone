import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { copyQaExecutable, openQaWindow, qaEnvironment, until } from './tauri-qa-session.mjs';
import { selection, watchBody, watchHandoff } from './startup-functional-dom.mjs';

const [binaryArg, output] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.ok(binaryArg && output, '用法：node tests/tauri-document-integration.mjs <QA Inkstone.exe> <证据父目录>');
const evidence = await fs.mkdtemp(path.join(path.resolve(output), 'webview2-document-'));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-document-'));
const binary = await copyQaExecutable(path.resolve(binaryArg), root);
const workspace = path.join(root, 'workspace');
const profile = path.join(root, 'profile');
await fs.mkdir(workspace);
const fixtures = {
  '01-first.md': 'First controlled document\n\nOriginal editable paragraph\n',
  '02-next.md': 'Second controlled document\n\nSecond editable paragraph\n',
  '03-absent.md': 'This file is removed before the read.\n',
  '04-deep.md': '> '.repeat(6000) + 'Deep quote',
  '05-graph.mmd': 'flowchart LR\n  A[起点] --> B[终点]\n  accTitle: First diagram\n',
  '06-graph.mmd': 'flowchart TD\n  X[起点二] --> Y[终点二]\n  accTitle: Second diagram\n',
  '07-code.md': '~~~  PyThOn title="sample"  \nprint("offlineColour")\n~~~\n\n```unknown-syntax\n<html>Plain & text</html>\n```\n',
};
await Promise.all(Object.entries(fixtures).map(([name, content]) => fs.writeFile(path.join(workspace, name), content)));
const selectedCase = process.argv.slice(4).find(s => s.startsWith('--case='))?.slice(7) ?? 'all';
assert.ok(['all', 'cold', 'picker', 'source-reopen'].includes(selectedCase), 'Unknown QA case');
const app = ['all', 'picker'].includes(selectedCase)
  ? await openQaWindow(binary, { root, profile, workspace, args: ['01-first.md'] }) : null;
const page = app?.page;
const title = page?.locator('.current-file-name');
const rich = page?.locator('.paper-column:visible .tiptap');
const badge = page?.locator('.document-transition__badge');
const row = name => page.locator('.file-tree .file-row').filter({ hasText: name });
const report = { type: 'isolated QA WebView2 with real Tauri IPC and test-scoped response gates', evidence,
  sha256: createHash('sha256').update(await fs.readFile(binary)).digest('hex'), checks: [] };
console.log(JSON.stringify({ evidence, root, sha256: report.sha256 }));

// Tauri's custom-protocol fetch still reaches the real host. Holds only one response
// at a time and can be installed before a test reload to exercise startup restoration.
function installProbe(initialCommand) {
  if (window.inkstoneProbe) return;
  const command = sessionStorage.getItem('inkstone-probe-command') || initialCommand;
  const probe = { seen: {}, replied: {}, contentTypes: {}, gate: command ? { command, before: sessionStorage.getItem('inkstone-probe-before-read') === '1' } : null };
  window.inkstoneProbe = probe;
  const expected = sessionStorage.getItem('inkstone-probe-marker');
  if (expected) {
    // Start before React mounts. A transient page zero must not be hidden by a
    // later correct screenshot taken after the read gate is reached.
    const record = probe.history = { frames: 0, wrong: 0, lost: 0 };
    let frame;
    const monitor = () => {
      const el = document.querySelector('textarea.source-editor');
      if (el?.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }) && el.value) {
        record.frames++;
        if (!el.value.includes(expected) || el.value.startsWith('08-large.txt 首屏')) record.wrong++;
      } else if (record.frames) record.lost++;
      frame = requestAnimationFrame(monitor);
    };
    probe.stopHistory = () => { cancelAnimationFrame(frame); return record; };
    frame = requestAnimationFrame(monitor);
  }
  const fetchHost = window.fetch.bind(window);
  window.fetch = async (input, options) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? input.href, location.href);
    if (url.hostname !== 'ipc.localhost') return fetchHost(input, options);
    const command = url.pathname.slice(1);
    probe.seen[command] = (probe.seen[command] ?? 0) + 1;
    const gate = probe.gate;
    if (gate?.command !== command || gate.claimed) {
      const response = await fetchHost(input, options);
      probe.contentTypes[command] = response.headers.get('content-type');
      probe.replied[command] = (probe.replied[command] ?? 0) + 1;
      return response;
    }
    gate.claimed = true;
    gate.started = performance.now();
    const wait = new Promise(resolve => { gate.release = resolve; });
    if (gate.before) await wait;
    const response = await fetchHost(input, options);
    gate.arrived = performance.now();
    if (!gate.before) await wait;
    return response;
  };
}
const gate = (command, before = false) => page.evaluate(({ command, before }) => { window.inkstoneProbe.gate = { command, before }; }, { command, before });
const started = () => page.waitForFunction(() => Boolean(window.inkstoneProbe.gate?.started));
const arrived = () => page.waitForFunction(() => Boolean(window.inkstoneProbe.gate?.arrived));
const release = () => page.evaluate(() => window.inkstoneProbe.gate.release());
const waitForBody = name => page.waitForFunction(expected => document.querySelector('.current-file-name')?.textContent === expected &&
  document.querySelector('.paper-column:not([hidden]) .tiptap')?.getAttribute('contenteditable') === 'true', name);
const shot = name => page.screenshot({ path: path.join(evidence, `${name}.png`) });
const step = async (name, body) => {
  await body();
  report.checks.push(name);
  console.log(`PASS ${name}`);
};

async function pickerSegment() {
    const name = '08-second-segment.txt';
    const file = path.join(workspace, name);
    const marker = 'SECOND-𠀀-READY';
    const before = 'FIRST-BLOCK\n' + 'a short row\n'.repeat(7200);
    const normalized = before + marker + '\n' + 'rest of text\n'.repeat(96_000) + 'END-OF-FILE\n';
    const raw = Buffer.from('\uFEFF' + normalized.replaceAll('\n', '\r\n'));
    assert.ok(raw.indexOf(marker) > 65536 && raw.indexOf(marker) < 131072);
    await fs.writeFile(file, raw, { flag: 'wx' });
    const barrier = action => app.invoke('qa_segment_barrier', { action, path: file });
    await gate('read_file');
    await barrier('arm');
    await app.answer({ kind: 'open', path: file });
    await app.menu('open');
    await started();
    let held = true;
    try {
      const area = page.locator('textarea.source-editor');
      await page.locator('.document-preview-text').waitFor();
      await app.verify(file);
      await area.press('Control+End');
      await area.press('PageDown');
      await page.waitForFunction(marker => document.querySelector('textarea.source-editor')?.value.includes(marker), marker);
      report.bytesAtSecondSegment = await barrier('progress');
      assert.equal(report.bytesAtSecondSegment, 131072);
      assert.equal(await page.evaluate(() => Boolean(window.inkstoneProbe.gate?.arrived)), false);
      assert.equal(await barrier('resume'), 131072);
      held = false;
      await arrived();
      await area.evaluate((el, marker) => {
        const start = el.value.indexOf(marker);
        el.setSelectionRange(start, start + marker.length, 'backward');
        const style = getComputedStyle(el);
        el.scrollTop = parseFloat(style.paddingTop) + (el.value.slice(0, start).split('\n').length - 1) * parseFloat(style.lineHeight);
      }, marker);
      const selected = await area.evaluate(selection);
      assert.deepEqual(selected, { start: before.length, end: before.length + marker.length, direction: 'backward', text: marker });
      const finish = await watchBody(page, { selector: 'textarea.source-editor', source: normalized,
        title: '.current-file-name', documents: [{ name, marker }], fixed: true, forbidden: '.document-transition__badge' });
      await area.press('x');
      const observed = await finish();
      assert.equal(observed.layout.anchor, before.length);
      assert.ok(observed.layout.sample.startsWith(marker));
      assert.equal((await area.inputValue()).includes('END-OF-FILE'), false);
      assert.deepEqual(await area.evaluate(selection), selected);
      assert.equal(await page.locator('textarea.paged-text-editor:not([readonly])').count(), 0);
      assert.ok((await fs.readFile(file)).equals(raw));
      report.earlySegmentWithReplyHeld = observed;
    } finally {
      if (held) await barrier('resume').catch(() => {});
      await release();
    }
    await page.locator('textarea.paged-text-editor:not([readonly])').waitFor();
    assert.equal(Number(await page.locator('.paged-text-editor').getAttribute('data-total-length')), normalized.length);
    assert.ok((await fs.readFile(file)).equals(raw));
    await row('01-first.md').click();
    await waitForBody('01-first.md');
}

async function coldSegment() {
    const name = 'cold-segment.txt';
    const file = path.join(workspace, name);
    const marker = 'COLD-SECOND-𠀀-READY';
    const before = 'COLD-FIRST\n' + 'a short row\n'.repeat(7200);
    const normalized = before + marker + '\n' + 'rest of text\n'.repeat(96_000) + 'COLD-END\n';
    const raw = Buffer.from('\uFEFF' + normalized.replaceAll('\n', '\r\n'));
    assert.ok(raw.indexOf(marker) > 65536 && raw.indexOf(marker) < 131072);
    await fs.writeFile(file, raw, { flag: 'wx' });
    const fresh = await openQaWindow(binary, { root, profile: path.join(root, 'cold-segment-profile'), workspace,
      args: [file], startupSegment: true });
    const barrier = action => fresh.invoke('qa_segment_barrier', { action, path: file });
    let held = true;
    try {
      const area = fresh.page.locator('textarea.source-editor');
      await fresh.page.waitForFunction(() => document.documentElement.dataset.inkstonePresented === 'true' &&
        document.querySelector('textarea.document-preview-text[readonly]') && !document.querySelector('.document-transition__badge'));
      await fresh.verify(file);
      assert.equal(await barrier('progress'), 131072);
      const sidebarLayout = () => fresh.page.evaluate(() => {
        const scope = document.querySelector('[data-file-scope="directory"][aria-pressed="true"]');
        const tree = document.querySelector('.file-tree');
        if (!scope || !tree || tree.querySelector('.empty-workspace')) return null;
        return [scope, tree].map(node => {
          const { x, y, width } = node.getBoundingClientRect();
          return { x, y, width };
        });
      });
      const initialSidebar = await sidebarLayout();
      assert.ok(initialSidebar, 'Cold preview showed the empty workspace before the file directory');
      const first = await area.inputValue();
      assert.equal(first, raw.subarray(3, 65536).toString('utf8').replace(/\r$/, '').replaceAll('\r\n', '\n'));
      assert.ok(!first.includes(marker));
      await area.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await fresh.page.waitForFunction(mark => document.querySelector('textarea.document-preview-text')?.value.includes(mark), marker);
      const shown = await area.inputValue();
      assert.ok(shown.length > first.length && normalized.startsWith(shown) && !shown.includes('COLD-END'));
      assert.equal(await area.isEditable(), false);
      await area.evaluate((el, marker) => {
        const at = el.value.indexOf(marker);
        el.setSelectionRange(at, at + marker.length, 'backward');
        const style = getComputedStyle(el);
        el.scrollTop = parseFloat(style.paddingTop) + (el.value.slice(0, at).split('\n').length - 1) * parseFloat(style.lineHeight);
      }, marker);
      const selected = await area.evaluate(selection);
      assert.deepEqual(selected, { start: before.length, end: before.length + marker.length, direction: 'backward', text: marker });
      const finish = await watchHandoff(fresh.page, name, marker);
      report.coldBytesAtSecondSegment = await barrier('progress');
      assert.equal(report.coldBytesAtSecondSegment, 131072);
      assert.equal(await barrier('resume'), 131072);
      held = false;
      await fresh.page.locator('textarea.paged-text-editor:not([readonly])').waitFor();
      report.coldSegmentHandoff = await finish();
      assert.equal(report.coldSegmentHandoff.layout.anchor, before.length);
      await fresh.page.locator('.file-tree[aria-busy="false"]').waitFor();
      report.coldSidebar = { before: initialSidebar, after: await sidebarLayout() };
      assert.deepEqual(report.coldSidebar.after, initialSidebar);
      assert.deepEqual(await area.evaluate(selection), selected);
      assert.equal(Number(await area.getAttribute('data-total-length')), normalized.length);
      await fresh.close();
      assert.ok((await fs.readFile(file)).equals(raw));
    } finally {
      if (held) await barrier('resume').catch(() => {});
      await fresh.stop();
    }
}

async function sourceReopen() {
  const file = path.join(workspace, 'source-reopen.md');
  const original = '# 墨页格式测试 🪶\n\n中文公式 $x^2+y^2$。\n\n|甲|乙|\n|---|---|\n|一|二|\n\n- [x] 已读\n- [ ] 未读\n\n```mermaid\nflowchart LR\n A[起点] --> B[终点]\n```\n\n```typescript\nconst pi: number = 3.14;\n```\n\n' +
    '古松下，风从远岸吹过来。The ink dries before dusk. **墨页** 🪶 [索引](ref.md)\n\n'.repeat(1110) + '## 文末\n\n末页锚点 🪶\n';
  const changed = original.replace('末页锚点', '锚点已更新');
  const digest = text => createHash('sha256').update(text).digest('hex');
  assert.equal(Buffer.byteLength(original), 107909);
  assert.equal(digest(original), '0394a4ed96589a6b66c401dfbdce3dcae7c126c9986ef5b756b3f417b7f1964d');
  assert.equal(digest(changed), '8eb40bc8fd543628b23150a48f3d72252e176d9d6c0d08b3d05f7cb9b463aa35');
  await fs.writeFile(file, original, { flag: 'wx' });
  const geometry = el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { offset: Number(el.dataset.offset ?? 0), length: el.value.length, rect: [x, y, width, height],
      top: el.scrollTop, left: el.scrollLeft, bottom: el.scrollHeight - el.clientHeight - el.scrollTop,
      readOnly: el.readOnly, presented: document.documentElement.dataset.inkstonePresented,
      failed: !!document.querySelector('.startup-recovery,.startup-presentation-failed,[data-startup-timeout]') };
  };
  const samples = report.sourceReopen = [];
  const sourceProfile = path.join(root, 'source-profile');
  await fs.mkdir(sourceProfile);
  await fs.writeFile(path.join(sourceProfile, 'preferences.json'), JSON.stringify({ version: 1, preferences: { uiLanguage: 'zh-CN' } }), { flag: 'wx' });
  for (const reopen of [false, true]) {
    const fresh = await openQaWindow(binary, { root, profile: sourceProfile, workspace, args: [file] });
    const { page } = fresh;
    const editor = page.locator('textarea.source-editor');
    const data = { reopen };
    samples.push(data);
    try {
      if (!reopen) {
        await page.locator('.tiptap[contenteditable="true"]').waitFor();
        await fresh.verify(file);
        await fresh.menu('source');
      }
      await editor.waitFor();
      await fresh.verify(file);
      data.before = await editor.evaluate(geometry);
      if (reopen) data.saved = await fresh.invoke('get_document_view', { path: file });
      await page.waitForFunction(() => document.documentElement.dataset.inkstonePresented === 'true' &&
        document.querySelector('textarea.source-editor:not([readonly])'), null, { timeout: 12000 });
      data.ready = await editor.evaluate(geometry);
      assert.equal(data.ready.failed, false);
      assert.equal(data.ready.offset, 0);
      assert.equal(await editor.inputValue(), reopen ? changed : original);
      assert.equal(await page.getByRole('scrollbar', { name: '滚动文稿' }).count(), 1);
      if (reopen) {
        assert.equal(data.saved?.mode, 'source');
        assert.ok(data.saved.anchor > changed.length * 0.9 && data.saved.anchor <= changed.length);
        assert.ok(data.ready.top > 0);
        assert.ok(Math.abs(data.ready.top - samples[0].after.top) <= 1, 'Restored a different source line');
        assert.equal(data.ready.left, samples[0].after.left);
      }
      const button = name => page.getByRole('button', { name, exact: true });
      await fresh.menu('find');
      await page.getByRole('textbox', { name: '查找内容', exact: true }).fill(reopen ? '锚点已更新' : '末页锚点');
      await page.getByText('1 / 1', { exact: true }).waitFor();
      if (!reopen) {
        await button('展开替换').click();
        await page.getByRole('textbox', { name: '替换为', exact: true }).fill('锚点已更新');
        await button('替换').click();
      }
      await button('关闭查找 · Esc').click();
      if (!reopen) {
        await fresh.menu('save');
        await until(async () => (await fs.readFile(file, 'utf8')) === changed, 'Source save did not preserve exact bytes');
        await page.locator('.save-state-dot:not(.dirty)').waitFor();
      }
      data.after = await editor.evaluate(geometry);
      assert.ok(data.after.top > 0 && data.after.bottom < data.after.rect[3], 'Tail match not in view');
      assert.equal(await editor.inputValue(), changed);
      if (reopen) {
        await fresh.menu('source');
        await page.locator('.tiptap[contenteditable="true"]').waitFor();
      }
      await fresh.close();
      assert.ok((await fs.readFile(file)).equals(Buffer.from(changed)));
    } catch (error) {
      if (!page.isClosed()) data.failure = await editor.evaluate(geometry, null, { timeout: 1000 }).catch(() => null);
      throw error;
    } finally { await fresh.stop(); }
  }
}

async function run() {
  report.selectedCase = selectedCase;
  if (selectedCase === 'cold') return step('cold TXT activation reads two adjacent blocks before the third starts', coldSegment);
  if (selectedCase === 'source-reopen') return step('saved mixed Markdown reopens at the last source lines', sourceReopen);
  await waitForBody('01-first.md');
  await app.verify(path.join(workspace, '01-first.md'));
  await page.evaluate(installProbe);
  await page.locator('[data-file-scope="directory"]').click();
  if (selectedCase === 'picker') {
    await step('read a second real segment with the full read reply withheld', pickerSegment);
    return app.close();
  }
  await step('fast current-directory open with prompt file-row feedback', async () => {
    const measurements = [];
    for (const name of ['02-next.md', '01-first.md', '02-next.md', '01-first.md']) {
      await page.locator('.open-button:enabled').waitFor();
      await row(name).evaluate((button, expected) => {
        const started = performance.now();
        let shown = false;
        let received = null;
        const read = () => {
          if (received === null && button.classList.contains('is-open-pending')) received = performance.now() - started;
          shown ||= Boolean(document.querySelector('.document-transition__badge'));
          const editor = document.querySelector('.paper-column:not([hidden]) .tiptap');
          if (document.querySelector('.current-file-name')?.textContent !== expected || editor?.getAttribute('contenteditable') !== 'true') return;
          observer.disconnect();
          window.inkstoneProbe.fast = { milliseconds: performance.now() - started, badge: shown, received };
        };
        const observer = new MutationObserver(read);
        observer.observe(document.body, { subtree: true, childList: true, attributes: true });
        window.inkstoneProbe.fast = null;
        button.click();
      }, name);
      await page.waitForFunction(() => window.inkstoneProbe.fast);
      measurements.push(await page.evaluate(() => window.inkstoneProbe.fast));
    }
    assert.ok(measurements.some(sample => sample.milliseconds < 140), JSON.stringify(measurements));
    assert.equal(await badge.count(), 0, 'Ready content clears the loading ring');
    assert.ok(measurements.every(sample => sample.received !== null && sample.received < 50), JSON.stringify(measurements));
    report.fast = { type: 'same-process DOM click to first new editable rich content', samples: measurements };
    await shot('fast-editable');
  });
  await step('slow current-directory read locks mutations, preserves title and text, then commits', async () => {
    await page.locator('.toolbar-menu summary').first().click();
    await gate('open_sibling_document');
    await row('02-next.md').evaluate(button => button.click());
    await arrived();
    await badge.waitFor();
    assert.equal(await page.locator('.file-row.is-open-pending').count(), 1);
    assert.equal(await page.locator('.file-row.is-open-pending').evaluate(element => getComputedStyle(element, '::after').animationName), 'none');
    assert.equal(await title.textContent(), '01-first.md');
    assert.match(await rich.textContent(), /Original editable paragraph/);
    assert.equal(await rich.getAttribute('contenteditable'), 'false');
    await page.locator('.table-popover button').first().evaluate(button => button.click());
    assert.equal(await rich.locator('table').count(), 0);
    assert.equal(await page.locator('.save-state-dot.dirty').count(), 0);
    const live = await page.locator('.document-transition[role="status"]').getAttribute('aria-atomic');
    assert.equal(live, 'true');
    await shot('slow-previous-body');
    await release();
    await waitForBody('02-next.md');
    await badge.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.file-row.is-open-pending').count(), 0);
  });
  await step('Escape cancels an outstanding native read and a subsequent switch wins', async () => {
    const finish = await watchBody(page, { selector: '.paper-column:not([hidden]) .tiptap', title: '.current-file-name',
      chrome: ['.document-header', '.status-bar'], documents: [
        { name: '02-next.md', marker: 'Second editable paragraph' }, { name: '07-code.md', marker: 'offlineColour' },
      ] });
    await rich.focus();
    await gate('open_sibling_document');
    await row('01-first.md').evaluate(button => button.click());
    await arrived();
    await badge.waitFor();
    await page.keyboard.press('Escape');
    await waitForBody('02-next.md');
    assert.equal(await rich.evaluate(editor => document.activeElement === editor), true);
    await row('07-code.md').click();
    await waitForBody('07-code.md');
    await release();
    await rich.locator('code .hljs-built_in').waitFor();
    const unknown = rich.locator('pre > code.language-unknown-syntax');
    assert.equal(await unknown.textContent(), '<html>Plain & text</html>');
    assert.equal(await unknown.locator('span').count(), 0);
    assert.equal(await title.textContent(), '07-code.md');
    report.rapidSwitch = await finish();
  });
  await step('failed disk read and failed rich preparation preserve the current document', async () => {
    await row('03-absent.md').waitFor();
    await fs.unlink(path.join(workspace, '03-absent.md'));
    await row('03-absent.md').click();
    await page.locator('.toast-error[role="alert"]').waitFor();
    await waitForBody('07-code.md');
    await row('04-deep.md').click();
    await page.waitForFunction(() => /stack|recursion/i.test(document.querySelector('.toast-error')?.textContent ?? ''));
    await waitForBody('07-code.md');
    assert.match(await rich.textContent(), /offlineColour/);
    await badge.waitFor({ state: 'hidden' });
  });
  await step('native picker may cancel without locking or announcing document reading', async () => {
    await rich.focus();
    await gate('open_file_progressively', true);
    await app.menu('open');
    await started();
    await delay(210);
    assert.equal(await badge.count(), 0);
    // A menu/programmatic request has no in-page control receipt.
    assert.equal(await page.locator('.open-button.is-open-pending').count(), 0);
    assert.equal(await rich.getAttribute('contenteditable'), 'true');
    await app.answer({ kind: 'open', path: null });
    await release();
    await arrived();
    await page.locator('.open-button:enabled').waitFor();
    assert.equal(await title.textContent(), '07-code.md');
    assert.equal(await rich.evaluate(editor => document.activeElement === editor), true);
  });
  await step('native selection and workspace scan signal only the document read phase', async () => {
    await gate('open_file_progressively');
    await app.answer({ kind: 'open', path: path.join(workspace, '02-next.md') });
    await app.menu('open');
    await arrived();
    await badge.waitFor();
    assert.equal(await title.textContent(), '07-code.md');
    await release();
    await waitForBody('02-next.md');
    await page.locator('.open-button:enabled').waitFor();
    assert.equal(await page.evaluate(() => window.inkstoneProbe.seen.read_document_preview ?? 0), 0);
    await gate('choose_workspace', true);
    await app.menu('folder');
    await started();
    await delay(165);
    assert.equal(await badge.count(), 0);
    await app.answer({ kind: 'workspace', path: workspace });
    await release();
    await waitForBody('01-first.md');
  });
  await step('native picker shows a large text first page before the full read', async () => {
    await page.locator('.open-button:enabled').waitFor();
    const name = '08-large.txt';
    const file = path.join(workspace, name);
    const line = '第一页滚动连续性测试行，包含中文与 ASCII text。\r\n';
    const source = `${name} 首屏\r\n${line.repeat(4000)}历史停留页标记 HISTORY-PAGE-MARKER\r\n${line.repeat(56000)}`;
    const normalized = source.replace(/\r\n?/g, '\n');
    await fs.writeFile(file, source);
    const beforeRead = await page.evaluate(() => window.inkstoneProbe.seen.read_file ?? 0);
    await gate('read_file', true);
    await app.answer({ kind: 'open', path: file });
    await app.menu('open');
    await page.locator('.document-preview-text').waitFor();
    await started();
    assert.equal(await title.textContent(), name);
    assert.equal(await page.locator('.document-preview-text').evaluate(el => el.readOnly), true);
    assert.equal(await page.locator('.document-preview-text').evaluate(el => el.value.includes('\uFFFD')), false);
    const preview = await page.locator('.document-preview-text').evaluate(el => ({ text: el.value }));
    assert.ok(preview.text.length > 0);
    assert.ok(normalized.startsWith(preview.text), 'preview is not a normalized prefix of the file');
    assert.equal(await page.locator('.document-preview').getAttribute('data-preview-total-bytes'), String(Buffer.byteLength(source)));
    const head = Number(await page.locator('.document-preview').getAttribute('data-preview-head-bytes'));
    assert.ok(head > 0 && head <= 65536, `unexpected preview head ${head}`);
    await page.locator('.document-preview-text').evaluate(el => { el.scrollTop = 420; });
    assert.ok(await page.locator('.document-preview-text').evaluate(el => el.scrollTop) > 0);
    const saveCalls = await page.evaluate(() => window.inkstoneProbe.seen.save_file ?? 0);
    await app.verify(file);
    await page.locator('.document-preview-text').focus();
    await page.locator('.document-preview-text').evaluate(el => {
      const probe = window.inkstoneProbe;
      const log = probe.previewKeys = { top: el.scrollTop, frames: [], keys: [], scrolls: [] };
      const point = () => [performance.now(), el.scrollTop];
      el.addEventListener('keydown', event => log.keys.push([event.key, ...point()]));
      el.addEventListener('scroll', () => log.scrolls.push(point()));
      const tick = () => { if (!log.released) { log.frames.push(point()); requestAnimationFrame(tick); } };
      requestAnimationFrame(tick);
    });
    await page.keyboard.type('UNSAVED PREVIEW TEXT');
    assert.equal(await page.locator('.document-preview-text').inputValue(), preview.text);
    report.previewKeys = await page.evaluate(() => window.inkstoneProbe.previewKeys);
    assert.equal(report.previewKeys.keys.map(row => row[0]).filter(key => key !== 'Shift').join(''), 'UNSAVED PREVIEW TEXT');
    for (const [, top] of [...report.previewKeys.frames, ...report.previewKeys.scrolls]) assert.equal(top, report.previewKeys.top);
    assert.equal(await page.evaluate(() => Boolean(window.inkstoneProbe.gate?.arrived)), false);
    await app.menu('save');
    assert.equal(await page.evaluate(() => window.inkstoneProbe.seen.save_file ?? 0), saveCalls);
    await app.verify(file);
    await page.locator('.document-preview-text').evaluate(el => {
      const start = el.value.indexOf('连续性', 800);
      if (start < 0) throw new Error('Missing preview selection');
      window.inkstoneProbe.previewKeys.selecting = performance.now();
      el.setSelectionRange(start, start + 3, 'backward');
      el.scrollTop = 663;
      // Fractional scaling rounds to a physical pixel. Require every sample
      // to match exactly the position applied in this synchronous operation.
      const log = window.inkstoneProbe.previewKeys;
      log.applied = el.scrollTop;
      log.dpr = devicePixelRatio;
    });
    const selected = await page.locator('.document-preview-text').evaluate(selection);
    assert.equal(selected.direction, 'backward');
    assert.equal(selected.text, '连续性');
    const finish = await watchHandoff(page, name, '08-large.txt 首屏');
    await shot('picker-preview-paused');
    report.previewKeys = await page.evaluate(() => {
      const probe = window.inkstoneProbe;
      probe.previewKeys.released = performance.now();
      probe.gate.release();
      return probe.previewKeys;
    });
    assert.ok(report.previewKeys.released > report.previewKeys.selecting);
    assert.ok(Math.abs(report.previewKeys.applied - 663) * report.previewKeys.dpr < 1);
    for (const [t, top] of [...report.previewKeys.frames, ...report.previewKeys.scrolls]) {
      if (t < report.previewKeys.selecting) assert.equal(top, report.previewKeys.top);
      if (t > report.previewKeys.selecting) assert.equal(top, report.previewKeys.applied);
    }
    await arrived();
    await page.waitForFunction(expected => document.querySelector('.current-file-name')?.textContent === expected &&
      document.querySelector('.paged-text-editor[data-paged="true"]') && !document.querySelector('.document-preview'), name, { timeout: 120000 });
    await page.waitForFunction(() => Number(document.querySelector('.paged-text-editor')?.scrollTop || 0) > 0, null, { timeout: 10000 });
    const full = await page.locator('.paged-text-editor').evaluate(el => ({ offset: Number(el.dataset.offset || 0), length: el.value.length, total: Number(el.dataset.totalLength || el.value.length), scrollTop: el.scrollTop }));
    assert.equal(full.offset, 0);
    assert.equal(full.total, normalized.length);
    assert.ok(full.scrollTop > 0, `preview scroll position was not preserved: ${JSON.stringify(full)}`);
    assert.equal(await page.evaluate(() => window.inkstoneProbe.seen.read_file), beforeRead + 1);
    await page.locator('.open-button:enabled').waitFor();
    report.pickerHandoff = await finish();
    assert.ok(report.pickerHandoff.layout.anchor > 0, 'Latest preview scroll was not exercised');
    assert.deepEqual(await page.locator('.paged-text-editor').evaluate(selection), selected);
    await row('01-first.md').click();
    await waitForBody('01-first.md');
  });
  await step('an ambiguous UTF-8 head followed by legacy bytes never becomes the picker preview', async () => {
    await page.locator('.open-button:enabled').waitFor();
    const name = '08-ambiguous.txt';
    const file = path.join(workspace, name);
    const bytes = Buffer.alloc(1048578, 65);
    bytes.set([0xc3, 0xa9]);
    bytes.set([0xd6, 0xd0], 65536);
    await fs.writeFile(file, bytes, { flag: 'wx' });
    // A preview path must request read_file. Hold that request so a wrong
    // first screen cannot disappear into a later, corrected document.
    await gate('read_file', true);
    try {
      await app.answer({ kind: 'open', path: file });
      await app.menu('open');
      await page.waitForFunction(name => window.inkstoneProbe.gate?.started ||
        (document.querySelector('.current-file-name')?.textContent === name &&
          document.querySelector('textarea.source-editor:not([readonly])')), name, { timeout: 90000 });
      assert.equal(await page.evaluate(() => Boolean(window.inkstoneProbe.gate.started)), false);
      assert.equal(await page.locator('.document-preview-text').count(), 0);
      await app.verify(file);
    } finally {
      await page.evaluate(() => { window.inkstoneProbe.gate?.release?.(); window.inkstoneProbe.gate = null; });
    }
    const full = await app.invoke('read_file', { path: file, encoding: null });
    assert.notEqual(full.encoding, 'utf8');
    assert.ok(!full.markdown.startsWith('é'));
    const shown = await page.locator('textarea.source-editor').inputValue();
    assert.ok(shown.length && full.markdown.startsWith(shown));
    assert.ok((await fs.readFile(file)).equals(bytes));
    await row('01-first.md').click();
    await waitForBody('01-first.md');
  });
  // All current QA builds must expose the second segment before the worker
  // starts block three. Keep the previous explicit CLI option for automation.
  report.requireEarlySegment = process.argv.includes('--require-early-segment');
  await step('read a second real segment with the full read reply withheld', pickerSegment);
  await step('empty, BOM-only and long whitespace picker reads never display a loading ring or a blank-file rail', async () => {
    for (const [name, text] of [['empty.txt', ''], ['only-bom.txt', '\uFEFF'], ['spaces.txt', '\uFEFF' + ' \t\r\n\u3000'.repeat(16000)]]) {
      const file = path.join(workspace, name);
      await fs.writeFile(file, text);
      await page.locator('.open-button:enabled').waitFor();
      const finish = await watchBody(page, { forbidden: '.document-transition__badge', chrome: ['.document-header', '.status-bar'] });
      await gate('open_file_progressively');
      await app.answer({ kind: 'open', path: file });
      await app.menu('open');
      await arrived();
      assert.equal(await badge.count(), 0);
      await release();
      await page.waitForFunction(name => document.querySelector('.current-file-name')?.textContent === name &&
        document.querySelector('textarea.source-editor:not([readonly])'), name);
      await page.locator('.open-button:enabled').waitFor();
      await finish();
      await app.verify(file);
      assert.equal(await page.locator('textarea.source-editor').inputValue(), text.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n'));
      assert.equal(await page.locator('.document-scroll-rail').count(), 0);
      assert.equal(await fs.readFile(file, 'utf8'), text);
    }
    await row('01-first.md').click();
    await waitForBody('01-first.md');
  });
  await step('a workspace whose first document cannot prepare preserves the current workspace and authority', async () => {
    await page.locator('.open-button:enabled').waitFor();
    const broken = path.join(root, 'other-workspace');
    await fs.mkdir(broken);
    await fs.writeFile(path.join(broken, 'deep.md'), fixtures['04-deep.md']);
    const current = await app.invoke('get_workspace_tree');
    await app.answer({ kind: 'workspace', path: broken });
    await app.menu('folder');
    await page.waitForFunction(() => /stack|recursion/i.test(document.querySelector('.toast-error')?.textContent ?? '') && !document.querySelector('.open-button')?.disabled);
    await waitForBody('01-first.md');
    assert.equal((await app.invoke('get_workspace_tree')).root, current.root);
    assert.equal((await app.invoke('read_file', { path: path.join(workspace, '01-first.md'), encoding: null })).markdown, fixtures['01-first.md']);
  });
  await step('body commits before draft lookup and queued native close consults unsaved changes once', async () => {
    await page.locator('.open-button:enabled').waitFor();
    const file = path.join(workspace, '02-next.md');
    const disk = await app.invoke('read_file', { path: file, encoding: null });
    await app.invoke('save_draft', { path: file, draft: { markdown: 'Late recovery must not replace live edits', baseRevision: disk.revision } });
    await gate('load_draft');
    await row('02-next.md').click();
    await arrived();
    await waitForBody('02-next.md');
    await badge.waitFor({ state: 'hidden' });
    // The receipt ends at the title/body commit; the held draft lookup and
    // later recovery prompt must not keep the old file row marked as opening.
    assert.equal(await page.locator('.file-row.is-open-pending').count(), 0);
    await rich.focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText(' Live edit after commit.');
    assert.match(await rich.textContent(), /Live edit after commit/);
    const prior = await page.evaluate(() => window.inkstoneProbe.seen.confirm_unsaved ?? 0);
    await app.answer({ kind: 'confirm', choice: 'cancel' });
    await app.invoke('qa_close_window');
    await app.invoke('qa_close_window');
    assert.equal(await page.evaluate(() => window.inkstoneProbe.seen.confirm_unsaved ?? 0), prior);
    await release();
    await page.waitForFunction(prior => (window.inkstoneProbe.seen.confirm_unsaved ?? 0) === prior + 1, prior);
    await page.locator('.open-button:enabled').waitFor();
    assert.equal(await page.locator('dialog[open]').count(), 0);
    assert.match(await rich.textContent(), /Live edit after commit/);
    assert.equal(await page.evaluate(() => window.inkstoneProbe.seen.confirm_unsaved ?? 0), prior + 1);
    await app.menu('save');
    await page.waitForFunction(() => document.querySelector('.save-state-dot:not(.dirty)'));
    assert.match(await fs.readFile(file, 'utf8'), /Live edit after commit/);
    const previous = await app.invoke('load_draft', { path: file });
    assert.equal(previous?.markdown, 'Late recovery must not replace live edits');
    assert.equal(previous.baseRevision, disk.revision);
    assert.match(previous.draftId, /^draft:[a-f0-9]{64}$/);
  });
  await step('recent and reload use the document read lifecycle', async () => {
    await page.locator('.open-button:enabled').waitFor();
    await gate('open_recent_file');
    await app.menu(`recent:${path.join(workspace, '01-first.md')}`);
    await arrived();
    await badge.waitFor();
    assert.equal(await title.textContent(), '02-next.md');
    await release();
    await waitForBody('01-first.md');
    await page.locator('.open-button:enabled').waitFor();
    await gate('read_file');
    await app.menu('revert');
    await arrived();
    await badge.waitFor();
    await release();
    await waitForBody('01-first.md');
    await page.locator('.open-button:enabled').waitFor();
    await row('02-next.md').click();
    const recovery = page.locator('dialog[open]');
    await recovery.waitFor();
    assert.match(await recovery.locator('#modal-title').textContent(), /未保存的草稿|Unsaved draft/i);
    assert.equal((await app.invoke('load_draft', { path: path.join(workspace, '02-next.md') }))?.markdown, 'Late recovery must not replace live edits');
    await recovery.locator('.modal-actions button.secondary-button').click();
    await waitForBody('02-next.md');
    await page.locator('.open-button:enabled').waitFor();
    assert.equal(await app.invoke('load_draft', { path: path.join(workspace, '02-next.md') }), null);
  });
  await step('second-instance activation holds a real requested-file response and consumes the queue', async () => {
    await gate('open_requested_file');
    const second = spawn(binary, ['01-first.md'], { cwd: workspace, windowsHide: true, stdio: 'ignore', env: {
      ...qaEnvironment(), INKSTONE_USER_DATA: profile, INKSTONE_WORKSPACE: workspace,
    } });
    assert.deepEqual(await once(second, 'exit'), [0, null]);
    await arrived();
    await badge.waitFor();
    assert.equal(await title.textContent(), '02-next.md');
    assert.match(await rich.textContent(), /Live edit after commit/);
    await release();
    await waitForBody('01-first.md');
    await page.locator('.open-button:enabled').waitFor();
    assert.deepEqual(await app.invoke('get_open_requests'), []);
  });
  await step('standalone Mermaid uses wide and narrow layouts, DPR 2, zoom, dark theme and current generation', async () => {
    await page.locator('[data-file-scope="workspace"]').click();
    await row('05-graph.mmd').click();
    const workspacePane = page.locator('.mermaid-workspace');
    const image = workspacePane.locator('img');
    await image.waitFor();
    const cdp = await page.context().newCDPSession(page);
    const size = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
    const columns = () => workspacePane.locator('.mermaid-workspace__panes').evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length);
    try {
      await size(1280, 850);
      assert.equal(await columns(), 2);
      const canvas = workspacePane.locator('.mermaid-preview__canvas');
      await canvas.focus();
      const zoom = workspacePane.locator('.mermaid-preview__percent');
      const before = await zoom.textContent();
      await page.keyboard.press('=');
      assert.notEqual(await zoom.textContent(), before);
      await app.menu('theme:night');
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
      await page.waitForFunction(() => {
        const image = document.querySelector('.mermaid-workspace img');
        return image?.src && atob(image.src.split(',')[1]).includes('rgb(32, 35, 40)');
      });
      await shot('mermaid-wide-dark-dpr2');
      if (await page.locator('.sidebar-collapse').isVisible()) await page.locator('.sidebar-collapse').click();
      await size(560, 850);
      assert.equal(await columns(), 1);
      assert.ok(Math.abs(await page.evaluate(() => devicePixelRatio) - 2) < 0.001);
      await workspacePane.getByRole('button', { name: /^(预览|Preview)$/ }).click();
      assert.equal(await workspacePane.getAttribute('data-view'), 'preview');
      await app.menu('find');
      await page.locator('.find-field input').fill('起点');
      assert.equal(await workspacePane.getAttribute('data-view'), 'split');
      assert.equal(await page.locator('.find-field input').evaluate(input => document.activeElement === input), true);
      await shot('mermaid-narrow-dpr2');
      await page.keyboard.press('Escape');
      const previous = await image.getAttribute('src');
      await row('06-graph.mmd').evaluate(button => button.click());
      await page.waitForFunction(() => document.querySelector('.current-file-name')?.textContent === '06-graph.mmd');
      const current = await image.getAttribute('src', { timeout: 10000 });
      assert.notEqual(current, previous);
      await workspacePane.locator('.source-editor').fill('flowchart LR\n  A[bad -->');
      await workspacePane.getByRole('status').filter({ hasText: /图表无法渲染|Could not render/ }).waitFor();
      await workspacePane.locator('.source-editor').fill(fixtures['06-graph.mmd']);
      await image.waitFor();
      await workspacePane.getByRole('status').filter({ hasText: /图表无法渲染|Could not render/ }).waitFor({ state: 'hidden' });
    } finally { await cdp.send('Emulation.clearDeviceMetricsOverride'); }
  });
  await step('startup restoration can present a loading surface before the confirmed target is ready', async () => {
    await app.menu('save');
    await page.locator('.open-button:enabled').waitFor();
    await page.addInitScript(installProbe, 'restore_last_document');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await arrived();
    await badge.waitFor({ state: 'visible' });
    await page.waitForFunction(() => window.inkstoneProbe.seen.window_ready === 1);
    assert.equal(await page.locator('.inkstone-bootstrap').count(), 0);
    await shot('restoration-loading');
    await release();
    await page.waitForFunction(() => document.querySelector('.current-file-name')?.textContent === '06-graph.mmd');
    await badge.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => window.inkstoneProbe.seen.window_ready === 1);
    await shot('restoration-target-ready');
  });
  await step('directory open and startup restoration both paint the first page before the full read', async () => {
    const name = '08-large.txt';
    const file = path.join(workspace, name);
    const text = page.locator('.document-preview-text');
    const revision = createHash('sha256').update(await fs.readFile(file)).digest('hex');
    await page.locator('.open-button:enabled').waitFor();
    await app.invoke('set_document_view', { path: file, state: { anchor: 0, scrollTop: 0, mode: 'source', revision } });
    await page.locator('[data-file-scope="directory"]').click();
    await page.locator('.sidebar-bottom button').last().click();
    await page.locator('.open-button:enabled').waitFor();
    await gate('open_sibling_document', true);
    await row(name).click();
    await started();
    assert.equal(await text.isVisible(), true);
    assert.match(await text.inputValue(), /^08-large\.txt 首屏\n/);
    await release();
    await page.locator('.paged-text-editor').waitFor();
    await text.waitFor({ state: 'hidden' });
    await page.locator('.open-button:enabled').waitFor();
    await page.waitForFunction(async expected => (await window.inkstone.getStartupState()).lastDocument?.name === expected, name);

    await page.evaluate(() => sessionStorage.setItem('inkstone-probe-before-read', '1'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await started();
    assert.equal(await text.isVisible(), true);
    assert.match(await text.inputValue(), /^08-large\.txt 首屏\n/);
    assert.equal(await page.evaluate(() => window.inkstoneProbe.seen.read_document_preview), 1);
    await shot('startup-first-page-before-full-read');
    await release();
    await page.locator('.paged-text-editor').waitFor();
    await text.waitFor({ state: 'hidden' });
    await page.locator('.open-button:enabled').waitFor();
  });
  await step('a remembered large text page is visible while the full restore is paused', async () => {
    const file = path.join(workspace, '08-large.txt');
    const original = await fs.readFile(file, 'utf8');
    const normalized = original.replace(/\r\n?/g, '\n');
    const marker = '历史停留页标记 HISTORY-PAGE-MARKER';
    const offset = normalized.indexOf(marker);
    assert.ok(offset > 64000);
    const paged = page.locator('.paged-text-editor');
    const revision = createHash('sha256').update(original).digest('hex');
    // Caret navigation keeps context above the selected line. The rail instead
    // aligns it to the top. Verify the actual saved viewport before reloading.
    const priorSaves = await page.evaluate(() => window.inkstoneProbe.replied.set_document_view ?? 0);
    await paged.evaluate((target, index) => target.dispatchEvent(new CustomEvent('inkstone:source-range', {
      detail: { from: index, to: index, scrollOnly: true },
    })), offset);
    await page.waitForFunction(() => Number(document.querySelector('.paged-text-editor')?.dataset.offset) > 0);
    const before = await watchHandoff(page, '08-large.txt', marker);
    report.beforeHistory = await before();
    assert.equal(report.beforeHistory.layout.anchor, offset);
    await page.waitForFunction(count => window.inkstoneProbe.replied.set_document_view > count, priorSaves);
    const stored = report.savedView = await app.invoke('get_document_view', { path: file });
    assert.equal(stored.anchor, offset);
    assert.equal(stored.revision, revision);
    assert.ok(stored.excerpt?.startsWith(marker));
    await page.evaluate(marker => sessionStorage.setItem('inkstone-probe-marker', marker), marker);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await started();
    const preview = page.locator('.document-preview-text');
    await preview.waitFor();
    assert.match(await preview.inputValue(), /HISTORY-PAGE-MARKER/);
    assert.doesNotMatch(await preview.inputValue(), /^08-large\.txt 首屏/);
    await page.waitForFunction(() => window.inkstoneProbe.seen.window_ready === 1);
    await app.verify(file);
    const finish = await watchHandoff(page, '08-large.txt', marker);
    await shot('startup-remembered-page-before-full-read');
    await page.locator('.document-scroll-rail').press('Shift');
    assert.equal(await page.locator('.document-scroll-rail').evaluate(el => el === document.activeElement), true);
    await release();
    await preview.waitFor({ state: 'hidden' });
    await page.locator('.open-button:enabled').waitFor();
    const base = Number(await paged.getAttribute('data-offset'));
    assert.ok(base > 0 && base <= offset);
    assert.match(await paged.inputValue(), /HISTORY-PAGE-MARKER/);
    assert.equal(await fs.readFile(file, 'utf8'), original);
    report.restoredHandoff = await finish();
    assert.equal(report.restoredHandoff.layout.anchor, offset);
    assert.ok(marker.startsWith(report.restoredHandoff.layout.sample));
    assert.deepEqual(report.restoredHandoff.layout, report.beforeHistory.layout);
    assert.equal(await page.locator('.document-scroll-rail').evaluate(el => el === document.activeElement), true, 'Upgrade stole focus from the rail');
    report.restoredHistory = await page.evaluate(() => window.inkstoneProbe.stopHistory());
    assert.ok(report.restoredHistory.frames > 0);
    assert.equal(report.restoredHistory.wrong, 0);
    assert.equal(report.restoredHistory.lost, 0);
  });
  await step('startup holds the bounded page until the window presentation receipt', async () => {
    await page.evaluate(() => {
      sessionStorage.setItem('inkstone-probe-command', 'window_ready');
      sessionStorage.removeItem('inkstone-probe-before-read');
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await arrived();
    const preview = page.locator('.document-preview-text');
    await preview.waitFor();
    assert.match(await preview.inputValue(), /HISTORY-PAGE-MARKER/);
    await page.waitForFunction(() => window.inkstoneProbe.replied.restore_last_document === 1);
    assert.match(await page.evaluate(() => window.inkstoneProbe.contentTypes.restore_last_document), /^application\/octet-stream/);
    assert.equal(await page.locator('.tiptap').count(), 0);
    assert.equal(await preview.getAttribute('readonly'), '');
    assert.equal(await page.locator('.paged-text-editor').count(), 0);
    const before = await preview.boundingBox();
    const finish = await watchHandoff(page, '08-large.txt', 'HISTORY-PAGE-MARKER');
    await shot('startup-preview-retained-until-presentation');
    await release();
    await preview.waitFor({ state: 'hidden' });
    await page.locator('.open-button:enabled').waitFor();
    const full = page.locator('.paged-text-editor');
    assert.match(await full.inputValue(), /HISTORY-PAGE-MARKER/);
    const after = await full.boundingBox();
    assert.ok(before && after);
    for (const dimension of ['x', 'y', 'width', 'height']) {
      assert.ok(Math.abs(before[dimension] - after[dimension]) <= 2, `${dimension}: ${before[dimension]} became ${after[dimension]}`);
    }
    report.receiptHandoff = await finish();
    report.receiptHistory = await page.evaluate(() => window.inkstoneProbe.stopHistory());
    assert.ok(report.receiptHistory.frames > 0);
    assert.equal(report.receiptHistory.wrong, 0);
    assert.equal(report.receiptHistory.lost, 0);
    assert.equal(await page.evaluate(() => window.inkstoneProbe.seen.window_ready), 1);
  });
  await app.close();
  await step('closing the process preserves the historical page on the next launch', async () => {
    const reopened = await openQaWindow(binary, { root, profile, workspace });
    try {
      const text = reopened.page.locator('.paged-text-editor');
      await text.waitFor();
      await reopened.page.locator('.open-button:enabled').waitFor();
      assert.equal(await reopened.page.locator('.current-file-name').textContent(), '08-large.txt');
      assert.ok(Number(await text.getAttribute('data-offset')) > 0);
      assert.match(await text.inputValue(), /HISTORY-PAGE-MARKER/);
      await reopened.page.screenshot({ path: path.join(evidence, 'process-restart-history.png') });
      await reopened.close();
    } finally {
      await reopened.stop();
    }
  });
  await step('cold TXT activation reads two adjacent blocks before the third starts', coldSegment);
  await step('saved mixed Markdown reopens at the last source lines', sourceReopen);
  await step('blank initial viewport presents the real text control before its first visible nonempty line', async () => {
    const file = path.join(workspace, '09-blank-viewport.txt');
    const original = '\n'.repeat(200) + 'REAL DOCUMENT AFTER BLANK VIEWPORT';
    await fs.writeFile(file, original, { flag: 'wx' });
    const fresh = await openQaWindow(binary, { root, profile: path.join(root, 'blank-profile'), workspace, args: [file] });
    try {
      await fresh.page.waitForFunction(() => document.documentElement.dataset.inkstonePresented === 'true' &&
        !!document.querySelector('textarea.source-editor:not([readonly])') && !document.querySelector('.document-transition__badge, .startup-recovery'));
      await fresh.verify(file);
      const editor = fresh.page.locator('textarea.source-editor');
      assert.equal(await editor.inputValue(), original);
      assert.equal(await editor.evaluate(el => el.scrollTop), 0);
      assert.ok(await editor.evaluate(el => el.scrollHeight > el.clientHeight));
      const disk = await fresh.invoke('read_file', { path: file, encoding: null });
      await fresh.invoke('save_draft', { path: file, draft: { markdown: 'Recovered blank-view document', baseRevision: disk.revision } });
      await fresh.invoke('save_preferences', { patch: { sourceWordWrap: false } });
      await fresh.close();
      assert.equal(await fs.readFile(file, 'utf8'), original);
    } finally { await fresh.stop(); }
  });
  await step('a pending draft leaves the blank viewport verifiable and its recovery dialog actionable', async () => {
    const file = path.join(workspace, '09-blank-viewport.txt');
    const fresh = await openQaWindow(binary, { root, profile: path.join(root, 'blank-profile'), workspace, args: [file] });
    try {
      const dialog = fresh.page.locator('dialog.modal[open]');
      await dialog.waitFor();
      await fresh.verify(file);
      assert.equal(await fresh.page.evaluate(() => document.documentElement.dataset.inkstonePresented), 'true');
      assert.equal(await fresh.page.locator('.startup-recovery, .startup-presentation-failed, [data-startup-timeout]').count(), 0);
      assert.equal(await fresh.page.locator('textarea.source-editor').evaluate(el => el.readOnly), true);
      assert.equal((await fresh.invoke('load_draft', { path: file }))?.markdown, 'Recovered blank-view document');
      await dialog.locator('.modal-actions button.secondary-button').click();
      await fresh.page.locator('textarea.source-editor:not([readonly])').waitFor();
      assert.equal(await fresh.invoke('load_draft', { path: file }), null);
      assert.equal(await fresh.page.locator('textarea.source-editor').inputValue(), await fs.readFile(file, 'utf8'));
      await fresh.close();
    } finally { await fresh.stop(); }
  });
  await step('a nonwrapping source with text to the right of the viewport stays at the requested origin', async () => {
    const file = path.join(workspace, '09-horizontal-blank.txt');
    const original = ' '.repeat(2000) + 'A';
    await fs.writeFile(file, original, { flag: 'wx' });
    const fresh = await openQaWindow(binary, { root, profile: path.join(root, 'blank-profile'), workspace, args: [file] });
    try {
      const editor = fresh.page.locator('textarea.source-editor:not([readonly])');
      await editor.waitFor();
      await fresh.verify(file);
      assert.equal(await fresh.page.evaluate(() => document.documentElement.dataset.inkstonePresented), 'true');
      assert.equal(await editor.inputValue(), original);
      assert.deepEqual(await editor.evaluate(el => [getComputedStyle(el).whiteSpace, el.scrollLeft, el.scrollWidth > el.clientWidth]), ['pre', 0, true]);
      assert.equal(await fresh.page.locator('.startup-recovery, .startup-presentation-failed, [data-startup-timeout]').count(), 0);
      await fresh.close();
      assert.equal(await fs.readFile(file, 'utf8'), original);
    } finally { await fresh.stop(); }
  });
  for (const [label, content, bom] of [['nel', '\u0085', ''], ['spaces', '\u0085\uFEFF\u2003\u2028\u3000', '\uFEFF'], ['zero-width', '\u200b', ''], ['direction', '\u200e', ''], ['bidi', '\u061c\u200f\u202a\u202c\u2066\u2069', '']]) {
    await step(`Unicode blank document ${label} presents the correct editable value without a timeout overlay`, async () => {
      const file = path.join(workspace, `09-${label}.txt`);
      await fs.writeFile(file, bom + content, { flag: 'wx' });
      const fresh = await openQaWindow(binary, { root, profile: path.join(root, `${label}-profile`), workspace, args: [file] });
      try {
        await fresh.page.waitForFunction(() => document.documentElement.dataset.inkstonePresented === 'true' &&
          !!document.querySelector('textarea.source-editor:not([readonly])') &&
          !document.querySelector('.document-transition__badge, .startup-recovery, .startup-presentation-failed, [data-startup-timeout]'));
        await fresh.verify(file);
        assert.equal(await fresh.page.locator('textarea.source-editor').inputValue(), content);
        await fresh.close();
        assert.equal(await fs.readFile(file, 'utf8'), bom + content);
      } finally { await fresh.stop(); }
    });
  }
  await step('natural WebView2 focus accepts the first key, undo and concurrent saves keep the latest edit and exact disk bytes', async () => {
    const file = path.join(workspace, '09-first-key.txt');
    const original = '\uFEFF第一键检查 𠀀\r\n' + 'line with text 1234567890\r\n'.repeat(45000) + '末页 保留原字节\r\n';
    const bytes = inserted => Buffer.from(original.slice(0, 1) + inserted + original.slice(1));
    await fs.writeFile(file, original);
    const fresh = await openQaWindow(binary, { root, profile: path.join(root, 'key-profile'), workspace, args: [file] });
    try {
      const { page } = fresh;
      const editor = page.locator('textarea.paged-text-editor');
      // No click, focus(), selection assignment, or OS input before the first key.
      await page.waitForFunction(() => document.hasFocus() && document.activeElement?.matches('textarea.paged-text-editor:not([readonly])'));
      await fresh.verify(file);
      const originalPage = await editor.inputValue();
      assert.ok(originalPage.startsWith('第一键检查 𠀀\n'));
      assert.deepEqual(await editor.evaluate(el => [Number(el.dataset.offset), el.selectionStart, el.selectionEnd]), [0, 0, 0]);
      await page.evaluate(installProbe);
      await page.keyboard.press('x');
      assert.equal(await editor.inputValue(), 'x' + originalPage);
      await page.keyboard.press('Control+z');
      assert.equal(await editor.inputValue(), originalPage);
      assert.ok((await fs.readFile(file)).equals(bytes('')));
      await page.keyboard.press('y');
      assert.equal(await editor.inputValue(), 'y' + originalPage);
      await page.evaluate(() => { window.inkstoneProbe.gate = { command: 'save_file' }; });
      await page.keyboard.press('Control+s');
      await page.waitForFunction(() => window.inkstoneProbe.gate.arrived);
      assert.ok((await fs.readFile(file)).equals(bytes('y')), 'First save truncated the document or changed BOM/CRLF');
      assert.equal(await editor.evaluate(el => !el.readOnly && el === document.activeElement), true);
      await page.keyboard.insertText('晚');
      assert.equal(await editor.inputValue(), 'y晚' + originalPage);
      await page.evaluate(() => window.inkstoneProbe.gate.release());
      await page.locator('.save-button:enabled').waitFor();
      await until(async () => (await fresh.snapshot()).nativeState.dirty, 'An older save cleared the new edit');
      assert.equal(await page.evaluate(() => window.inkstoneProbe.seen.save_file), 1);
      assert.ok((await fs.readFile(file)).equals(bytes('y')));
      await fresh.verify(file);
      await page.keyboard.press('Control+s');
      await page.waitForFunction(() => window.inkstoneProbe.seen.save_file === 2 && document.querySelector('.save-state-dot:not(.dirty)'));
      await until(async () => !(await fresh.snapshot()).nativeState.dirty, 'Second save did not clear dirty state');
      assert.ok((await fs.readFile(file)).equals(bytes('y晚')), 'Second save lost or duplicated an edit');
      await fresh.close();
      assert.ok((await fs.readFile(file)).equals(bytes('y晚')));
    } finally { await fresh.stop(); }
  });
}

try {
  await run();
} catch (error) {
  report.error = error.stack;
  if (page && !page.isClosed()) await shot('failure').catch(() => {});
  throw error;
} finally {
  await app?.stop();
  await fs.writeFile(path.join(evidence, 'results.json'), JSON.stringify(report, null, 2) + '\n');
}