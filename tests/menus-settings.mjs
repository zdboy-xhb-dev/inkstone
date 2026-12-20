import { selectSetting } from './settings-choice.mjs';
// Electron end-to-end evidence. Native dialog decisions are queued; renderer,
// native menu callbacks, keyboard dispatch, IPC, file writes and PDF printing run.
// API references: https://playwright.dev/docs/api/class-electron
// https://www.electronjs.org/docs/latest/api/menu
// https://www.electronjs.org/docs/latest/api/web-contents#contentssendinputeventinputevent
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { openQaWindow } from './tauri-qa-session.mjs';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tauri = process.env.INKSTONE_TEST_TAURI;
const output = path.resolve(process.env.INKSTONE_TEST_OUTPUT || path.join(root, 'test-results'));
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-menus-settings-'));
const workspace = path.join(temporary, '文稿');
const userData = path.join(temporary, 'user-data');
await fs.mkdir(output, { recursive: true });
await fs.mkdir(workspace);
const initialFile = path.join(workspace, '01 菜单与设置.md');
const original = '# 菜单与设置\n\nplain selection text\n\nA **bold** copy\n\n## 末尾\n\n保持原文。\n';
await fs.writeFile(initialFile, original, 'utf8');
const defaults = JSON.parse(await fs.readFile(path.join(root, 'shared', 'preferences.json'), 'utf8'));
const environment = { ...process.env, INKSTONE_USER_DATA: userData, INKSTONE_WORKSPACE: workspace };
delete environment.ELECTRON_RUN_AS_NODE;
delete environment.INKSTONE_DEV_URL;
const results = [];
const rendererErrors = [];
const rendererConsoleErrors = [];
const failedRequests = [];
const remoteRequests = [];
const measurements = {};
let app, qa;
let page;
let launchNumber = 0;
let currentStep = '';
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const panel = () => page.getByRole('dialog', { name: '偏好设置', exact: true });
const source = () => page.getByRole('textbox', { name: 'Markdown 源码', exact: true });
const editor = () => page.getByRole('textbox', { name: '文稿编辑器', exact: true });

