// Real Electron regression: headings must be visible, including wrapped source text.
// https://playwright.dev/docs/api/class-electron
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { openQaWindow } from './tauri-qa-session.mjs';
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tauri = process.env.INKSTONE_TEST_TAURI;
const output = path.resolve(process.env.INKSTONE_TEST_OUTPUT || path.join(root, 'test-results'));
await fs.mkdir(output, { recursive: true });
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-outline-'));
const workspace = path.join(temporary, 'workspace');
await fs.mkdir(workspace);
const paragraph = '这是一段持续折行的中文正文，用来验证长文稿中的大纲导航位置。'.repeat(200);
const wrapped = '# 长篇导航回归\n\n' + Array.from({ length: 48 }, (_, index) => `## 第${index + 1}章 定位标记\n\n${paragraph}\n\n${paragraph}\n\n`).join('');
const lines = '# 多行导航回归\n\n' + Array.from({ length: 6200 }, (_, index) => index % 1000 === 0 ? `## 行段${index / 1000}\n` : `第${index}行正文，不应影响后面章节的定位。\n`).join('') + '\n## 多行末章\n\n' + paragraph;
const wrappedFile = path.join(workspace, '01 长段落.md');
const linesFile = path.join(workspace, '02 多行.md');
const horizontalFile = path.join(workspace, '03 横向.md');
await fs.writeFile(wrappedFile, wrapped);
await fs.writeFile(linesFile, lines);
await fs.writeFile(horizontalFile, '# 横向查找\n\n' + 'x'.repeat(20000) + '横向目标\n');
const environment = { ...process.env, INKSTONE_USER_DATA: path.join(temporary, 'user-data'), INKSTONE_WORKSPACE: workspace };
delete environment.ELECTRON_RUN_AS_NODE;
delete environment.INKSTONE_DEV_URL;
const results = [], rendererErrors = [], measurements = [];
let app, page, qa;
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const source = () => page.getByRole('textbox', { name: 'Markdown 源码', exact: true });
const nativeMenu = id => qa ? qa.menu(id) : app.evaluate(({ Menu, BrowserWindow }, id) => Menu.getApplicationMenu().getMenuItemById(id).click(undefined, BrowserWindow.getAllWindows()[0]), id);
async function step(name, run) {
  try { await run(); results.push({ name, status: 'passed' }); console.log(`PASS ${name}`); }
  catch (error) { results.push({ name, status: 'failed', error: error.stack }); console.error(`FAIL ${name}: ${error.message}`); await page.screenshot({ path: path.join(output, `outline-failure-${results.length}.png`) }).catch(() => {}); }
}
async function setSource(value) {
  if (await source().isVisible() !== value) await nativeMenu('source');
  await page.waitForFunction(expected => !!document.querySelector('.source-editor') === expected, value);
  await page.waitForFunction(() => !document.querySelector('button.save-button')?.disabled);
}
async function chooseHeading(name) {
  if (!await page.locator('.sidebar').isVisible()) await page.getByRole('button', { name: '切换侧栏', exact: true }).click();
  const tab = page.getByRole('tab', { name: '大纲', exact: true });
  if (await tab.getAttribute('aria-selected') !== 'true') await tab.click();
  await page.locator('.sidebar-outline-container').getByRole('button', { name, exact: true }).click();
  await sleep(500);
}
async function richGeometry(name) {
  return page.evaluate(name => {
    const target = [...document.querySelectorAll('.tiptap h1,.tiptap h2,.tiptap h3')].find(node => node.textContent === name);
    const scroll = document.querySelector('#document-scroll');
    const heading = target.getBoundingClientRect(), viewport = scroll.getBoundingClientRect();
    return { name, top: heading.top - viewport.top, bottom: heading.bottom - viewport.top, viewport: scroll.clientHeight, scrollTop: scroll.scrollTop };
  }, name);
}
async function sourceGeometry() {
  // Independent caret geometry witness. The cloned box is never used by the application.
  const geometry = await source().evaluate(textarea => {
    const style = getComputedStyle(textarea), mirror = document.createElement('div');
    for (const property of ['fontFamily','fontSize','fontWeight','fontStyle','lineHeight','letterSpacing','wordSpacing','textIndent','textTransform','tabSize','whiteSpace','overflowWrap','wordBreak','direction','paddingTop','paddingBottom','paddingLeft','paddingRight']) mirror.style[property] = style[property];
    Object.assign(mirror.style, { position: 'fixed', left: '0px', top: '0px', width: `${textarea.clientWidth}px`, height: 'auto', boxSizing: 'border-box', border: '0', visibility: 'hidden' });
    mirror.textContent = textarea.value.slice(0, textarea.selectionStart);
    const marker = document.createElement('span'); marker.textContent = textarea.value.slice(textarea.selectionStart, textarea.selectionStart + 1) || '\u200b'; mirror.append(marker);
    document.body.append(mirror);
    const caret = marker.getBoundingClientRect().top - mirror.getBoundingClientRect().top;
    mirror.remove();
    return { caret, top: caret - textarea.scrollTop, lineHeight: parseFloat(style.lineHeight), viewport: textarea.clientHeight, scrollTop: textarea.scrollTop, scrollLeft: textarea.scrollLeft, selected: textarea.value.slice(textarea.selectionStart, textarea.selectionStart + 35), offset: textarea.selectionStart };
  });
  // Browser-owned caret scrolling independently verifies the target was visible already.
  await source().press('ArrowRight');
  const browser = await source().evaluate(textarea => ({ scrollTop: textarea.scrollTop, scrollLeft: textarea.scrollLeft }));
  assert.ok(Math.abs(browser.scrollTop - geometry.scrollTop) <= geometry.lineHeight * 2, `Browser had to reveal the caret vertically: ${JSON.stringify({ geometry, browser })}`);
  assert.ok(Math.abs(browser.scrollLeft - geometry.scrollLeft) <= geometry.lineHeight * 2, `Browser had to reveal the caret horizontally: ${JSON.stringify({ geometry, browser })}`);
  await source().press('ArrowLeft');
  return geometry;
}
function visible(result) {
  measurements.push(result);
  assert.ok(result.top >= -1 && result.top + (result.lineHeight || 30) < result.viewport, `Target is outside viewport: ${JSON.stringify(result)}`);
}
async function preference(section, label, value) {
  await nativeMenu('preferences');
  const panel = page.getByRole('dialog', { name: '偏好设置', exact: true });
  await panel.getByRole('button', { name: section, exact: true }).click();
  const field = panel.getByLabel(label, { exact: true });
  if (typeof value === 'boolean') await field.setChecked(value);
  else { await field.fill(String(value)); await field.press('Tab'); }
  await panel.getByText('已自动保存到本机', { exact: true }).waitFor();
  await panel.getByRole('button', { name: '完成', exact: false }).click();
  await panel.waitFor({ state: 'hidden' });
}
try {
  if (tauri) {
    qa = await openQaWindow(tauri, { root: temporary, workspace, profile: environment.INKSTONE_USER_DATA, args: [wrappedFile] });
    page = qa.page;
  } else {
    app = await electron.launch({ executablePath: process.env.INKSTONE_TEST_EXE || require('electron'), args: process.env.INKSTONE_TEST_EXE ? [] : [root], env: environment, timeout: 45000 });
    page = await app.firstWindow();
  }
  page.setDefaultTimeout(20000);
  page.on('pageerror', error => rendererErrors.push(error.message));
  await page.getByRole('textbox', { name: '文稿编辑器', exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('button.save-button')?.disabled);
  await step('Rendered long document reaches a distant heading', async () => {
    await chooseHeading('第46章 定位标记'); visible(await richGeometry('第46章 定位标记'));
  });
  await step('Rendered repeated heading click scrolls again without changing text', async () => {
    await page.locator('#document-scroll').evaluate(node => { node.style.scrollBehavior = 'auto'; node.scrollTop = 0; });
    await chooseHeading('第46章 定位标记'); visible(await richGeometry('第46章 定位标记'));
  });
  await step('Document rail click, drag and thumb follow rendered and source scrolling', async () => {
    // The rail is interactive immediately; the optional Markdown canvas can draw later.
    const rail = page.locator('.document-scroll-rail[role="scrollbar"]');
    const measure = selector => page.evaluate(selector => {
      const scroll = document.querySelector(selector);
      const track = document.querySelector('.document-scroll-rail[role="scrollbar"]');
      const thumb = track.querySelector('.document-scroll-thumb');
      const box = track.getBoundingClientRect(), handle = thumb.getBoundingClientRect();
      const range = scroll.scrollHeight - scroll.clientHeight;
      return {
        range, progress: scroll.scrollTop / range,
        thumbProgress: (handle.top - box.top) / (box.height - handle.height),
        ariaProgress: Number(track.getAttribute('aria-valuenow')) / 100,
        track: { x: box.x, y: box.y, width: box.width, height: box.height },
        thumb: { y: handle.y, height: handle.height },
      };
    }, selector);
    const waitForProgress = (selector, expected) => page.waitForFunction(({ selector, expected }) => {
      const scroll = document.querySelector(selector);
      const track = document.querySelector('.document-scroll-rail[role="scrollbar"]');
      const thumb = track?.querySelector('.document-scroll-thumb');
      if (!scroll || !track || !thumb) return false;
      const range = scroll.scrollHeight - scroll.clientHeight;
      const box = track.getBoundingClientRect(), handle = thumb.getBoundingClientRect();
      if (range <= 0 || box.height <= handle.height) return false;
      return Math.abs(scroll.scrollTop / range - expected) < 0.05
        && Math.abs((handle.top - box.top) / (box.height - handle.height) - expected) < 0.05
        && Math.abs(Number(track.getAttribute('aria-valuenow')) / 100 - expected) < 0.05;
    }, { selector, expected });

    for (const [mode, selector] of [['rendered', '#document-scroll'], ['source', 'textarea.source-editor']]) {
      await setSource(mode === 'source');
      await rail.waitFor({ state: 'visible' });
      await rail.locator('.document-scroll-thumb').waitFor({ state: 'visible' });
      const scroller = page.locator(selector);
      await scroller.evaluate(node => { node.style.scrollBehavior = 'auto'; node.scrollTop = 0; });
      await waitForProgress(selector, 0);
      const start = await measure(selector);
      assert.ok(start.range > 1000 && start.track.height > start.thumb.height + 40, `${mode} needs a scrollable document: ${JSON.stringify(start)}`);
      const x = start.track.x + start.track.width / 2;
      const clickY = start.track.y + start.track.height * 0.35;
      assert.ok(clickY > start.thumb.y + start.thumb.height, `${mode} rail click must be below the thumb`);
      const clickProgress = (clickY - start.track.y - start.thumb.height / 2) / (start.track.height - start.thumb.height);
      await page.mouse.click(x, clickY);
      await waitForProgress(selector, clickProgress);
      const clicked = await measure(selector);
      assert.ok(clicked.thumb.y > start.thumb.y + 30, `${mode} thumb did not move after clicking the rail`);

      const dragProgress = 0.8;
      const targetY = clicked.track.y + clicked.thumb.height / 2 + (clicked.track.height - clicked.thumb.height) * dragProgress;
      await page.mouse.move(x, clicked.thumb.y + clicked.thumb.height / 2);
      await page.mouse.down();
      try { await page.mouse.move(x, targetY, { steps: 8 }); }
      finally { await page.mouse.up(); }
      await waitForProgress(selector, dragProgress);
      const dragged = await measure(selector);
      assert.ok(dragged.thumb.y > clicked.thumb.y + 30, `${mode} thumb did not move after dragging`);

      await scroller.evaluate(node => { node.scrollTop = (node.scrollHeight - node.clientHeight) * 0.15; });
      await waitForProgress(selector, 0.15);
      measurements.push({ name: `${mode} rail`, clicked, dragged, afterScroll: await measure(selector) });
    }
  });
  await step('Immersive mode hides the rail while the same text remains scrollable', async () => {
    await setSource(true);
    const body = page.locator('textarea.source-editor');
    const track = page.locator('.document-scroll-rail');
    await track.waitFor({ state: 'visible' });
    await body.focus();
    await page.keyboard.press('F8');
    await page.locator('.app.focus-mode').waitFor();
    assert.equal(await track.count(), 0);
    const before = await body.evaluate(node => node.scrollTop);
    await body.hover();
    await page.mouse.wheel(0, 720);
    await page.waitForFunction(before => document.querySelector('textarea.source-editor').scrollTop > before, before);
    const scrolled = await body.evaluate(node => node.scrollTop);
    await page.keyboard.press('F8');
    await track.waitFor({ state: 'visible' });
    assert.ok(await body.evaluate(node => node.scrollTop) > 0);
    measurements.push({ name: 'immersive scroll', before, scrolled });
  });
  await step('Source wrapped paragraphs reach the exact heading and visible line', async () => {
    await setSource(true); await chooseHeading('第46章 定位标记');
    const geometry = await sourceGeometry(); assert.match(geometry.selected, /^## 第46章 定位标记/); visible(geometry);
  });
  await step('Source layout changes honor large font and narrower viewport', async () => {
    await preference('编辑器', '源码字号', 22);
    await page.setViewportSize({ width: 1200, height: 820 });
    await chooseHeading('第35章 定位标记'); visible(await sourceGeometry());
  });
  await step('Source search reveals a distant match and keeps focus in the search field', async () => {
    await nativeMenu('find');
    const field = page.getByRole('textbox', { name: '查找内容', exact: true });
    await field.fill('第48章 定位标记'); await sleep(200);
    assert.equal(await field.evaluate(node => node === document.activeElement), true);
    const geometry = await sourceGeometry(); assert.match(geometry.selected, /^第48章 定位标记/); visible(geometry);
    await page.getByRole('button', { name: '关闭查找 · Esc', exact: true }).click();
  });
  await step('Source navigation honors no-wrap layout', async () => {
    await preference('编辑器', '源码自动换行', false);
    await chooseHeading('第43章 定位标记'); visible(await sourceGeometry());
  });
  await step('Sidebar source outline works beyond 5000 lines with gutter hidden', async () => {
    await page.getByRole('tab', { name: '文稿', exact: true }).click();
    if (qa) await page.locator('[data-file-scope="workspace"]').click();
    await page.getByRole('button', { name: '02 多行', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('button.save-button')?.disabled);
    await setSource(true);
    await preference('编辑器', '源码自动换行', true);
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.getByRole('tab', { name: '大纲', exact: true }).click();
    await chooseHeading('多行末章');
    const geometry = await sourceGeometry(); assert.match(geometry.selected, /^## 多行末章/); visible(geometry);
    assert.equal(await page.locator('.source-gutter').count(), 0);
    await page.screenshot({ path: path.join(output, 'outline-long-source.png') });
  });
  await step('Unwrapped source search reveals matches horizontally as well as vertically', async () => {
    await page.getByRole('tab', { name: '文稿', exact: true }).click();
    await page.getByRole('button', { name: '03 横向', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('button.save-button')?.disabled);
    await setSource(true); await preference('编辑器', '源码自动换行', false);
    await nativeMenu('find'); await page.getByRole('textbox', { name: '查找内容', exact: true }).fill('横向目标'); await sleep(200);
    const geometry = await sourceGeometry(); assert.match(geometry.selected, /^横向目标/); assert.ok(geometry.scrollLeft > 10000); visible(geometry);
  });
  await step('Navigation preserves raw files, clean status and renderer health', async () => {
    assert.equal(await fs.readFile(wrappedFile, 'utf8'), wrapped); assert.equal(await fs.readFile(linesFile, 'utf8'), lines);
    assert.equal(await page.locator('.unsaved-dot').count(), 0); assert.deepEqual(rendererErrors, []);
  });
} catch (error) { results.push({ name: 'Harness setup', status: 'failed', error: error.stack }); console.error(error); }
finally {
  if (qa) await qa.stop();
  if (app) await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  const report = { executable: tauri || process.env.INKSTONE_TEST_EXE || 'development Electron', temporary, webview2: qa?.host.browser.version, scaleFactor: qa?.host.scaleFactor, characters: wrapped.length, sourceLines: lines.split('\n').length, results, measurements, rendererErrors };
  const reportName = qa ? 'outline-long-tauri.json' : process.env.INKSTONE_TEST_EXE ? 'outline-long-packaged.json' : 'outline-long-results.json';
  await fs.writeFile(path.join(output, reportName), JSON.stringify(report, null, 2));
  if (results.some(result => result.status !== 'passed')) process.exitCode = 1;
}
