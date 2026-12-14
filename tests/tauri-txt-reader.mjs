// Usage: node tests/tauri-txt-reader.mjs <Tauri exe built with qa,custom-protocol>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { copyQaExecutable, qaEnvironment, verifyQaTarget } from './tauri-qa-session.mjs';
import { selection, watchBody } from './startup-functional-dom.mjs';

const project = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
assert.ok(process.argv[2], 'Pass a Tauri QA executable built in this project');
const sourceExe = await fs.realpath(process.argv[2]);
const relativeExe = path.relative(project, sourceExe);
assert.ok(relativeExe && !relativeExe.startsWith('..') && !path.isAbsolute(relativeExe), 'Use an executable from the new project');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-tauri-reader-'));
const exe = await copyQaExecutable(sourceExe, root);
const profile = path.join(root, 'user-data');
const workspace = path.join(root, 'workspace');
await Promise.all([fs.mkdir(profile), fs.mkdir(workspace)]);
const filename = '长篇阅读验证.txt';
const file = path.join(workspace, filename);
const shortFile = path.join(workspace, '短篇阅读验证.txt');
const limit = 50 * 1024 * 1024;
const line = '清晨河岸覆着薄雾。行人慢慢过桥，远山显出轮廓。'.repeat(7) + '\n';
const marker = '前页见𠀀跨段句末';
const first = ('第1章 河岸\n\n' + line.repeat(500)).slice(0, 59996);
const head = Buffer.from(first + marker + '\n\n第2章 树影\n\n' + line.repeat(800));
const tail = Buffer.from('\n\n第99章 夜归\n\n末尾改稿标记\n');
const spare = limit - head.length - tail.length;
const padding = Buffer.alloc(spare - spare % 3, '海');
const original = Buffer.concat([head, padding, Buffer.alloc(spare % 3, ' '), tail]);
const short = '第1章 雨中\n\n' + line.repeat(120);
const originalText = original.toString('utf8');
const digest = data => createHash('sha256').update(data).digest('hex');
assert.equal(original.length, 52428800);
assert.ok(originalText.length > 1048576);
assert.equal(originalText.slice(59999, 60001), '𠀀');
await Promise.all([fs.writeFile(file, original), fs.writeFile(shortFile, short)]);
const listener = createServer();
listener.listen(0, '127.0.0.1');
await once(listener, 'listening');
const { port } = listener.address();
await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
const env = { ...qaEnvironment(), INKSTONE_QA_ROOT: root, INKSTONE_QA_PORT: String(port), INKSTONE_USER_DATA: profile, INKSTONE_WORKSPACE: workspace };
const child = spawn(exe, [file], { cwd: workspace, env, stdio: ['ignore', 'ignore', 'inherit'] });
const stopped = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
console.log(JSON.stringify({ root, exe, pid: child.pid, port, bytes: original.length, utf16: originalText.length, originalSha256: digest(original) }));

async function until(run, message, timeout = 30000, interval = 100) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await run();
    if (result) return result;
    await delay(interval);
  }
  throw new Error(message);
}

let browser, page, host, isolated = false;
const verify = fixture => verifyQaTarget({ child, page, executable: exe, workspace, profile, host, fixture });
const ready = () => page.waitForFunction(() => !document.querySelector('.save-button')?.disabled);
const invoke = (command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
const menu = action => invoke('qa_menu_action', { action });
const shot = name => page.screenshot({ path: path.join(root, `${name}.png`) });
const area = () => page.locator('textarea.source-editor');
const button = name => page.getByRole('button', { name, exact: true });
const readerFocus = () => page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'TXT 阅读区');
const state = () => area().evaluate(el => ({
  top: el.scrollTop, width: el.clientWidth, height: el.clientHeight, readOnly: el.readOnly, wrap: el.wrap,
  from: el.selectionStart, to: el.selectionEnd, offset: Number(el.dataset.offset || 0),
  length: el.value.length, total: Number(el.dataset.totalLength || el.value.length),
}));
const scroll = top => area().evaluate((el, top) => { el.scrollTop = top === 'bottom' ? el.scrollHeight : top; }, top);
const digestPage = async () => digest(await area().inputValue());

