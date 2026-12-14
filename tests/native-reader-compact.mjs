import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const [port, qa] = process.argv.slice(2);
assert.ok(port && qa, 'Pass isolated port and task root');
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const page = browser.contexts().flatMap(context => context.pages()).find(item => item.url().startsWith('https://inkstone.local/'));
assert.ok(page, 'Candidate native window');
page.setDefaultTimeout(20000);
const textArea = () => page.locator('textarea.source-editor');
const state = () => textArea().evaluate(el => ({
  width: el.clientWidth, height: el.clientHeight, top: el.scrollTop,
  max: el.scrollHeight - el.clientHeight, readOnly: el.readOnly,
  selection: el.selectionStart, offset: Number(el.dataset.offset || 0), length: el.value.length,
}));
const waitMotion = () => page.waitForTimeout(500);
// Independent line-based oracle: find the logical line whose start is nearest
// above the viewport, using actual wrapped geometry at the current width.
const visibleLine = () => textArea().evaluate(el => {
  const style = getComputedStyle(el), mirror = document.createElement('div');
  for (const prop of ['fontFamily','fontSize','fontWeight','fontStyle','fontVariant','lineHeight','letterSpacing','wordSpacing','textIndent','textTransform','tabSize','whiteSpace','overflowWrap','wordBreak','direction','paddingTop','paddingBottom','paddingLeft','paddingRight']) mirror.style[prop] = style[prop];
  Object.assign(mirror.style, {position:'fixed',left:'-100000px',top:'0',width:el.clientWidth+'px',height:'auto',boxSizing:'border-box',visibility:'hidden'});
  const text = document.createTextNode(el.value); mirror.append(text); document.body.append(mirror);
  const starts = [0]; for (let i=0;i<el.value.length;i++) if (el.value[i] === '\n' && i+1<el.value.length) starts.push(i+1);
  const range = document.createRange(), origin = mirror.getBoundingClientRect().top;
  let lo=0, hi=starts.length-1;
  while(lo<hi) {const mid=Math.ceil((lo+hi)/2); range.setStart(text,starts[mid]); range.setEnd(text,starts[mid]+1); if(range.getBoundingClientRect().top-origin<=el.scrollTop) lo=mid; else hi=mid-1;}
  mirror.remove(); return starts[lo] + Number(el.dataset.offset || 0);
});
const checks = [];
const original = await fs.readFile(path.join(qa, 'workspace', '长篇阅读验证.txt'), 'utf8');
try {
  await page.waitForFunction(() => document.querySelector('.current-file-name')?.textContent?.includes('长篇阅读验证'), null, { timeout: 120000 });
  if (!await page.locator('.sidebar').isVisible()) await page.getByRole('button', { name: '切换侧栏', exact: true }).click();
  await page.getByRole('tab', { name: '大纲', exact: true }).click();
  await page.locator('.sidebar-outline-container .outline-item').nth(1).waitFor();
  assert.equal(await page.locator('.right-outline').count(), 0);
  await page.screenshot({ path: path.join(qa, 'editing.png') });
  await textArea().evaluate(el => { el.scrollTop = 5000; });
  const before = await state();
  const visibleBefore = await visibleLine();
  await page.getByRole('button', { name: '阅读', exact: true }).click();
  await page.getByRole('textbox', { name: 'TXT 阅读区' }).waitFor();
  const after = await state();
  assert.ok(after.height > before.height + 100, `Read height ${after.height} must exceed edit ${before.height} by >100 CSS pixels`);
  assert.ok(after.width > before.width, `Read width ${after.width} must exceed edit ${before.width}`);
  assert.ok(after.readOnly);
  const visibleAfter = await visibleLine();
  assert.ok(Math.abs(visibleAfter - visibleBefore) < 300, `Visible content moved from ${visibleBefore} to ${visibleAfter}`);
  assert.equal(await page.locator('.right-outline').count(), 0);
  assert.equal(await page.locator('.sidebar').isVisible(), false);
  assert.equal(await page.locator('.encoding-controls').isVisible(), false);
  assert.equal(await page.locator('.text-pages').isVisible(), false);
  assert.equal(await page.getByRole('button', { name: '编辑', exact: true }).isVisible(), true);
  await page.screenshot({ path: path.join(qa, 'reading.png') });
  checks.push('Reading area grew; redundant controls hidden; edit remains available');

  const beforeOutline = await visibleLine();
  const sidebar = page.locator('.sidebar');
  const outline = sidebar.locator('.sidebar-outline-container');
  await page.getByRole('button', { name: '阅读大纲', exact: true }).click();
  await outline.waitFor({ state: 'visible' });
  assert.equal(await sidebar.isVisible(), true);
  assert.equal(await page.locator('.sidebar > :not(.sidebar-outline-container):visible').count(), 0, 'Reading sidebar shows only the chapter list');
  assert.equal(await page.locator('.right-outline').count(), 0);
  assert.ok(Math.abs((await visibleLine()) - beforeOutline) < 300, 'Opening outline preserves visible content');
  const chapterRow = outline.locator('.outline-item').nth(1);
  const chapterTitle = (await chapterRow.innerText()).trim();
  await chapterRow.click();
  await page.waitForFunction(title => {
    const editor = document.querySelector('textarea.source-editor');
    return editor && document.activeElement === editor && editor.value.slice(editor.selectionStart, editor.selectionStart + title.length + 8).includes(title);
  }, chapterTitle);
  const chapter = await state();
  assert.ok(chapter.offset + chapter.selection > 0);
  const beforeClose = await visibleLine();
  await page.getByRole('button', { name: '阅读大纲', exact: true }).click();
  await sidebar.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.right-outline').count(), 0);
  assert.ok(Math.abs((await visibleLine()) - beforeClose) < 300, 'Closing outline preserves visible content');
  await page.waitForFunction(() => document.activeElement === document.querySelector('textarea.source-editor'));
  const closedOutline = await state();
  await page.keyboard.press('ArrowRight'); await waitMotion();
  assert.ok((await state()).top > closedOutline.top, 'Page arrow works after outline');
  checks.push('Outline can open, navigate and close; paging retains focus');

  await page.getByRole('button', { name: '查找与替换 · Ctrl+F' }).click();
  await page.getByLabel('查找内容').fill('第3章');
  await page.getByRole('button', { name: '关闭查找 · Esc' }).click();
  await page.waitForFunction(() => document.activeElement === document.querySelector('textarea.source-editor'));
  await textArea().evaluate(el => { el.scrollTop = 0; });
  await page.keyboard.press('ArrowDown'); await waitMotion();
  assert.ok((await state()).top > 0, 'Arrow works after closing search');
  checks.push('Search closes back to reading keyboard');

  await page.getByRole('button', { name: /速度/ }).click();
  const dialog = page.getByRole('dialog', { name: '偏好设置' });
  await dialog.getByRole('button', { name: '关闭偏好设置' }).click();
  await page.waitForFunction(() => document.activeElement === document.querySelector('textarea.source-editor'));
  await textArea().evaluate(el => { el.scrollTop = el.scrollHeight; });
  const previous = await state();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(offset => Number(document.querySelector('textarea.source-editor')?.dataset.offset) > offset, previous.offset);
  const next = await state();
  assert.equal(next.offset + next.selection, previous.offset + previous.length);
  await textArea().evaluate(el => { el.scrollTop = 0; });
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(offset => Number(document.querySelector('textarea.source-editor')?.dataset.offset) < offset, next.offset);
  assert.equal((await state()).offset + (await state()).selection, next.offset);
  checks.push('Settings returns focus and long text boundaries turn in both directions');

  const caret = (await state()).offset + (await state()).selection;
  const visibleBeforeEdit = await visibleLine();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal((await state()).readOnly, false);
  assert.ok(Math.abs((await visibleLine()) - visibleBeforeEdit) < 300, 'Returning to edit preserves visible content');
  assert.equal((await state()).offset + (await state()).selection, caret);
  assert.equal(await page.locator('.encoding-controls').isVisible(), true);
  assert.equal(await page.locator('.text-pages').isVisible(), true);
  assert.equal(await fs.readFile(path.join(qa, 'workspace', '长篇阅读验证.txt'), 'utf8'), original);
  checks.push('Return to edit retains position and restores controls; file unchanged');
  console.log(JSON.stringify({ viewport: await page.evaluate(() => [innerWidth, innerHeight]), before, after, visibleBefore, visibleAfter, checks }, null, 2));
} finally {
  await browser.close();
}
