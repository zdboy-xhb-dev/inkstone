// Real Electron integration tests; API: https://playwright.dev/docs/api/class-electron
// Native dialog *choices* are queued, while all UI, IPC, file I/O and printing run normally.
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { openQaWindow, until } from './tauri-qa-session.mjs';
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tauri = process.env.INKSTONE_TEST_TAURI;
const output = path.resolve(process.env.INKSTONE_TEST_OUTPUT || path.join(root, 'test-results'));
await fs.mkdir(output, { recursive: true });
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-e2e-'));
const workspace = path.join(temporary, '文稿');
await fs.cp(path.join(root, 'samples'), workspace, { recursive: true });
const unusualFile = path.join(workspace, '04 原文保真.md');
const unusualText = '---\ntitle: 原文\n---\n\n# 原文保真\n\n$$x^2$$\n\n[^1]: 脚注\n';
await fs.writeFile(unusualFile, unusualText, 'utf8');
const environment = { ...process.env, INKSTONE_USER_DATA: path.join(temporary, 'user-data'), INKSTONE_WORKSPACE: workspace };
delete environment.ELECTRON_RUN_AS_NODE;
delete environment.INKSTONE_DEV_URL;
const results = [];
const errors = [];
let app, qa;
let page;
async function step(name, fn) {
  try { await fn(); results.push({ name, status: 'passed' }); console.log(`PASS ${name}`); }
  catch (error) {
    results.push({ name, status: 'failed', error: error.stack });
    if (!qa) throw error;
    console.error(`FAIL ${name}: ${error.message}`);
    await page.screenshot({ path: path.join(output, `desktop-failure-${results.length}.png`), timeout: 3000 }).catch(() => {});
    if (await page.locator('.app').count() === 0) {
      await page.reload();
      await page.locator('.app').waitFor();
    }
  }
}
async function queue(type, value) {
  if (qa) {
    const kinds = { folder: 'workspace', html: 'export-html', pdf: 'export-pdf' };
    return qa.answer(type === 'message' ? { kind: 'confirm', choice: ['save', 'discard', 'cancel'][value.response] }
      : { kind: kinds[type] || type, path: value.canceled ? null : value.filePath || value.filePaths[0] });
  }
  const key = type === 'folder' ? 'open' : type === 'html' || type === 'pdf' ? 'save' : type;
  await app.evaluate((_electron, input) => { globalThis.__inkstoneTestDialogs[input.key].push(input.value); }, { key, value });
}
async function menu(action) {
  if (qa) return qa.menu(action);
  return app.evaluate(({ BrowserWindow }, action) => BrowserWindow.getAllWindows()[0].webContents.send('menu:action', action), action);
}
async function key(code, modifiers = [], tauriKey = code) {
  if (qa) return page.keyboard.press([...modifiers.map(name => ({ control: 'Control', alt: 'Alt' })[name]), tauriKey].join('+'));
  return app.evaluate(({ BrowserWindow }, { code, modifiers }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.focus();
    for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode: code, modifiers });
  }, { code, modifiers });
}
const draft = file => qa ? qa.invoke('load_draft', { path: file })
  : page.evaluate(file => JSON.parse(localStorage.getItem('inkstone:draft:v1:' + file)), file);