try {
  await until(async () => {
    if (child.exitCode !== null || !child.pid) throw new Error('QA executable exited before WebView2 became available');
    try { return (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) })).ok; }
    catch { return false; }
  }, 'No WebView2 debugging endpoint for the isolated QA process', 60000);
  process.env.NO_PROXY = [process.env.NO_PROXY, '127.0.0.1'].filter(Boolean).join(',');
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  page = await until(async () => {
    if (child.exitCode !== null) throw new Error('The isolated QA executable closed during page initialization');
    return browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url() !== 'about:blank');
  }, 'Tauri main page unavailable').catch(async error => {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    const targets = res ? (await res.json()).map(target => ({ type: target.type, url: target.url })) : [];
    throw new Error(`${error.message}. Targets: ${JSON.stringify(targets)}`);
  });
  assert.match(page.url(), /^(https?:\/\/tauri\.localhost|tauri:\/\/localhost|http:\/\/127\.0\.0\.1:5173)(?:\/|$)/);
  page.setDefaultTimeout(30000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  host = await verify();
  assert.equal(host.pid, child.pid);
  assert.equal(path.resolve(host.executable).toLowerCase(), path.resolve(exe).toLowerCase());
  assert.equal(path.resolve(host.workspace).toLowerCase(), workspace.toLowerCase());
  assert.ok(path.resolve(host.browser.dataDirectory).toLowerCase().startsWith(profile.toLowerCase() + path.sep));
  isolated = true;
  await page.waitForFunction(name => document.querySelector('.current-file-name')?.textContent?.trim() === name && document.querySelector('.paged-text-editor[data-paged="true"]'), filename, { timeout: 120000 });
  const defaults = JSON.parse(await fs.readFile(path.join(project, 'shared/preferences.json'), 'utf8'));
  assert.equal(defaults.uiLanguage, 'system');
  assert.deepEqual(await page.evaluate(() => window.inkstone.getPreferences()), defaults);
  const edit = await state();
  assert.equal(edit.total, originalText.length);
  assert.equal(edit.length, 60001);
  assert.equal(await area().evaluate(el => el.value.slice(-2)), '𠀀');
  await shot('txt-editing');
  await verify(file);
  await page.waitForFunction(() => document.hasFocus() && document.activeElement?.matches('textarea.paged-text-editor:not([readonly])'));
  const originalSelection = await area().evaluate(selection);
  const finishFocus = await watchBody(page, { selector: '.paged-text-editor', title: '.current-file-name',
    documents: [{ name: filename, marker: '第1章 河岸' }], forbidden: '.document-transition__badge' });
  await page.keyboard.press('F8');
  await page.locator('.app.focus-mode').waitFor();
  assert.equal(await page.locator('.sidebar').isVisible(), false);
  assert.equal(await area().evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('F8');
  await page.locator('.app:not(.focus-mode) .document-scroll-rail').waitFor();
  await finishFocus();
  assert.deepEqual(await area().evaluate(selection), originalSelection);
  assert.equal(await digestPage(), digest(originalText.slice(0, edit.length)));
  await button('阅读').click();
  await readerFocus();
  const read = await state();
  assert.equal(read.readOnly, true);
  assert.equal(read.wrap, 'soft');
  assert.ok(read.width > edit.width && read.height > edit.height, JSON.stringify({ edit, read }));
  for (const control of ['.sidebar', '.right-outline', '.text-pages', '.status-bar', '.encoding-controls']) {
    assert.equal(await page.locator(control).first().isVisible(), false, control);
  }
  await shot('txt-reading');

  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.querySelector('textarea.source-editor')?.scrollTop === 48);
  await page.keyboard.press('ArrowRight');
  const step = Math.round(read.height * .9);
  await page.waitForFunction(step => Math.abs(document.querySelector('textarea.source-editor').scrollTop - (48 + step)) <= 1, step);
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(() => Math.abs(document.querySelector('textarea.source-editor').scrollTop - 48) <= 1);
  await page.getByRole('button', { name: /速度/ }).click();
  const panel = page.getByRole('dialog', { name: '偏好设置' });
  await panel.getByLabel('方向键滚动速度', { exact: true }).fill('120');
  await page.keyboard.press('Escape');
  await readerFocus();
  await page.waitForFunction(async () => (await window.inkstone.getPreferences()).arrowScrollStep === 120);
  await scroll(0);
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.querySelector('textarea.source-editor')?.scrollTop === 120);

  await scroll('bottom');
  const before = await state();
  // A cross-page wait may show feedback. The existing segment must stay
  // readable until the next verified segment arrives, including in that frame.
  const finishPaging = await watchBody(page, { selector: '.paged-text-editor', title: '.current-file-name',
    documents: [{ name: filename, marker: '清晨河岸' }], source: originalText.slice(0, 240_000) });
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(offset => Number(document.querySelector('textarea.source-editor')?.dataset.offset) > offset, before.offset);
  const forward = await state();
  assert.equal(forward.offset + forward.from, before.offset + before.length);
  assert.ok(forward.readOnly && forward.length > 0 && forward.length <= 120001);
  assert.equal(await digestPage(), digest(originalText.slice(forward.offset, forward.offset + forward.length)));
  assert.equal(await area().evaluate(el => el.value.slice(el.selectionStart, el.selectionStart + 4)), '跨段句末');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator('.document-transition__badge').count(), 0, 'Forward wait persisted after page paint');
  await scroll(0);
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(offset => Number(document.querySelector('textarea.source-editor')?.dataset.offset) < offset, forward.offset);
  const back = await state();
  assert.equal(back.offset + back.from, forward.offset);
  await finishPaging();
  assert.equal(await page.locator('.document-transition__badge').count(), 0, 'Backward wait persisted after page paint');
  assert.ok(back.readOnly && back.length > 0 && back.length <= 120001);
  assert.equal(await digestPage(), digest(originalText.slice(back.offset, back.offset + back.length)));

  await page.getByRole('button', { name: /^查找(?:与替换)? · Ctrl\+F$/ }).click();
  const query = page.getByRole('textbox', { name: '查找内容' });
  await query.fill(marker);
  await page.waitForFunction(text => {
    const el = document.querySelector('textarea.source-editor');
    return el.value.slice(el.selectionStart, el.selectionEnd) === text;
  }, marker);
  assert.equal(await query.evaluate(el => el.ownerDocument.activeElement === el), true);
  await button('关闭查找 · Esc').click();
  await readerFocus();

  await verify(file);
  assert.deepEqual(await area().evaluate(el => [Number(el.dataset.offset) + el.selectionStart, Number(el.dataset.offset) + el.selectionEnd]), [59996, 59996 + marker.length]);
  const unchanged = await digestPage();
  await page.keyboard.insertText('不能输入');
  await page.keyboard.press('Delete');
  assert.equal(await digestPage(), unchanged, 'Native typing and Delete must leave the reader buffer unchanged');
  await area().evaluate(el => {
    el.dispatchEvent(new ClipboardEvent('cut', { clipboardData: new DataTransfer(), bubbles: true, cancelable: true }));
  });
  assert.equal(await digestPage(), unchanged, 'Clipboard cut must leave the reader buffer unchanged');
  await menu('copy-markdown');
  await until(async () => (await invoke('qa_snapshot')).clipboard?.textSha256 === digest(marker), 'Copy from the reader did not reach the isolated clipboard');
  const violations = [];
  for (const action of ['paste-plain', 'delete-selection', 'paragraph:math-block', 'format:image']) {
    await menu(action);
    await ready();
    await delay(180);
    if (await digestPage() !== unchanged || (await invoke('qa_snapshot')).nativeState.dirty) violations.push(action);
  }
  assert.deepEqual(violations, [], 'Native menu actions must leave the reader and dirty state unchanged');
  await menu('replace');
  await delay(180);
  assert.equal(await page.getByRole('textbox', { name: '替换为', exact: true }).isVisible(), false);
  if (await query.isVisible()) {
    await button('关闭查找 · Esc').click();
    await readerFocus();
  }
  assert.equal(digest(await fs.readFile(file)), digest(original));

  await button('阅读大纲').click();
  const outline = page.locator('.sidebar-outline-container');
  assert.equal(await page.locator('.right-outline').count(), 0);
  await outline.getByRole('button', { name: '第2章 树影', exact: true }).focus();
  await page.keyboard.press('End');
  assert.equal(await outline.getByRole('button', { name: '第99章 夜归', exact: true }).evaluate(el => document.activeElement === el), true);
  await page.keyboard.press('Enter');
  const tailOffset = originalText.indexOf('第99章 夜归');
  await page.waitForFunction(target => {
    const el = document.querySelector('textarea.source-editor');
    return document.activeElement === el && Number(el.dataset.offset) + el.selectionStart === target;
  }, tailOffset);
  await shot('txt-outline');
  await button('阅读大纲').click();
  await readerFocus();
  await button('编辑').click();
  assert.equal((await state()).readOnly, false);
  assert.equal((await state()).offset + (await state()).from, tailOffset);
  assert.equal(await page.locator('.text-pages').isVisible(), true);
  assert.equal(await page.locator('summary.encoding-trigger').isVisible(), true);

  await verify(file);
  await area().evaluate(el => {
    const target = el.value.lastIndexOf('标记');
    if (target < 0) throw new Error('Tail edit marker not in visible segment');
    el.focus();
    el.setSelectionRange(target + 1, target + 2);
  });
  await page.keyboard.insertText('校');
  const expected = digest(Buffer.concat([original.subarray(0, -4), Buffer.from('校\n')]));
  await page.getByText('草稿已保留 · 尚未保存到磁盘', { exact: true }).last().waitFor({ timeout: 120000 });
  const draftsDirectory = path.join(profile, 'drafts');
  const [draftName] = await fs.readdir(draftsDirectory);
  const draft = JSON.parse(await fs.readFile(path.join(draftsDirectory, draftName), 'utf8'));
  assert.equal(digest(draft.markdown), expected);
  assert.equal(draft.baseRevision, digest(original));
  assert.equal(digest(await fs.readFile(file)), draft.baseRevision);
  const loadedDraft = await page.evaluate(async path => {
    const loaded = await window.__TAURI_INTERNALS__.invoke('load_draft', { path });
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(loaded.markdown));
    return { baseRevision: loaded.baseRevision, sha256: Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('') };
  }, file);
  assert.deepEqual(loadedDraft, { baseRevision: draft.baseRevision, sha256: expected });
  await menu('save');
  await until(async () => digest(await fs.readFile(file)) === expected, 'Saving the tail edit did not write the complete 50 MiB file', 120000, 500);
  await page.waitForFunction(() => !document.querySelector('.save-button')?.disabled);
  await menu('revert');
  await page.waitForFunction(() => document.querySelector('.paged-text-editor[data-paged="true"][data-offset="0"]'), null, { timeout: 120000 });
  await button('末尾').click();
  await page.waitForFunction(() => document.querySelector('.paged-text-editor')?.value.endsWith('末尾改稿标校\n'));
  assert.equal(digest(await fs.readFile(file)), expected);

  const rail = page.locator('.document-scroll-rail[role="scrollbar"]');
  await rail.waitFor({ state: 'visible' });
  const track = await rail.boundingBox();
  assert.ok(track);
  const x = track.x + track.width / 2;
  const waitForPage = progress => page.waitForFunction(progress => {
    const target = document.querySelector('.paged-text-editor');
    return target && Math.abs(Number(target.dataset.offset) / Number(target.dataset.totalLength) - progress) < 0.06;
  }, progress);
  await verify(file);
  const finishRail = await watchBody(page, { selector: '.paged-text-editor', title: '.current-file-name',
    documents: [{ name: filename, marker: '海海海海' }], chrome: ['.document-header', '.document-scroll-rail', '.status-bar'] });
  await page.mouse.click(x, track.y + track.height * 0.22);
  await waitForPage(0.22);
  const thumb = await rail.locator('.document-scroll-thumb').boundingBox();
  assert.ok(thumb);
  await page.mouse.move(x, thumb.y + thumb.height / 2);
  await page.mouse.down();
  try { await page.mouse.move(x, track.y + track.height * 0.76, { steps: 8 }); }
  finally { await page.mouse.up(); }
  await waitForPage(0.76);
  await page.locator('.document-transition__badge').waitFor({ state: 'hidden' });
  await finishRail();
  const dragged = await state();
  assert.ok(dragged.length > 0 && dragged.length <= 120001);
  assert.equal(await digestPage(), digest(originalText.slice(dragged.offset, dragged.offset + dragged.length)));
  assert.equal((await invoke('qa_snapshot')).nativeState.dirty, false);
  assert.equal(digest(await fs.readFile(file)), expected);

  await invoke('qa_enqueue', { answer: { kind: 'open', path: shortFile } });
  await menu('open');
  await page.waitForFunction(() => document.querySelector('.current-file-name')?.textContent?.trim() === '短篇阅读验证.txt');
  await verify(shortFile);
  await button('阅读').click();
  await readerFocus();
  assert.equal((await state()).total, short.length);
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.querySelector('textarea.source-editor')?.scrollTop === 120);
  await button('编辑').click();
  assert.equal((await state()).readOnly, false);
  assert.equal(await fs.readFile(shortFile, 'utf8'), short);
  assert.deepEqual(pageErrors, []);
  await verify(shortFile);
  await invoke('qa_close_window');
  assert.equal(await Promise.race([stopped, delay(15000, 'timeout', { ref: false })]), 0, 'QA reader did not exit normally');
  isolated = false;
  console.log(JSON.stringify({ result: '通过', webview2: host.browser.version, scale: host.scaleFactor, preferences: Object.keys(defaults).length, editor: [edit.width, edit.height], reader: [read.width, read.height], speed: [48, 120], pageStep: step, forward: forward.offset + forward.from, back: back.offset + back.from, selected: marker, tailOffset, savedSha256: expected, pageErrors: pageErrors.length }));
} catch (error) {
  if (isolated) await shot('reader-failure').catch(() => {});
  throw error;
} finally {
  if (isolated) await verify().then(() => invoke('qa_close_window')).catch(() => {});
  await browser?.close().catch(() => {});
  await Promise.race([stopped, delay(3000, null, { ref: false })]);
  if (child.exitCode === null && child.signalCode === null) {
    console.error(`FAIL forced cleanup of QA process ${child.pid}`);
    child.kill();
  }
}