async function until(predicate, message, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { const value = await predicate(); if (value) return value; await delay(50); }
  throw new Error(message);
}
async function step(name, operation) {
  currentStep = name;
  console.log(`RUN ${name}`);
  const start = Date.now();
  try { await operation(); results.push({ name, status: 'passed', milliseconds: Date.now() - start }); console.log(`PASS ${name}`); }
  catch (error) {
    results.push({ name, status: 'failed', milliseconds: Date.now() - start, error: error.stack });
    if (!qa) throw error;
    console.error(`FAIL ${name}: ${error.message}`);
    await page.screenshot({ path: path.join(output, `menus-settings-failure-${results.length}.png`), timeout: 3000 }).catch(() => {});
  }
}
async function queue(type, value) {
  if (qa) return qa.answer({ kind: type, path: value.canceled ? null : value.filePath || value.filePaths[0] });
  const key = type === 'image' ? 'open' : type.startsWith('export-') ? 'save' : type;
  await app.evaluate((_electron, input) => globalThis.__inkstoneMenusDialogs[input.key].push(input.value), { key, value });
}
function findMenu(items, id) {
  for (const item of items) {
    if (item.id === id) return item;
    const nested = item.children && findMenu(item.children, id);
    if (nested) return nested;
  }
  return null;
}
async function menuItem(id) {
  if (qa) return findMenu((await qa.snapshot()).menus, id);
  return app.evaluate(({ Menu }, id) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(id);
    return item ? { id: item.id, label: item.label, enabled: item.enabled, checked: item.checked, type: item.type } : null;
  }, id);
}
async function menu(id) {
  if (qa) return qa.menu(id);
  await app.evaluate(({ Menu, BrowserWindow }, id) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(id);
    if (!item) throw new Error(`Missing native menu item: ${id}`);
    if (!item.enabled) throw new Error(`Native menu item disabled: ${id}`);
    item.click(item, BrowserWindow.getAllWindows()[0], {});
  }, id);
}
async function nativeKey(keyCode, modifiers = []) {
  if (qa) return page.keyboard.press([...modifiers.map(name => ({ control: 'Control', alt: 'Alt', shift: 'Shift' })[name]), keyCode.toLowerCase()].join('+'));
  await app.evaluate(({ BrowserWindow }, input) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.focus();
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: input.keyCode, modifiers: input.modifiers });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: input.keyCode, modifiers: input.modifiers });
  }, { keyCode, modifiers });
}
async function cleanToast() {
  const close = page.locator('.toast').getByRole('button', { name: '关闭提示', exact: true });
  if (await close.count()) {
    if (await panel().isVisible()) await close.waitFor({ state: 'hidden', timeout: 13000 });
    else await close.click();
  }
}
async function openSettings(section = '文件', keyboard = false) {
  if (!await panel().isVisible()) {
    await cleanToast();
    if (keyboard) await nativeKey(',', ['control']);
    else await menu('preferences');
  }
  await panel().waitFor();
  await panel().getByRole('button', { name: section, exact: true }).click();
}
async function closeSettings(escape = false) {
  if (escape) await page.keyboard.press('Escape');
  else await panel().getByRole('button', { name: '完成', exact: false }).click();
  await panel().waitFor({ state: 'hidden' });
}
async function pref(key, expected) {
  return until(async () => (await page.evaluate(() => window.inkstone.getPreferences()))[key] === expected, `Preference ${key} did not become ${JSON.stringify(expected)}`);
}
async function number(label, value, key, expected = value) {
  await panel().getByLabel(label, { exact: true }).fill(String(value));
  await panel().getByLabel(label, { exact: true }).press('Tab');
  await pref(key, expected);
  await panel().getByText('已自动保存到本机', { exact: true }).waitFor();
}
async function toggle(label, value, key) {
  await panel().getByLabel(label, { exact: true }).setChecked(value);
  await pref(key, value);
  await panel().getByText('已自动保存到本机', { exact: true }).waitFor();
}
async function select(label, value, key, expected = value) {
  await selectSetting(panel().getByRole('combobox', { name: label, exact: true }), value);
  await pref(key, expected);
  await panel().getByText('已自动保存到本机', { exact: true }).waitFor();
}
async function ensureSource() {
  if (!await source().isVisible()) await menu('source');
  await source().waitFor();
}
async function ensureRich() {
  if (await source().isVisible()) await menu('source');
  await editor().waitFor();
}
async function selectEditorText(text) {
  await page.evaluate(text => {
    const instance = document.querySelector('.tiptap')?.editor;
    if (!instance) throw new Error('Tiptap editor unavailable');
    let selection;
    instance.state.doc.descendants((node, position) => {
      if (selection || !node.isText) return;
      const offset = node.text.indexOf(text);
      if (offset !== -1) selection = { from: position + offset, to: position + offset + text.length };
    });
    if (!selection) throw new Error(`Selection text not found: ${text}`);
    instance.chain().focus().setTextSelection(selection).run();
  }, text);
}
async function saveCurrent(file, predicate) {
  await menu('save');
  const value = await until(async () => { try { const value = await fs.readFile(file, 'utf8'); return predicate(value) ? value : false; } catch { return false; } }, `Expected saved Markdown in ${file}`);
  await page.locator('.document-context').getByText('所有更改已保存', { exact: true }).waitFor();
  return value;
}
async function openFile(file) {
  await queue('open', { canceled: false, filePaths: [file] });
  await menu('open');
  await until(async () => await page.locator('.current-file-name').innerText() === path.basename(file), `File not opened: ${file}`);
  await page.waitForFunction(() => !document.querySelector('button.save-button')?.disabled);
}
async function screenshot(name, width = 1440, height = 900) {
  await page.setViewportSize({ width, height });
  await cleanToast();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: path.join(output, `menus-settings-${name}.png`) });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `Document overflow in ${name}`);
  if (await panel().isVisible()) assert.equal(await panel().evaluate(element => element.scrollWidth <= element.clientWidth), true, `Settings overflow in ${name}`);
}
async function nativeMenuSnapshot() {
  if (qa) {
    const state = await qa.snapshot();
    return { menuBarVisible: state.menuVisible, items: state.menus };
  }
  return app.evaluate(({ Menu, BrowserWindow }) => {
    const serialize = menu => menu.items.map(item => ({ id: item.id, label: item.label, type: item.type, role: item.role, enabled: item.enabled, checked: item.checked, accelerator: item.accelerator, visible: item.visible, ...(item.submenu ? { submenu: serialize(item.submenu) } : {}) }));
    return { menuBarVisible: BrowserWindow.getAllWindows()[0].isMenuBarVisible(), items: serialize(Menu.getApplicationMenu()) };
  });
}
async function launch() {
  launchNumber++;
  const attach = window => {
    window.on('pageerror', error => rendererErrors.push({ launch: launchNumber, message: error.message }));
    window.on('console', message => { if (message.type() === 'error') rendererConsoleErrors.push({ launch: launchNumber, step: currentStep, message: message.text(), location: message.location() }); });
    window.on('requestfailed', request => failedRequests.push({ launch: launchNumber, step: currentStep, url: request.url(), error: request.failure()?.errorText }));
    window.on('request', request => {
      const { protocol, hostname } = new URL(request.url());
      const local = ['127.0.0.1', 'localhost', 'tauri.localhost', 'ipc.localhost', 'inkstone-export.localhost'];
      if (['http:', 'https:'].includes(protocol) && !local.includes(hostname)) remoteRequests.push({ launch: launchNumber, url: request.url() });
    });
  };
  if (tauri) {
    qa = await openQaWindow(tauri, { root: temporary, workspace, profile: userData });
    page = qa.page;
    measurements.host = { browser: qa.host.browser.version, scaleFactor: qa.host.scaleFactor };
    page.context().on('page', attach);
  } else {
    app = await electron.launch({ executablePath: process.env.INKSTONE_TEST_EXE || require('electron'), args: process.env.INKSTONE_TEST_EXE ? [] : [root], env: environment, timeout: 45000 });
    app.on('window', attach);
    page = await app.firstWindow();
    await app.evaluate(({ dialog, BrowserWindow, ipcMain }) => {
      globalThis.__inkstoneMenusDialogs = { open: [], save: [], message: [] };
      globalThis.__inkstoneMenusKeys = [];
      globalThis.__inkstoneMenusStates = [];
      ipcMain.on('menu:state', (_event, value) => globalThis.__inkstoneMenusStates.push(value));
      dialog.showOpenDialog = async () => globalThis.__inkstoneMenusDialogs.open.shift() || { canceled: true, filePaths: [] };
      dialog.showSaveDialog = async () => globalThis.__inkstoneMenusDialogs.save.shift() || { canceled: true };
      dialog.showMessageBox = async () => globalThis.__inkstoneMenusDialogs.message.shift() || { response: 2 };
      BrowserWindow.getAllWindows()[0].webContents.on('before-input-event', (_event, input) => globalThis.__inkstoneMenusKeys.push({ type: input.type, key: input.key, control: input.control }));
    });
  }
  attach(page);
  page.setDefaultTimeout(10000);
  await editor().waitFor();
  await page.evaluate(() => { window.__inkstoneObservedMenuActions = []; window.inkstone.onMenuAction(action => window.__inkstoneObservedMenuActions.push(action)); });
}
async function stop() {
  if (qa) { await qa.close(); qa = null; }
  if (app) { await app.evaluate(({ app }) => app.exit(0)); app = null; }
}