const source = () => page.getByRole('textbox', { name: 'Markdown 源码', exact: true });
const editor = () => page.getByRole('textbox', { name: '文稿编辑器', exact: true });
async function ensureSource() {
  if (!await source().isVisible()) await page.getByRole('button', { name: '源码', exact: true }).click();
  await source().waitFor({ state: 'visible' });
}
async function awaitDisk(file, predicate, timeout = 3000) {
  return until(async () => {
    const value = await fs.readFile(file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (value !== undefined && predicate(value)) return value;
  }, `Expected disk content was not written: ${file}`, timeout);
}

try {
  if (tauri) {
    qa = await openQaWindow(tauri, { root: temporary, workspace, profile: environment.INKSTONE_USER_DATA, args: [path.join(workspace, '01 开始使用.md')] });
    page = qa.page;
  } else {
    const launchOptions = { executablePath: process.env.INKSTONE_TEST_EXE || require('electron'), args: process.env.INKSTONE_TEST_EXE ? [] : [root], env: environment, timeout: 45000 };
    app = await electron.launch(launchOptions);
    page = await app.firstWindow();
    await app.evaluate(({ dialog }) => {
      globalThis.__inkstoneTestDialogs = { open: [], save: [], message: [] };
      dialog.showOpenDialog = async () => globalThis.__inkstoneTestDialogs.open.shift() || { canceled: true, filePaths: [] };
      dialog.showSaveDialog = async () => globalThis.__inkstoneTestDialogs.save.shift() || { canceled: true };
      dialog.showMessageBox = async () => globalThis.__inkstoneTestDialogs.message.shift() || { response: 2 };
    });
  }
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => {
    errors.push(error.stack || error.message);
    console.error(error.stack || error.message);
  });
  await step('Native launch, isolated preload and rendered Markdown', async () => {
    await editor().waitFor();
    await page.getByRole('heading', { name: '给想法一页安静的空间', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
    assert.equal(await page.evaluate(() => typeof window.inkstone.saveFile), 'function');
    assert.equal(await page.locator('.tiptap table').count(), 1);
    assert.equal(await page.locator('.tiptap input[type=checkbox]').count(), 3);
    await page.screenshot({ path: path.join(output, 'desktop-light.png') });
  });
  await step('Source/rendered round-trip does not modify raw text or write file', async () => {
    const file = path.join(workspace, '01 开始使用.md');
    const original = await fs.readFile(file, 'utf8');
    await ensureSource();
    assert.equal(await source().inputValue(), original);
    await page.getByRole('button', { name: '排版', exact: true }).click();
    await ensureSource();
    assert.equal(await source().inputValue(), original);
    assert.equal(await fs.readFile(file, 'utf8'), original);
  });
  await step('Long TXT wraps visually in paged editing without inserting line breaks', async () => {
    const file = path.join(workspace, '长行换行测试.txt');
    const original = '长文本自动换行'.repeat(150000);
    await fs.writeFile(file, original, 'utf8');
    await queue('open', { canceled: false, filePaths: [file] });
    await menu('open');
    const plain = page.getByRole('textbox', { name: '纯文本编辑器', exact: true });
    await plain.waitFor();
    const layout = await plain.evaluate((element, text) => ({
      paged: element.dataset.paged,
      wrap: element.getAttribute('wrap'),
      whiteSpace: getComputedStyle(element).whiteSpace,
      overflowWrap: getComputedStyle(element).overflowWrap,
      unchanged: element.value === text.slice(0, element.value.length),
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }), original);
    assert.equal(layout.paged, 'true');
    assert.equal(layout.wrap, 'soft');
    assert.equal(layout.whiteSpace, 'pre-wrap');
    assert.equal(layout.overflowWrap, 'anywhere');
    assert.equal(layout.unchanged, true);
    assert.ok(layout.scrollWidth <= layout.clientWidth, `Long line overflows despite wrap: ${JSON.stringify(layout)}`);
  });
  const testDoc = path.join(workspace, '桌面测试.md');
  await step('Create a real document, source edit and native Ctrl+S', async () => {
    await menu('new');
    await page.getByLabel('文稿名称', { exact: true }).fill('桌面测试.md');
    await page.getByRole('button', { name: '创建文稿', exact: true }).click();
    await page.locator('.current-file-name', { hasText: '桌面测试.md' }).waitFor();
    await ensureSource();
    await source().fill('# 桌面测试\n\n## 第一节\n\nalpha **needle** alpha needle\n\n- [ ] 待完成\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```javascript\nconst count = 1;\n```\n');
    await key('S', ['control'], 's');
    await awaitDisk(testDoc, value => value.includes('alpha **needle**'));
    await page.locator('.document-context').getByText('所有更改已保存', { exact: true }).waitFor();
  });
  await step('Rich editor task toggles serialize back into Markdown', async () => {
    await page.getByRole('button', { name: '排版', exact: true }).click();
    await page.locator('.tiptap input[type=checkbox]').first().check();
    await menu('save');
    await awaitDisk(testDoc, value => value.includes('[x]'));
    assert.equal(await page.locator('.tiptap table tbody tr').count(), 2);
    assert.ok(await page.locator('.tiptap pre code').innerText());
  });
  await step('Rich search and replace handles matches split across marks', async () => {
    await menu('find');
    await page.getByRole('textbox', { name: '查找内容', exact: true }).fill('alpha needle');
    await page.locator('.match-count', { hasText: '1 / 2' }).waitFor();
    await page.getByRole('button', { name: '展开替换', exact: true }).click();
    await page.getByRole('textbox', { name: '替换为', exact: true }).fill('found');
    await page.getByRole('button', { name: '全部替换', exact: true }).click();
    await page.keyboard.press('Escape');
    await menu('save');
    await awaitDisk(testDoc, value => value.includes('found') && !value.includes('needle'));
    assert.equal((await editor().innerText()).match(/found/g)?.length, 2);
  });
  await step('Unicode case-insensitive search preserves original character offsets', async () => {
    await ensureSource();
    await source().fill((await source().inputValue()) + '\nİ TARGET target\n\nSetext Heading\n---\n\n## After Setext\n');
    await page.getByRole('button', { name: '排版', exact: true }).click();
    await menu('find');
    await page.getByRole('textbox', { name: '查找内容', exact: true }).fill('target');
    await page.locator('.match-count', { hasText: '1 / 2' }).waitFor();
    await page.getByRole('textbox', { name: '替换为', exact: true }).fill('result');
    await page.getByRole('button', { name: '全部替换', exact: true }).click();
    await page.keyboard.press('Escape');
    assert.ok((await editor().innerText()).includes('İ result result'));
    await menu('save');
    await awaitDisk(testDoc, value => value.includes('İ result result'));
  });
  await step('Switching documents resets undo history', async () => {
    if (qa) await page.locator('[data-file-scope="workspace"]').click();
    await page.getByRole('button', { name: '02 Markdown 速查', exact: true }).click();
    await page.locator('.current-file-name', { hasText: '02 Markdown 速查.md' }).waitFor();
    const before = await editor().innerText();
    await editor().click();
    await page.keyboard.press('Control+z');
    assert.equal(await editor().innerText(), before);
    await page.getByRole('button', { name: '桌面测试', exact: true }).click();
    await page.locator('.current-file-name', { hasText: '桌面测试.md' }).waitFor();
  });
  await step('Outline jump and dark theme', async () => {
    if (!await page.locator('.sidebar').isVisible()) await page.getByRole('button', { name: '切换侧栏', exact: true }).click();
    await page.getByRole('tab', { name: '大纲', exact: true }).click();
    const outline = page.locator('.sidebar-outline-container');
    await outline.getByRole('button', { name: 'Setext Heading', exact: true }).waitFor();
    assert.equal(await page.locator('.right-outline').count(), 0);
    await outline.getByRole('button', { name: 'After Setext', exact: true }).click();
    await outline.locator('.outline-item.active', { hasText: 'After Setext' }).waitFor();
    await outline.getByRole('button', { name: '第一节', exact: true }).click();
    await page.getByRole('tab', { name: '文稿', exact: true }).click();
    await page.getByRole('button', { name: '切换深色主题', exact: true }).click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await page.screenshot({ path: path.join(output, 'desktop-dark.png') });
    await page.getByRole('button', { name: '切换浅色主题', exact: true }).click();
  });
  await step('Arrow navigation outside editor focus and F8 scrolling', async () => {
    await ensureSource();
    const original = await source().inputValue();
    await source().fill(Array.from({ length: 120 }, (_, index) => `第 ${index + 1} 段：用于验证方向键缓慢滚动和整页翻动。`).join('\n\n'));
    await page.getByRole('button', { name: '排版', exact: true }).click();
    const scroller = page.locator('#document-scroll');
    await page.locator('.status-bar').click({ position: { x: 5, y: 5 } });
    await page.waitForFunction(() => !document.activeElement.closest('.tiptap,.source-editor'));
    await scroller.evaluate(element => { element.scrollTop = 0; });
    await page.waitForFunction(() => document.querySelector('#document-scroll').scrollTop === 0);
    await key('DOWN', [], 'ArrowDown');
    await page.waitForFunction(() => document.querySelector('#document-scroll').scrollTop >= 40);
    const step = await scroller.evaluate(element => element.scrollTop);
    assert.ok(step >= 40 && step <= 120, `ArrowDown moved an unexpected distance: ${step}`);
    await page.waitForTimeout(350);
    await scroller.evaluate(element => { element.style.scrollBehavior = 'auto'; element.scrollTop = element.scrollHeight; });
    await page.locator('.status-bar').click({ position: { x: 5, y: 5 } });
    const before = await scroller.evaluate(element => ({ top: element.scrollTop, height: element.clientHeight }));
    await key('LEFT', [], 'ArrowLeft');
    await page.waitForTimeout(350);
    const after = await scroller.evaluate(element => element.scrollTop);
    assert.ok(before.top - after >= before.height * 0.75, `ArrowLeft did not flip approximately one page: ${before.top - after}`);

    const rail = page.locator('.document-scroll-rail[role="scrollbar"]');
    await rail.waitFor({ state: 'visible' });
    await key('F8', [], 'F8');
    await page.locator('.app.focus-mode').waitFor();
    assert.equal(await page.locator('.document-scroll-rail').isVisible(), false, 'Focus mode hides the entire custom rail');
    assert.equal(await page.locator('.right-outline').count(), 0);
    await scroller.evaluate(element => { element.style.scrollBehavior = 'auto'; element.scrollTop = 0; });
    await page.waitForFunction(() => document.querySelector('#document-scroll').scrollTop === 0);
    const scrollBox = await scroller.boundingBox();
    assert.ok(scrollBox, 'Document scroller is visible in focus mode');
    await page.mouse.move(scrollBox.x + scrollBox.width / 2, scrollBox.y + scrollBox.height / 2);
    await page.mouse.wheel(0, 500);
    await page.waitForFunction(() => document.querySelector('#document-scroll').scrollTop >= 40);
    await page.getByRole('button', { name: /退出专注/ }).click();
    await page.locator('.app.focus-mode').waitFor({ state: 'detached' });
    await rail.waitFor({ state: 'visible' });

    await ensureSource();
    await source().fill(original);
    await page.getByRole('button', { name: '排版', exact: true }).click();
  });
  await step('Ctrl+Alt zoom shortcuts change and reset native webview zoom', async () => {
    const zoom = () => qa ? page.evaluate(() => devicePixelRatio) : app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomLevel());
    const before = await zoom();
    await key('=', ['control', 'alt']);
    await until(async () => await zoom() > before, 'Zoom did not increase');
    const increased = await zoom();
    assert.ok(qa ? increased < before * 1.3 : increased === before + 1);
    await key('0', ['control', 'alt']);
    await until(async () => Math.abs(await zoom() - before) < .02, 'Zoom did not reset');
  });
  await step('Canceled native save-as leaves current document and disk intact', async () => {
    const original = await fs.readFile(testDoc, 'utf8');
    await queue('save', { canceled: true });
    await menu('save-as');
    await page.getByRole('button', { name: '保存', exact: true }).waitFor({ state: 'visible' });
    await page.waitForFunction(() => !document.querySelector('button.save-button')?.disabled);
    assert.equal(await fs.readFile(testDoc, 'utf8'), original);
    assert.equal(await page.locator('.current-file-name').innerText(), '桌面测试.md');
  });
  await step('External modification conflict preserves both disk and draft', async () => {
    await ensureSource();
    const prior = await source().inputValue();
    await source().fill(prior + '\n本地未保存的新句子\n');
    await fs.writeFile(testDoc, '# 外部版本\n不能被覆盖\n', 'utf8');
    await menu('save');
    await page.getByRole('alert').filter({ hasText: '外部修改' }).waitFor();
    assert.equal(await fs.readFile(testDoc, 'utf8'), '# 外部版本\n不能被覆盖\n');
    assert.ok((await source().inputValue()).includes('本地未保存的新句子'));
    await until(async () => (await draft(testDoc))?.markdown.includes('本地未保存的新句子'), 'Conflict draft was not retained');
  });
  const savedAs = path.join(workspace, '另存版本.md');
  await step('Native Save As recovers conflicted edits into a separate file', async () => {
    await queue('save', { canceled: false, filePath: savedAs });
    await menu('save-as');
    await awaitDisk(savedAs, value => value.includes('本地未保存的新句子'));
    assert.equal(await fs.readFile(testDoc, 'utf8'), '# 外部版本\n不能被覆盖\n');
  });
  await step('Native HTML and PDF export create actual portable files', async () => {
    const html = path.join(temporary, 'export.html');
    const pdf = path.join(temporary, 'export.pdf');
    await queue('html', { canceled: false, filePath: html });
    await menu('export-html');
    const result = await awaitDisk(html, value => value.includes('<table') && value.includes('本地未保存的新句子'));
    assert.ok(result.includes('Content-Security-Policy'));
    assert.ok(!result.includes('<script'));
    await page.getByText(`已导出 HTML：${html}`, { exact: true }).waitFor();
    await queue('pdf', { canceled: false, filePath: pdf });
    await menu('export-pdf');
    await awaitDisk(pdf, value => value.startsWith('%PDF-'), 25000);
    await page.getByText(`已导出 PDF：${pdf}`, { exact: true }).waitFor();
    assert.ok((await fs.stat(pdf)).size > 5000);
    await fs.copyFile(pdf, path.join(output, 'sample-export.pdf'));
    await fs.copyFile(html, path.join(output, 'sample-export.html'));
  });
  await step('Special syntax preserves exact raw text through editing-mode selection and save', async () => {
    await page.getByRole('button', { name: '04 原文保真', exact: true }).click();
    await page.locator('.current-file-name', { hasText: '04 原文保真.md' }).waitFor();
    if (qa) {
      await page.locator('.tiptap .inkstone-math').waitFor();
      await ensureSource();
    } else await source().waitFor();
    assert.equal(await source().inputValue(), unusualText);
    await menu('save');
    await page.waitForFunction(() => !document.querySelector('button.save-button')?.disabled);
    assert.equal(await fs.readFile(unusualFile, 'utf8'), unusualText);
    await page.getByRole('button', { name: '排版', exact: true }).click();
    if (qa) await ensureSource();
    else await page.getByRole('button', { name: '保留源码', exact: true }).click();
    assert.equal(await source().inputValue(), unusualText);
  });
  await step('Unsaved switch cancellation preserves current buffer', async () => {
    await source().fill(unusualText + '\n恢复草稿测试\n');
    await queue('message', { response: 2 });
    await page.getByRole('button', { name: '02 Markdown 速查', exact: true }).click();
    if (qa) await until(async () => (await qa.snapshot()).pendingDialogs === 0, 'Switch confirmation was not consumed');
    await page.waitForFunction(() => !document.querySelector('button.save-button')?.disabled);
    assert.ok((await source().inputValue()).includes('恢复草稿测试'));
    assert.equal(await page.locator('.current-file-name').innerText(), '04 原文保真.md');
  });
  await step('Reload offers draft recovery without writing the file', async () => {
    const unsaved = await source().inputValue();
    await until(async () => (await draft(unusualFile))?.markdown === unsaved, 'The recovery draft was not written');
    await page.reload();
    await page.getByRole('button', { name: '恢复草稿', exact: true }).click();
    await ensureSource();
    assert.equal(await source().inputValue(), unsaved);
    assert.equal(await fs.readFile(unusualFile, 'utf8'), unusualText);
  });
  await step('Discarded changes do not leak into the next document', async () => {
    if (qa) await page.locator('[data-file-scope="workspace"]').click();
    await queue('message', { response: 1 });
    await page.getByRole('button', { name: '02 Markdown 速查', exact: true }).click();
    await page.locator('.current-file-name', { hasText: '02 Markdown 速查.md' }).waitFor();
    await ensureSource();
    assert.ok(!(await source().inputValue()).includes('恢复草稿测试'));
    await until(async () => (await draft(unusualFile)) === null, 'Discarded draft still exists');
  });
  await step('Responsive screenshots have no document-level horizontal overflow', async () => {
    // Browser viewport emulation tests the same renderer at constrained sizes.
    await page.getByRole('button', { name: '01 开始使用', exact: true }).click();
    for (const [width, height] of [[1440, 900], [1024, 768], [768, 1024], [390, 844]]) {
      await page.setViewportSize({ width, height });
      if (width < 800 && await page.locator('.sidebar-backdrop').isVisible()) await page.locator('.sidebar-backdrop').click({ position: { x: width - 12, y: 250 } });
      await page.screenshot({ path: path.join(output, `viewport-${width}.png`) });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `overflow at ${width}`);
    }
  });
  await step('Native open-file and empty-folder selection use the real bridge', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const external = path.join(temporary, 'external.md');
    const emptyFolder = path.join(temporary, 'empty-workspace');
    await fs.writeFile(external, '# 外部打开\n\n原生选择的文件\n', 'utf8');
    await fs.mkdir(emptyFolder);
    await queue('open', { canceled: false, filePaths: [external] });
    await menu('open');
    await page.locator('.current-file-name', { hasText: 'external.md' }).waitFor();
    await ensureSource();
    assert.equal(await source().inputValue(), '# 外部打开\n\n原生选择的文件\n');
    await queue('folder', { canceled: false, filePaths: [emptyFolder] });
    await menu('folder');
    if (await page.locator('.app.sidebar-closed').count()) await page.getByRole('button', { name: '切换侧栏', exact: true }).click();
    await page.getByText('还没有文稿', { exact: true }).waitFor();
    assert.equal(await page.locator('.current-file-name').innerText(), '未命名.md');
    await ensureSource();
    assert.equal(await source().inputValue(), '');
  });
  await step('Native window close cancellation retains the unsaved document', async () => {
    await source().fill('关闭取消测试\n');
    await queue('message', { response: 2 });
    if (qa) {
      await qa.invoke('qa_close_window');
      await until(async () => (await qa.snapshot()).pendingDialogs === 0, 'Close confirmation was not consumed');
    } else await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await page.waitForFunction(() => !document.querySelector('button.save-button')?.disabled);
    assert.equal(page.isClosed(), false);
    assert.equal(await source().inputValue(), '关闭取消测试\n');
  });
  await step('No renderer exceptions', async () => { assert.deepEqual(errors, []); });
  if (app) {
    await app.evaluate(({ app }) => app.exit(0));
    app = null;
  }
} catch (error) {
  console.error(error.stack);
  if (page && !page.isClosed()) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (qa) await qa.stop();
  if (app) await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  await fs.writeFile(path.join(output, qa ? 'desktop-tauri-results.json' : 'desktop-results.json'), JSON.stringify({ temporary, executable: tauri || process.env.INKSTONE_TEST_EXE || 'development Electron', webview2: qa?.host.browser.version, scaleFactor: qa?.host.scaleFactor, results, rendererErrors: errors }, null, 2));
  console.log(`Evidence saved to ${output}`);
  console.log(`Isolated test files retained at ${temporary}`);
  if (results.some(result => result.status === 'failed')) process.exitCode = 1;
}
