// Exercise the packaged native app against task-owned long and short TXT files.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';

const port = Number(process.argv[2]);
const qa = process.argv[3];
assert.ok(port > 0 && port < 65536 && qa, 'Pass the isolated CDP port and QA root');
const release = path.resolve('release/0.3.7/Inkstone-win32-x64');
const workspace = path.join(qa, 'workspace');
const longFile = path.join(workspace, '长篇阅读验证.txt');
const shortFile = path.join(workspace, '短篇阅读验证.txt');
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith('https://inkstone.local/'));
assert.ok(page, 'Packaged native window available');
page.setDefaultTimeout(20000);
const hostTest = method => page.evaluate(method => new Promise((resolve, reject) => {
  const id = crypto.randomUUID();
  const timer = setTimeout(() => reject(new Error(`Host timeout: ${method}`)), 10000);
  const listener = event => {
    if (event.data?.kind !== 'test-reply' || event.data.id !== id) return;
    clearTimeout(timer); chrome.webview.removeEventListener('message', listener);
    event.data.error ? reject(new Error(event.data.error)) : resolve(event.data.result);
  };
  chrome.webview.addEventListener('message', listener);
  chrome.webview.postMessage({ kind: 'test', id, method, args: [] });
}), method);
const area = () => page.locator('textarea.source-editor');
const state = () => area().evaluate(el => ({ offset: Number(el.dataset.offset || 0), length: el.value.length,
  selection: el.selectionStart, top: el.scrollTop, max: el.scrollHeight - el.clientHeight,
  height: el.clientHeight, readOnly: el.readOnly, wrap: el.wrap }));
const settle = () => page.waitForTimeout(500);
const results = [];
try {
  const host = await hostTest('snapshot');
  assert.equal(host.host.path.toLowerCase(), path.join(release, 'Inkstone.exe').toLowerCase());
  await page.waitForFunction(() => document.querySelector('.current-file-name')?.textContent?.includes('长篇阅读验证'), null, { timeout: 120000 });
  const originalRaw = await fs.readFile(longFile, 'utf8');
  const original = originalRaw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  assert.ok(original.length > 1_000_000);
  await page.getByRole('button', { name: '阅读', exact: true }).click();
  await page.getByRole('textbox', { name: 'TXT 阅读区' }).waitFor();
  assert.equal(await area().evaluate(el => document.activeElement === el), true);
  let current = await state();
  assert.equal(current.readOnly, true); assert.equal(current.wrap, 'soft');
  const textBefore = await area().inputValue();
  await page.keyboard.type('UNWANTED');
  assert.equal(await area().inputValue(), textBefore);
  await page.keyboard.press('ArrowDown'); await settle();
  current = await state(); assert.ok(current.top >= 35 && current.top <= 65, `Default step was ${current.top}`);
  await page.keyboard.press('ArrowRight'); await settle();
  let after = await state(); assert.ok(after.top - current.top > current.height * .75, 'Right arrow advances about one screen');
  await page.keyboard.press('ArrowLeft'); await settle();
  assert.ok((await state()).top < after.top, 'Left arrow goes back');
  results.push('Long TXT read-only entry, typing protection, up/down and page arrows');

  await page.getByRole('button', { name: /速度/ }).click();
  const dialog = page.getByRole('dialog', { name: '偏好设置' });
  const speed = dialog.getByLabel('方向键滚动速度', { exact: true });
  await speed.fill('120'); await speed.press('Tab');
  await page.waitForFunction(async () => (await window.inkstone.getPreferences()).arrowScrollStep === 120);
  await dialog.getByRole('button', { name: '关闭偏好设置' }).click();
  await page.waitForFunction(() => document.activeElement === document.querySelector('textarea.source-editor'));
  await area().evaluate(el => { el.scrollTop = 0; }); await page.keyboard.press('ArrowDown'); await settle();
  current = await state(); assert.ok(current.top >= 105 && current.top <= 135, `Adjusted step was ${current.top}`);
  results.push('Reader speed setting changes actual arrow movement');

  await area().evaluate(el => { el.scrollTop = el.scrollHeight; });
  current = await state(); const boundary = current.offset + current.length;
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(offset => Number(document.querySelector('textarea.source-editor')?.dataset.offset) > offset, current.offset);
  after = await state();
  assert.equal(after.offset + after.selection, boundary, 'Forward segment begins at the previous boundary');
  assert.equal((await area().inputValue()).slice(after.selection, after.selection + 80), original.slice(boundary, boundary + 80));
  assert.equal(after.readOnly, true);
  await area().evaluate(el => { el.scrollTop = 0; });
  const backwardBoundary = after.offset;
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(offset => Number(document.querySelector('textarea.source-editor')?.dataset.offset) < offset, backwardBoundary);
  const previous = await state();
  assert.equal(previous.offset + previous.selection, backwardBoundary, 'Backward segment returns to its boundary');
  assert.equal((await area().inputValue()).slice(previous.selection - 80, previous.selection), original.slice(backwardBoundary - 80, backwardBoundary));
  results.push('Long TXT crosses segment boundaries in both directions without dropping boundary text');

  await page.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal((await state()).readOnly, false);
  assert.equal(await fs.readFile(longFile, 'utf8'), originalRaw);
  const launch = spawnSync(path.join(release, 'Inkstone.exe'), [shortFile], {
    cwd: workspace, env: { ...process.env, INKSTONE_DEBUG_PORT: String(port), INKSTONE_USER_DATA: path.join(qa, 'user-data'), INKSTONE_WORKSPACE: workspace },
    encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  if (launch.error) throw launch.error;
  assert.equal(launch.status, 0, launch.stderr);
  await page.waitForFunction(() => document.querySelector('.current-file-name')?.textContent?.includes('短篇阅读验证'));
  await page.getByRole('button', { name: '阅读', exact: true }).click();
  assert.equal((await state()).readOnly, true);
  await page.keyboard.press('ArrowDown'); await settle(); assert.ok((await state()).top > 0);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal((await state()).readOnly, false);
  const shortBefore = await fs.readFile(shortFile, 'utf8');
  await area().evaluate(el => { el.focus(); el.setSelectionRange(0, 0); });
  await page.keyboard.type('X');
  await page.keyboard.press('Control+s');
  for (let attempt = 0; attempt < 100 && await fs.readFile(shortFile, 'utf8') !== 'X' + shortBefore; attempt++) await page.waitForTimeout(100);
  assert.equal(await fs.readFile(shortFile, 'utf8'), 'X' + shortBefore);
  results.push('Short TXT reader returns to editable mode and saves the real file');
  console.log(JSON.stringify({ host: host.host, fixtureCharacters: original.length, forwardBoundary: boundary, backwardBoundary,
    defaultStep: 48, configuredStep: 120, checks: results }, null, 2));
} finally {
  await browser.close();
}