try {
  await launch();
  await step('Seven native menus, complete callbacks and visible Windows menu bar', async () => {
    const snapshot = await nativeMenuSnapshot();
    assert.deepEqual(snapshot.items.map(item => item.label.replace(/\(&.\)/g, '')), ['文件', '编辑', '段落', '格式', '视图', '主题', '帮助']);
    assert.equal(snapshot.menuBarVisible, true);
    for (const id of ['new', 'open', 'save', 'preferences', 'copy-markdown', 'heading:1', 'format:bold', 'source', 'theme:newsprint', 'about']) assert.ok(await menuItem(id), id);
    await fs.writeFile(path.join(output, 'menus-settings-native-menu.json'), JSON.stringify(snapshot, null, 2));
    assert.equal(await page.locator('.current-file-name').innerText(), path.basename(initialFile));
  });

  await step('Ctrl+comma opens seven settings sections, all labelled fields, search and focus trap', async () => {
    await openSettings('文件', true);
    assert.deepEqual(await panel().locator('.pref-navigation-item').allTextContents(), ['文件', '编辑器', '图像', 'Markdown', '导出', '外观', '通用']);
    let fields = 0;
    for (const name of ['文件', '编辑器', '图像', 'Markdown', '导出', '外观', '通用']) {
      await panel().getByRole('button', { name, exact: true }).click();
      fields += await panel().locator('.pref-setting-row').count();
      assert.equal(await panel().locator('.pref-setting-row input, .pref-setting-row [role=combobox]').evaluateAll(elements => elements.every(element => element.labels?.length > 0)), true, `Missing field labels in ${name}`);
    }
    assert.equal(fields, Object.keys(defaults).length);
    await panel().getByRole('searchbox', { name: '搜索设置', exact: true }).fill('自动保存');
    assert.equal(await panel().getByLabel('自动保存', { exact: true }).count(), 1);
    assert.equal(await panel().getByLabel('自动保存等待时间', { exact: true }).count(), 1);
    await panel().getByRole('searchbox', { name: '搜索设置', exact: true }).fill('Mermaid');
    await panel().getByText(/数学公式、Mermaid 图表/).waitFor();
    await panel().getByRole('searchbox', { name: '搜索设置', exact: true }).fill('no-such-setting-9821');
    await panel().getByRole('heading', { name: '没有找到相关设置', exact: true }).waitFor();
    await panel().getByRole('button', { name: '清空搜索，查看全部分组', exact: true }).click();
    await panel().getByRole('button', { name: '文件', exact: true }).click();
    await panel().getByRole('searchbox', { name: '搜索设置', exact: true }).focus();
    for (let index = 0; index < 24; index++) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.querySelector('.pref-dialog').contains(document.activeElement)), true, `Focus escaped settings at Tab ${index}`);
    }
    await screenshot('files-1440');
  });

  await step('Appearance changes font, leading and independent Newsprint theme without dirtying raw Markdown', async () => {
    await openSettings('外观');
    assert.equal(await panel().getByLabel('主题', { exact: true }).locator('option').count(), 7);
    await number('正文字号', 22, 'fontSize');
    await number('正文行高', 2.2, 'lineHeight');
    await select('主题', 'newsprint', 'theme');
    await screenshot('appearance-1440');
    await closeSettings(true);
    const appearance = await editor().evaluate(element => ({ fontSize: getComputedStyle(element).fontSize, lineHeight: getComputedStyle(element).lineHeight, preset: document.documentElement.dataset.preset, canvas: getComputedStyle(document.documentElement).getPropertyValue('--canvas').trim() }));
    assert.equal(appearance.fontSize, '22px');
    assert.ok(Math.abs(parseFloat(appearance.lineHeight) - 48.4) < .1);
    assert.equal(appearance.preset, 'newsprint');
    assert.equal(appearance.canvas, '#f4eedf');
    assert.equal(await fs.readFile(initialFile, 'utf8'), original);
    assert.equal(await page.locator('.unsaved-dot').count(), 0);
    assert.equal(qa ? (await qa.snapshot()).nativeState.dirty : await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle().startsWith('●')), false);
    measurements.appearance = appearance;
  });

  await step('Source font, four-space Tab, wrapping and line numbers respond to real settings', async () => {
    await openSettings('编辑器');
    await number('源码字号', 18, 'sourceFontSize');
    await select('Tab 缩进宽度', '4', 'tabSize', 4);
    await toggle('源码自动换行', false, 'sourceWordWrap');
    await toggle('显示源码行号', true, 'sourceLineNumbers');
    await screenshot('editor-1440');
    await closeSettings();
    await ensureSource();
    assert.equal(await source().evaluate(element => getComputedStyle(element).fontSize), '18px');
    assert.equal(await source().getAttribute('wrap'), 'off');
    assert.ok(await page.locator('.source-gutter').isVisible());
    await source().focus();
    await source().evaluate(element => element.setSelectionRange(element.value.length, element.value.length));
    const prior = await source().inputValue();
    await page.keyboard.press('Tab');
    assert.equal(await source().inputValue(), prior + '    ');
    await saveCurrent(initialFile, value => value.endsWith('    '));
    await openSettings('编辑器');
    await toggle('显示源码行号', false, 'sourceLineNumbers');
    await toggle('源码自动换行', true, 'sourceWordWrap');
    await closeSettings();
    assert.equal(await page.locator('.source-gutter').count(), 0);
    assert.equal(await source().getAttribute('wrap'), 'soft');
    await openSettings('编辑器');
    await toggle('显示源码行号', true, 'sourceLineNumbers');
    await closeSettings();
  });

  await step('General settings apply native always-on-top and menu auto-hide flags', async () => {
    await openSettings('通用');
    await toggle('窗口始终置顶', true, 'alwaysOnTop');
    await toggle('自动隐藏菜单栏', true, 'autoHideMenuBar');
    if (qa) {
      assert.equal((await nativeMenuSnapshot()).menuBarVisible, false);
      assert.equal((await menuItem('always-on-top')).checked, true);
    } else assert.deepEqual(await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; return { alwaysOnTop: window.isAlwaysOnTop(), autoHide: window.isMenuBarAutoHide() }; }), { alwaysOnTop: true, autoHide: true });
    await toggle('窗口始终置顶', false, 'alwaysOnTop');
    await toggle('自动隐藏菜单栏', false, 'autoHideMenuBar');
    assert.equal((await nativeMenuSnapshot()).menuBarVisible, true);
    await closeSettings();
  });

  await step('Native heading and format commands update selected content and checked state; Ctrl+B toggles once', async () => {
    await ensureRich();
    await selectEditorText('plain selection text');
    await menu('heading:2');
    await page.locator('.tiptap h2', { hasText: 'plain selection text' }).waitFor();
    await until(async () => (await menuItem('heading:2')).checked, 'Heading native checked state did not update');
    await selectEditorText('selection');
    assert.equal((await menuItem('format:bold')).checked, false);
    await nativeKey('B', ['control']);
    await page.locator('.tiptap h2 strong', { hasText: 'selection' }).waitFor();
    await until(async () => (await menuItem('format:bold')).checked, 'Bold native checked state did not update');
    await delay(180);
    assert.equal(await page.locator('.tiptap h2 strong', { hasText: 'selection' }).count(), 1, 'Ctrl+B was handled twice');
    await nativeKey('B', ['control']);
    await until(async () => !(await menuItem('format:bold')).checked, 'Second Ctrl+B failed to remove bold');
    assert.equal(await page.locator('.tiptap h2 strong').count(), 0);
    await menu('format:italic');
    await page.locator('.tiptap h2 em', { hasText: 'selection' }).waitFor();
    await until(async () => (await menuItem('format:italic')).checked, 'Italic native checked state did not update');
    await saveCurrent(initialFile, value => value.includes('## plain *selection* text'));
  });

  await step('Copy-as-Markdown preference changes the clipboard adapter contents', async () => {
    await openSettings('编辑器');
    await toggle('默认复制为 Markdown', true, 'copyMarkdownByDefault');
    await closeSettings();
    await selectEditorText('bold');
    await page.waitForFunction(() => document.querySelector('.tiptap')?.contains(document.activeElement));
    await until(async () => (await menuItem('format:bold')).checked, 'Clipboard selection did not reach native menu state');
    if (qa) {
      const read = () => page.evaluate(() => window.inkstone.readClipboard());
      const copyEvent = await editor().evaluate(node => {
        const data = new DataTransfer();
        const event = new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true });
        node.dispatchEvent(event);
        return { text: data.getData('text/plain'), html: data.getData('text/html'), intercepted: event.defaultPrevented };
      });
      assert.deepEqual(copyEvent, { text: '**bold**', html: '', intercepted: true });
      await page.evaluate(() => window.inkstone.writeClipboard({ text: 'inkstone menu clipboard sentinel' }));
      await menu('copy-markdown');
      await until(async () => await read() === '**bold**', 'Copy Markdown did not reach the isolated clipboard');
      await menu('copy-html');
      await until(async () => (await qa.snapshot()).clipboard.htmlBytes > 0, 'Copy HTML did not reach the isolated clipboard');
      const html = await read();
      assert.match(html, /<h1>菜单与设置<\/h1>/);
      assert.match(html, /<strong>bold<\/strong>/);
      await menu('copy-markdown');
      await until(async () => await read() === '**bold**' && (await qa.snapshot()).clipboard.htmlBytes === 0, 'Markdown copy retained stale HTML');
      measurements.clipboard = '**bold**';
      measurements.htmlClipboard = { hasHeading: true, hasBold: true };
      return;
    }
    await app.evaluate(({ clipboard }) => clipboard.writeText('inkstone clipboard sentinel'));
    measurements.copySerialized = await editor().evaluate(element => {
      const instance = element.editor;
      try { return { markdown: instance.markdown.serialize({ type: 'doc', content: instance.state.doc.slice(instance.state.selection.from, instance.state.selection.to).content.toJSON() }) }; }
      catch (error) { return { error: error.stack }; }
    });
    await nativeKey('C', ['control']);
    await until(async () => { measurements.clipboard = await app.evaluate(({ clipboard }) => clipboard.readText()); measurements.copyActions = await page.evaluate(() => window.__inkstoneObservedMenuActions.slice(-8)); measurements.copyState = await app.evaluate(() => globalThis.__inkstoneMenusStates.slice(-2)); measurements.copySelection = await editor().evaluate(element => ({ from: element.editor.state.selection.from, to: element.editor.state.selection.to, text: element.editor.state.doc.textBetween(element.editor.state.selection.from, element.editor.state.selection.to), focused: element.contains(document.activeElement) })); return measurements.clipboard === '**bold**'; }, 'Native Ctrl+C did not copy Markdown to clipboard');
    measurements.clipboard = await app.evaluate(({ clipboard }) => clipboard.readText());
    assert.equal(await app.evaluate(({ clipboard }) => clipboard.has('text/html')), false);
    await app.evaluate(({ clipboard }) => clipboard.writeText('inkstone menu clipboard sentinel'));
    await menu('copy-markdown');
    await until(async () => await app.evaluate(({ clipboard }) => clipboard.readText()) === '**bold**', 'Native Copy as Markdown menu did not write actual clipboard');
    await menu('copy-html');
    await until(async () => await app.evaluate(({ clipboard }) => clipboard.has('text/html')), 'Copy as HTML menu did not write HTML format');
    const htmlClipboard = await app.evaluate(async ({ clipboard }) => {
      const items = await clipboard.read();
      const item = items.find(item => item.types.includes('text/html'));
      return item ? await (await item.getType('text/html')).text() : null;
    });
    assert.match(htmlClipboard, /<h1>菜单与设置<\/h1>/);
    assert.match(htmlClipboard, /<strong>bold<\/strong>/);
    measurements.htmlClipboard = { hasHeading: true, hasBold: true };
    await menu('copy-markdown');
    await until(async () => await app.evaluate(({ clipboard }) => clipboard.readText()) === '**bold**' && !await app.evaluate(({ clipboard }) => clipboard.has('text/html')), 'Markdown copy retained stale HTML format');
  });

  await step('Source mode disables rich heading, formatting and paragraph menu commands', async () => {
    await ensureSource();
    await until(async () => (await menuItem('format:bold')).enabled === false, 'Rich menu did not disable in source mode');
    for (const id of ['heading:0', 'heading:1', 'heading:6', 'format:bold', 'format:italic', 'format:link', 'paragraph:table', 'paragraph:quote']) assert.equal((await menuItem(id)).enabled, false, id);
    assert.equal((await menuItem('source')).checked, true);
    assert.equal((await menuItem('format:image')).enabled, true);
  });

  const autoFile = path.join(workspace, '02 自动保存.md');
  const autoContent = '# 自动保存\n\n一秒后写入文件。\n';
  await step('One-second automatic save writes actual disk content after the configured idle delay', async () => {
    await fs.writeFile(autoFile, '# 自动保存\n', 'utf8');
    await openFile(autoFile);
    await ensureSource();
    await openSettings('文件');
    await toggle('自动保存', true, 'autoSave');
    await number('自动保存等待时间', 1, 'autoSaveDelay', 1000);
    await closeSettings();
    const started = Date.now();
    await source().fill(autoContent);
    await delay(200);
    assert.equal(await fs.readFile(autoFile, 'utf8'), '# 自动保存\n', 'Autosave ignored its idle delay');
    await until(async () => await fs.readFile(autoFile, 'utf8') === autoContent, 'Automatic save did not write to disk', 6000);
    measurements.autoSaveMilliseconds = Date.now() - started;
    await page.locator('.document-context').getByText('所有更改已保存', { exact: true }).waitFor();
  });

  const rescuedFile = path.join(workspace, '03 图像与导出.md');
  await step('Automatic-save external conflicts preserve disk, local buffer and draft', async () => {
    const local = autoContent + '\n本地保留内容\n';
    const external = '# 外部最新版本\n\n不可被自动覆盖。\n';
    await source().fill(local);
    await fs.writeFile(autoFile, external, 'utf8');
    await page.getByRole('alert').filter({ hasText: '外部修改' }).waitFor();
    await delay(1200);
    assert.equal(await fs.readFile(autoFile, 'utf8'), external);
    assert.equal(await source().inputValue(), local);
    const draft = qa ? await qa.invoke('load_draft', { path: autoFile }) : await page.evaluate(file => JSON.parse(localStorage.getItem('inkstone:draft:v1:' + file)), autoFile);
    assert.equal(draft.markdown, local);
    await openSettings('文件');
    await toggle('自动保存', false, 'autoSave');
    await closeSettings();
    await queue('save', { canceled: false, filePath: rescuedFile });
    await menu('save-as');
    await until(async () => { try { return await fs.readFile(rescuedFile, 'utf8') === local; } catch { return false; } }, 'Save As did not preserve conflicting local changes');
    assert.equal(await fs.readFile(autoFile, 'utf8'), external);
  });

  await step('Copy-image settings create a real assets file, relative Markdown and resolved data-URI node view', async () => {
    await openSettings('图像');
    await select('插入本地图片时', 'copy', 'imageInsertAction');
    await panel().getByLabel('素材目录', { exact: true }).fill('assets');
    await panel().getByLabel('素材目录', { exact: true }).press('Tab');
    await pref('imageFolder', 'assets');
    await toggle('优先使用相对路径', true, 'preferRelativeImages');
    await screenshot('images-1440');
    await closeSettings();
    await ensureRich();
    await editor().evaluate(element => { const instance = element.editor; instance.chain().focus('end').run(); });
    const sourceImage = path.join(temporary, 'inkstone.png');
    await fs.copyFile(path.join(root, 'assets', 'inkstone.png'), sourceImage);
    await queue('image', { canceled: false, filePaths: [sourceImage] });
    await menu('format:image');
    await page.locator('.inkstone-image img').waitFor({ state: 'visible' });
    await page.waitForFunction(() => { const image = document.querySelector('.inkstone-image img'); return image?.src.startsWith('data:image/png;base64,') && image.complete && image.naturalWidth > 0; });
    const markdown = await saveCurrent(rescuedFile, value => /!\[inkstone\.png\]\(assets\/.+\.png\)/.test(value));
    const relative = markdown.match(/!\[inkstone\.png\]\((assets\/.+?\.png)\)/)[1];
    assert.deepEqual(await fs.readFile(path.join(workspace, relative)), await fs.readFile(path.join(root, 'assets', 'inkstone.png')));
    assert.ok(!relative.startsWith('/') && !relative.includes('..'));
    measurements.copiedImage = relative;
  });

  const htmlFile = path.join(temporary, 'image-export.html');
  const pdfFile = path.join(temporary, 'letter-landscape.pdf');
  await step('Export settings produce embedded-image HTML and actual Letter landscape PDF MediaBox', async () => {
    await openSettings('导出');
    await select('纸张大小', 'Letter', 'exportPageSize');
    await toggle('横向页面', true, 'exportLandscape');
    await number('正文字号', 15, 'exportFontSize');
    await number('页边距', 12, 'exportMargin');
    await screenshot('export-1440');
    await closeSettings();
    await queue('export-html', { canceled: false, filePath: htmlFile });
    await menu('export-html');
    const html = await until(async () => { try { return await fs.readFile(htmlFile, 'utf8'); } catch { return false; } }, 'HTML export missing');
    assert.match(html, /<img[^>]+src="data:image\/png;base64,/);
    assert.match(html, qa ? /@page\{size:279\.4mm 215\.9mm;margin:12mm\}/ : /@page\{size:Letter landscape;margin:12mm\}/);
    const printBody = html.match(qa ? /@media print\s*\{\s*article\s*\{[^{}]*\}\s*body\s*\{([^{}]*)\}/ : /@media print\s*\{\s*body\s*\{([^{}]*)\}/);
    const fontSizes = [...(printBody?.[1] ?? '').matchAll(/(?:^|;)\s*font-size\s*:\s*([^;]*)/g)];
    assert.deepEqual(fontSizes.map(([, value]) => value.trim()), ['15pt'], 'Print body font-size must be 15pt');
    assert.ok(!html.includes('src="assets/'));
    await queue('export-pdf', { canceled: false, filePath: pdfFile });
    await menu('export-pdf');
    const bytes = await until(async () => { try { const bytes = await fs.readFile(pdfFile); return bytes.subarray(0, 5).toString() === '%PDF-' ? bytes : false; } catch { return false; } }, 'PDF export missing', 20000);
    assert.ok(bytes.length > 5000);
    const match = bytes.toString('latin1').match(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/);
    assert.ok(match, 'PDF MediaBox was not found');
    const width = Number(match[1]), height = Number(match[2]);
    assert.ok(width > height, 'PDF ignored landscape setting');
    assert.ok(Math.abs(width - 792) < 2 && Math.abs(height - 612) < 2, `Unexpected Letter MediaBox ${width} × ${height}`);
    measurements.pdf = { width, height, bytes: bytes.length };
    await fs.copyFile(htmlFile, path.join(output, 'menus-settings-image-export.html'));
    await fs.copyFile(pdfFile, path.join(output, 'menus-settings-letter-landscape.pdf'));
  });

  await step('Settings are responsive at 1440, 1024 and 390 pixels with no horizontal overflow', async () => {
    for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
      await page.setViewportSize({ width, height });
      for (const section of ['文件', '外观', '编辑器', '导出']) {
        await openSettings(section);
        await screenshot(`${({ 文件: 'files', 外观: 'appearance', 编辑器: 'editor', 导出: 'export' })[section]}-${width}`, width, height);
      }
      await closeSettings();
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await step('Invalid numeric and external image-directory edits remain inline and never persist', async () => {
    await openSettings('外观');
    await panel().getByLabel('正文字号', { exact: true }).fill('99');
    await panel().getByLabel('正文字号', { exact: true }).press('Tab');
    assert.equal(await panel().getByLabel('正文字号', { exact: true }).getAttribute('aria-invalid'), 'true');
    await panel().getByRole('alert').filter({ hasText: '12–32' }).waitFor();
    assert.equal((await page.evaluate(() => window.inkstone.getPreferences())).fontSize, 22);
    await panel().getByRole('button', { name: '图像', exact: true }).click();
    await panel().getByLabel('素材目录', { exact: true }).fill('../outside');
    await panel().getByLabel('素材目录', { exact: true }).press('Tab');
    await panel().getByRole('alert').filter({ hasText: '目录不能包含上级路径' }).waitFor();
    assert.equal((await page.evaluate(() => window.inkstone.getPreferences())).imageFolder, 'assets');
    await panel().getByLabel('素材目录', { exact: true }).fill('assets');
    await closeSettings();
  });

  await step('Restart preserves external last document, theme and font; Restore Defaults requires confirmation', async () => {
    await ensureRich();
    await saveCurrent(rescuedFile, value => value.includes('assets/'));
    const externalRestore = path.join(temporary, '工作区外单文件.md');
    await fs.writeFile(externalRestore, '# 工作区外单文件\n\n重新启动后仍应恢复。\n', 'utf8');
    await openFile(externalRestore);
    await stop();
    await launch();
    await until(async () => await page.locator('.current-file-name').innerText() === path.basename(externalRestore), 'Restart did not restore last document outside workspace');
    assert.equal(await page.locator('html').getAttribute('data-preset'), 'newsprint');
    assert.equal(await editor().evaluate(element => getComputedStyle(element).fontSize), '22px');
    assert.equal(await panel().count(), 0);
    await openFile(rescuedFile);
    await openSettings('外观', true);
    assert.equal(await panel().getByLabel('正文字号', { exact: true }).inputValue(), '22');
    const diskBefore = await fs.readFile(rescuedFile, 'utf8');
    await panel().getByRole('button', { name: '恢复默认', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: '恢复默认设置？', exact: true });
    await confirm.waitFor();
    await confirm.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal((await page.evaluate(() => window.inkstone.getPreferences())).fontSize, 22);
    await panel().getByRole('button', { name: '恢复默认', exact: true }).click();
    await confirm.getByRole('button', { name: '恢复默认', exact: true }).click();
    await pref('theme', defaults.theme);
    assert.deepEqual(await page.evaluate(() => window.inkstone.getPreferences()), defaults);
    await closeSettings();
    assert.equal(await page.locator('html').getAttribute('data-preset'), 'paper');
    assert.equal(await editor().evaluate(element => getComputedStyle(element).fontSize), '16px');
    assert.equal(await fs.readFile(rescuedFile, 'utf8'), diskBefore);
    assert.equal(await page.locator('.unsaved-dot').count(), 0);
    assert.equal(await panel().count(), 0);
  });

  await step('No renderer exceptions or remote network requests across editing, exports and restart', async () => {
    assert.deepEqual(rendererErrors, []);
    assert.deepEqual(rendererConsoleErrors, []);
    assert.deepEqual(failedRequests, []);
    assert.deepEqual(remoteRequests, []);
    if (!qa) measurements.nativeKeyEvents = await app.evaluate(() => globalThis.__inkstoneMenusKeys);
    await fs.writeFile(path.join(output, 'menus-settings-native-menu-final.json'), JSON.stringify(await nativeMenuSnapshot(), null, 2));
  });
  await stop();
} catch (error) {
  console.error(error.stack);
  if (page && !page.isClosed()) await page.screenshot({ path: path.join(output, 'menus-settings-failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (qa) await qa.stop();
  if (app) await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  const report = JSON.stringify({ temporary, executable: tauri || process.env.INKSTONE_TEST_EXE || 'development Electron', results, measurements, rendererErrors, rendererConsoleErrors, failedRequests, remoteRequests }, null, 2);
  const variant = tauri ? 'tauri' : process.env.INKSTONE_TEST_EXE ? 'packaged' : 'development';
  if (!tauri) await fs.writeFile(path.join(output, 'menus-settings-results.json'), report);
  await fs.writeFile(path.join(output, `menus-settings-${variant}-results.json`), report);
  if (results.some(result => result.status === 'failed')) process.exitCode = 1;
  console.log(`Menus/settings evidence: ${output}`);
  console.log(`Retained isolated workspace/userdata: ${temporary}`);
}
