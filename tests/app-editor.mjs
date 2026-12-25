import { selectSetting } from './settings-choice.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import react from '@vitejs/plugin-react';
import { mixedMarkdown } from './markdown-buffer.fixture.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-app-regression-'));
const dependencyPrefix = process.env.INKSTONE_TEST_DEPENDENCIES;
const config = {
  root, configFile: false, base: './', cacheDir: path.join(temporary, 'vite'),
  logLevel: 'error', build: { outDir: path.join(temporary, 'dist'), target: 'es2022' },
  resolve: dependencyPrefix ? { alias: Object.fromEntries(['katex', 'mermaid', '@zip.js/zip.js'].map(name => [name, path.join(dependencyPrefix, 'node_modules', name)])) } : undefined,
  plugins: [react()],
};
const defaults = JSON.parse(await fs.readFile(path.join(root, 'shared/preferences.json'), 'utf8'));
const paragraph = '长文阅读原文，检索用词。'.repeat(12) + '\n';
const txtName = '小说.txt';
const mdName = '混合样本.md';
const mmdName = '流程图.mmd';
const xmindName = '会议.xmind';
const workerName = '准备长 Markdown.md';
const workerMarker = '中文正文准备';
const workerSource = `\ufeff# ${workerMarker}\r\n\r\n| 列 | 数值 |\r\n| --- | ---: |\r\n| 甲 | 2 |\r\n\r\n$e^2$\r\n\r\n` +
  '原始间隔   与正文。\r\n\r\n'.repeat(5100) + '~~~  PyThOn extra  \r\nprint(1)\r\n~~~\r\n';
const tallName = '窗口内的高图.md';
const tallDiagram = 'flowchart TD\n  N0[纵向图表开始]\n  N42[纵向图表结束]\n' +
  Array.from({ length: 42 }, (_, index) => `  N${index} --> N${index + 1}`).join('\n');
const records = [
  { path: '/tmp/墨页/小说.txt', name: txtName, markdown: '第一章 开始\n' + paragraph.repeat(10_100) + '第二章 测试尾页\n尾句', revision: 'txt-v1', encoding: 'utf8' },
  { path: '/tmp/墨页/混合样本.md', name: mdName, markdown: mixedMarkdown, revision: 'md-v1', encoding: 'utf8', bom: true },
  { path: '/tmp/墨页/流程图.mmd', name: mmdName, markdown: 'flowchart TD\nA[开始] --> B[完成]\n', revision: 'mmd-v1', encoding: 'utf8' },
  { path: '/tmp/墨页/会议.xmind', name: xmindName, markdown: '', revision: 'zip-v1' },
  { path: '/tmp/墨页/' + workerName, name: workerName, markdown: workerSource, revision: 'worker-v1' },
  { path: '/tmp/墨页/' + tallName, name: tallName, markdown: '```mermaid\n' + tallDiagram + '\n```\n', revision: 'tall-v1' },
];
const step = async (name, check) => { await check(); console.log(`PASS ${name}`); };
let browser, server;
try {
  const zipModule = dependencyPrefix
    ? await import(pathToFileURL(path.join(dependencyPrefix, 'node_modules/@zip.js/zip.js/lib/zip-native.js')).href)
    : await import('@zip.js/zip.js/lib/zip-native.js');
  const writer = new zipModule.ZipWriter(new zipModule.Uint8ArrayWriter(), { useWebWorkers: false });
  await writer.add('content.json', new zipModule.TextReader(JSON.stringify([{ title: '画布甲', rootTopic: { title: '根节点', children: { attached: [{ title: '议题' }] } } }, { title: '画布乙', rootTopic: { title: '第二主题' } }])));
  records[3].binaryBase64 = Buffer.from(await writer.close()).toString('base64');
  await build(config);
  server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } });
  const url = `http://127.0.0.1:${server.httpServer.address().port}/`;
  browser = await chromium.launch({ executablePath: process.env.INKSTONE_TEST_BROWSER || undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.stack || error.message));
  await page.addInitScript(({ defaults, records }) => {
    let menu = () => {}, openEvent = () => {}, prefs = { ...defaults, uiLanguage: 'zh-CN', saveOnSwitch: false, autoSave: false, copyMarkdownByDefault: true, theme: 'paper' };
    let active = records[0];
    if (location.search === '?open-md') {
      active = { name: 'long.md', path: '/tmp/墨页/long.md', revision: 'long', encoding: 'utf8',
        markdown: '# Start here\n\n' + 'A paragraph.\n\n'.repeat(180) + 'End.' };
      records.unshift(active);
    }
    const tree = () => ({ root: '/tmp/墨页', tree: records.map(({ name, path }) => ({ name, path, relativePath: name, kind: 'file' })), document: active });
    const requests = [];
    const calls = { writes: [], reads: 0, picked: 0, saves: [], exports: [], prepared: 0, startup: 0, shellPainted: 0 };
    const BrowserWorker = window.Worker;
    window.Worker = class extends BrowserWorker {
      constructor(url, options) {
        super(url, options);
        this.addEventListener('message', event => {
          if (!event.data?.prepared) return;
          calls.prepared++;
          if (!window.editorRegression.holdPreparation) return;
          window.editorRegression.holdPreparation = false;
          event.stopImmediatePropagation();
          deferred.preparation = () => this.dispatchEvent(new MessageEvent('message', { data: event.data }));
        });
      }
    };
    const deferred = { cut: null, paste: null };
    let delayCut = false, delayPaste = false;
    const open = path => { active = records.find(record => record.path === path); return active; };
    window.editorRegression = { calls, menu: action => menu(action), fillClipboard: (cut, paste) => { delayCut = cut; delayPaste = paste; },
      drain: key => { deferred[key]?.(); deferred[key] = null; },
      pending: key => !!deferred[key],
      activate: path => { requests.push({ id: String(requests.length + 1), path, name: path.split('/').at(-1) }); openEvent(); },
    };
    window.inkstone = {
      getStartupState: async () => { calls.startup++; return { preferences: prefs, workspace: { root: '/tmp/墨页' }, requests: [], theme: 'light', systemLanguage: 'zh-CN' }; },
      shellPainted: () => { calls.shellPainted++; },
      getOpenRequests: async () => requests.slice(), openRequestedFile: async id => open(requests.find(record => record.id === id).path),
      dismissOpenRequest: async id => requests.splice(requests.findIndex(record => record.id === id), 1), onOpenRequestsChanged: listener => { openEvent = listener; return () => {}; },
      getWorkspace: async () => tree(), getPreferences: async () => prefs, savePreferences: async patch => (prefs = { ...prefs, ...patch }), resetPreferences: async () => prefs,
      syncMenuState: () => {}, openRecentFile: async path => open(path), revealFile: async () => {},
      writeClipboard: async value => { calls.writes.push(value); if (delayCut) await new Promise(resolve => { deferred.cut = resolve; }); },
      readClipboard: async () => { calls.reads++; if (delayPaste) await new Promise(resolve => { deferred.paste = resolve; }); return '不应写入的粘贴'; },
      getReference: async () => '', resolveImage: async ({ src }) => src.startsWith('data:') ? src : null,
      chooseWorkspace: async () => tree(), refreshWorkspace: async () => tree(), openFile: async () => active,
      readFile: async path => open(path), saveFile: async input => {
        calls.saves.push(input);
        if (input.saveAs) return { ...active, path: '/tmp/墨页/另存.md', name: '另存.md', markdown: input.markdown };
        active = { ...active, markdown: input.markdown }; return active;
      },
      createFile: async ({ name, markdown }) => { active = { path: '/tmp/墨页/' + name, name, markdown, revision: 'created', encoding: 'utf8' }; records.push(active); return { document: active, workspace: tree() }; },
      exportFile: async input => { calls.exports.push(input); return { path: '/tmp/墨页/output.' + input.format }; },
      confirmUnsaved: async () => 'discard', pickImage: async () => { calls.picked++; return { src: '图片.png', alt: '图片' }; },
      setDirty: () => {}, onMenuAction: listener => { menu = listener; return () => {}; }, finishClose: () => {},
    };
  }, { defaults, records });
  const menu = action => page.evaluate(action => window.editorRegression.menu(action), action);
  const openRecord = name => page.locator('.file-row').filter({ hasText: name.replace(/\.md$/, '') }).click();
  const textEditor = page.getByRole('textbox', { name: '纯文本编辑器', exact: true });
  await step('The native snapshot is prepared before the editor bundle without showing a loading shell', async () => {
    const editorBundle = /\/assets\/app-entry-[^/]+\.js$/;
    let releaseEditor;
    const blocked = new Promise(resolve => { releaseEditor = resolve; });
    await page.route(editorBundle, async route => { await blocked; await route.continue(); }, { times: 1 });
    try {
      await page.goto(url, { waitUntil: 'commit' });
      await page.waitForFunction(() => window.editorRegression.calls.shellPainted === 1);
      // The production host applies this mask before WebView navigation.
      await page.evaluate(() => { document.documentElement.dataset.inkstoneStarting = 'true'; });
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
      assert.equal(await page.locator('#root').evaluate(node => getComputedStyle(node).visibility), 'hidden');
      assert.equal(await page.locator('.inkstone-bootstrap').count(), 0);
      assert.equal(await page.evaluate(() => window.editorRegression.calls.startup), 1);
      assert.equal(await textEditor.count(), 0);
    } finally {
      releaseEditor();
    }
    await textEditor.waitFor();
    assert.equal(await page.locator('html').getAttribute('data-inkstone-ready'), 'true');
    assert.equal(await page.locator('.inkstone-bootstrap').count(), 0);
  });
  await step('All nine settings pickers open, select and retain values across dialog sessions', async () => {
    const panel = page.locator('.pref-dialog');
    const control = key => panel.locator(`[data-preference="${key}"] [role=combobox]`);
    const prefs = () => page.evaluate(() => window.inkstone.getPreferences());
    const initial = await prefs();
    const changes = {
      lineEnding: 'crlf', tabSize: 8, imageInsertAction: 'copy', markdownBullet: '+',
      exportPageSize: 'Letter', theme: 'night', fontFamily: 'sans', codeFontFamily: 'Consolas', uiLanguage: 'en',
    };
    for (const restore of [false, true]) {
      await page.setViewportSize(restore ? { width: 640, height: 510 } : { width: 1280, height: 880 });
      await menu('preferences');
      await panel.waitFor();
      const visited = [];
      for (const tab of await panel.locator('.pref-navigation-item').all()) {
        await tab.click();
        for (const trigger of await panel.getByRole('combobox').all()) {
          const key = await trigger.evaluate(el => el.closest('[data-preference]').dataset.preference);
          visited.push(key);
          const expected = (restore ? initial : changes)[key];
          assert.equal((await prefs())[key], (restore ? changes : initial)[key], key);
          await selectSetting(trigger, expected);
          assert.equal((await prefs())[key], expected, key);
          if (key === 'imageInsertAction') assert.equal(await panel.locator('.pref-text-input').isEnabled(), !restore);
        }
      }
      assert.deepEqual(visited.sort(), Object.keys(changes).sort());
      await panel.locator('.pref-done-button').click();
      await panel.waitFor({ state: 'hidden' });
    }
    await page.setViewportSize({ width: 1280, height: 880 });
    await menu('preferences');
    const ending = control('lineEnding');
    await ending.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Escape');
    assert.equal(await ending.getAttribute('aria-expanded'), 'false');
    assert.equal((await prefs()).lineEnding, initial.lineEnding);
    await ending.press('Space');
    await ending.press('End');
    await ending.press('Enter');
    assert.equal((await prefs()).lineEnding, 'crlf');
    await selectSetting(ending, initial.lineEnding);
    await ending.click();
    await panel.locator('.pref-page-heading').click();
    assert.equal(await panel.getByRole('listbox').count(), 0);
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    assert.deepEqual(await prefs(), initial);
  });
  await step('TXT reading blocks menu, keyboard and clipboard writes while copy, search and paging work', async () => {
    await page.getByRole('button', { name: '阅读', exact: true }).click();
    const reader = page.getByRole('textbox', { name: 'TXT 阅读区', exact: true });
    assert.equal(await reader.evaluate(node => node.readOnly), true);
    const original = await reader.inputValue();
    await reader.evaluate(node => { node.setSelectionRange(0, 3); node.focus(); });
    await menu('copy-auto');
    for (const command of ['cut-auto', 'paste-plain', 'delete-selection', 'paragraph:math-block', 'format:image', 'replace']) await menu(command);
    for (const key of ['Delete', 'Backspace', 'Control+x', 'Control+v']) await reader.press(key);
    const captured = await reader.evaluate(node => ['cut', 'paste'].map(type => {
      const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', '剪贴板');
      return !node.dispatchEvent(new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true }));
    }));
    assert.deepEqual(captured, [true, true]);
    assert.equal(await reader.inputValue(), original);
    assert.deepEqual(await page.evaluate(() => ({ writes: window.editorRegression.calls.writes.map(entry => entry.text), reads: window.editorRegression.calls.reads, picked: window.editorRegression.calls.picked })), { writes: ['第一章'], reads: 0, picked: 0 });
    await menu('find');
    await page.getByRole('textbox', { name: '查找内容' }).fill('尾句');
    await page.waitForFunction(() => document.querySelector('.match-count')?.textContent === '1 / 1');
    assert.match(await reader.inputValue(), /测试尾页\n尾句$/);
    await page.keyboard.press('Escape');
    await reader.evaluate(node => { node.scrollTop = 0; });
    const offset = Number(await reader.getAttribute('data-offset'));
    await reader.press('ArrowLeft');
    await page.waitForFunction(offset => Number(document.querySelector('.paged-text-editor')?.dataset.offset) < offset, offset);
    assert.equal(await reader.evaluate(node => node.readOnly), true);
  });
  await step('deferred cut and paste recheck TXT reading mode and document identity at commit', async () => {
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    await page.evaluate(() => window.editorRegression.fillClipboard(true, true));
    await textEditor.evaluate(node => { node.setSelectionRange(0, 8); node.focus(); });
    const before = await textEditor.inputValue();
    await menu('cut-auto');
    await page.waitForFunction(() => window.editorRegression.pending('cut'));
    await menu('paste-plain');
    await page.waitForFunction(() => window.editorRegression.pending('paste'));
    await page.getByRole('button', { name: '阅读', exact: true }).click();
    await page.evaluate(() => { window.editorRegression.drain('cut'); window.editorRegression.drain('paste'); });
    assert.equal(await page.getByRole('textbox', { name: 'TXT 阅读区', exact: true }).inputValue(), before);
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    await menu('paste-plain');
    await page.waitForFunction(() => window.editorRegression.pending('paste'));
    await openRecord(mdName);
    await page.locator('.paper-column .tiptap h2').getByText('中文标题').waitFor();
    await page.evaluate(() => { window.editorRegression.drain('paste'); window.editorRegression.fillClipboard(false, false); });
    assert.equal(await page.getByText('不应写入的粘贴').count(), 0);
  });
  await step('mixed Markdown renders formats, preserves bytes on mode switches and exports one rendered document', async () => {
    await page.locator('.inkstone-math').first().waitFor();
    await page.locator('.inkstone-diagram img').waitFor();
    assert.equal(await page.locator('.inkstone-math').count(), 1);
    assert.equal(await page.locator('.editable-format').count(), 2);
    const switchTo = name => page.getByRole('button', { name, exact: true }).click();
    const first = page.locator('.paper-column .tiptap p').filter({ hasText: '改这里' }).first();
    await first.click();
    await switchTo('源码');
    const source = page.getByRole('textbox', { name: 'Markdown 源码', exact: true });
    assert.equal(await source.inputValue(), mixedMarkdown.replace(/\r\n?/g, '\n'));
    const exact = await source.evaluate(node => {
      const from = node.value.indexOf('首段');
      const to = node.value.indexOf('第二段') + 3;
      node.setSelectionRange(from, to, 'backward');
      return { from, to };
    });
    await switchTo('排版');
    await switchTo('源码');
    assert.deepEqual(await source.evaluate(node => ({ from: node.selectionStart, to: node.selectionEnd, direction: node.selectionDirection })), { ...exact, direction: 'backward' });
    await menu('save');
    await page.waitForFunction(() => window.editorRegression.calls.saves.length === 1);
    assert.equal(await page.evaluate(() => window.editorRegression.calls.saves[0].markdown), mixedMarkdown);
    await menu('export-html');
    await page.waitForFunction(() => window.editorRegression.calls.exports.length === 1);
    const output = await page.evaluate(() => window.editorRegression.calls.exports[0]);
    assert.match(output.html, /<math[\s>]/);
    assert.match(output.html, /data:image\/svg\+xml;base64,/);
    assert.match(output.html, /<table[\s>]/);
    assert.match(output.stylesheet, /data:.*base64,/);
    await source.evaluate(node => {
      const start = node.value.indexOf('改这里');
      node.setSelectionRange(start, start + 3);
      node.focus();
    });
    await page.keyboard.insertText('源码局部');
    await menu('copy-markdown');
    assert.equal(await page.evaluate(() => window.editorRegression.calls.writes.at(-1).text), mixedMarkdown.replace('改这里', '源码局部'));
    await source.press('Control+z');
    assert.equal(await source.inputValue(), mixedMarkdown.replace(/\r\n?/g, '\n'));
  });
  await step('inline formulas render on typing and accept focused edits, with Chinese composition in cells', async () => {
    await page.getByRole('button', { name: '排版', exact: true }).click();
    const prose = page.locator('.paper-column .tiptap p').filter({ hasText: '改这里' }).first();
    await prose.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' $z$');
    const preview = prose.locator('.editable-format-preview .inkstone-math');
    await preview.waitFor();
    await prose.locator('.editable-format-preview').click();
    const edit = prose.locator('.editable-format-source');
    await edit.waitFor();
    const selection = await page.evaluate(() => ({ selected: getSelection()?.anchorNode?.parentElement?.outerHTML, offset: getSelection()?.anchorOffset, focus: document.activeElement?.className }));
    await page.keyboard.insertText('1+');
    assert.equal(await edit.textContent(), '1+z', JSON.stringify({ selection, html: await prose.innerHTML() }));
    const cell = page.locator('.tiptap td').getByText('北京', { exact: true });
    await cell.click();
    await page.keyboard.press('End');
    await preview.waitFor();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'shang', selectionStart: 5, selectionEnd: 5 });
    await cdp.send('Input.insertText', { text: '上海' });
    await page.locator('.tiptap td').getByText('北京上海', { exact: true }).waitFor();
    await page.keyboard.press('Control+z');
    await cell.waitFor();
  });
  await step('standalone Mermaid saves source and XMind creates a separate Markdown document', async () => {
    await openRecord(mmdName);
    const diagram = page.getByRole('region', { name: '文稿', exact: true }).locator('.independent-diagram img');
    await diagram.waitFor();
    const text = page.getByRole('textbox', { name: '纯文本编辑器', exact: true });
    await text.fill('flowchart TD\nA[新图] --> B[完成]\n');
    await diagram.waitFor();
    await menu('save');
    await page.waitForFunction(() => window.editorRegression.calls.saves.length === 2);
    assert.equal(await page.evaluate(() => window.editorRegression.calls.saves[1].markdown), 'flowchart TD\nA[新图] --> B[完成]\n');
    await page.evaluate(path => window.editorRegression.activate(path), records[3].path);
    await page.getByRole('button', { name: '导入 Markdown' }).waitFor();
    await page.getByRole('combobox', { name: '画布' }).selectOption('1');
    await page.getByText('第二主题', { exact: true }).waitFor();
    await page.getByRole('button', { name: '导入 Markdown' }).click();
    await page.getByRole('button', { name: '导入', exact: true }).click();
    await page.locator('.tiptap h1').getByText('画布乙', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.editorRegression.calls.saves.length), 2);
  });
  await step('recovered draft retains its original version and blocks an in-place save after disk changes', async () => {
    await page.evaluate(path => localStorage.setItem('inkstone:draft:v1:' + path, JSON.stringify({ markdown: '旧草稿内容\n', baseRevision: 'old-revision', baseMarkdown: '旧原稿\n' })), records[1].path);
    await menu('recent:' + records[1].path);
    await page.getByRole('button', { name: '恢复草稿' }).click();
    await page.getByText('草稿与磁盘版本需要比较').waitFor();
    await page.getByRole('button', { name: '比较', exact: true }).click();
    const comparison = page.getByRole('dialog');
    assert.equal(await comparison.getByRole('textbox', { name: '草稿基线' }).inputValue(), '旧原稿\n');
    assert.match(await comparison.getByRole('textbox', { name: '磁盘版本' }).inputValue(), /中文标题/);
    await comparison.getByRole('button', { name: '返回' }).click();
    await menu('save');
    await page.getByText('请比较草稿与磁盘版本，然后另存为新文件或重新加载。').waitFor();
    assert.equal(await page.evaluate(() => window.editorRegression.calls.saves.length), 2);
    await menu('save-as');
    await page.waitForFunction(() => window.editorRegression.calls.saves.length === 3);
    assert.deepEqual(await page.evaluate(() => { const save = window.editorRegression.calls.saves[2]; return { saveAs: save.saveAs, markdown: save.markdown, expectedRevision: save.expectedRevision }; }), { saveAs: true, markdown: '旧草稿内容\n', expectedRevision: 'old-revision' });
  });
  await step('large Markdown preparation in a Worker retains rich structure and exact source bytes', async () => {
    assert.ok(workerSource.length >= 64 * 1024);
    const previous = await page.locator('.current-file-name').textContent();
    await page.evaluate(() => { window.editorRegression.holdPreparation = true; });
    await openRecord(workerName);
    await page.waitForFunction(() => window.editorRegression.pending('preparation'));
    await page.locator('.document-transition__badge').waitFor();
    assert.equal(await page.locator('.current-file-name').textContent(), previous);
    await page.evaluate(() => window.editorRegression.drain('preparation'));
    const heading = page.locator('.tiptap h1').filter({ hasText: workerMarker });
    await heading.waitFor();
    assert.equal(await page.evaluate(() => window.editorRegression.calls.prepared), 2);
    assert.equal(await page.locator('.tiptap table').count(), 1);
    await page.locator('.tiptap .inkstone-math .katex').waitFor();
    await heading.evaluate(node => {
      const selection = getSelection();
      node.closest('.tiptap').focus();
      selection.collapse(node.firstChild, node.textContent.length);
    });
    await page.keyboard.insertText('校对');
    const saveCount = await page.evaluate(() => window.editorRegression.calls.saves.length);
    await menu('save');
    await page.waitForFunction(count => window.editorRegression.calls.saves.length === count + 1, saveCount);
    assert.equal(await page.evaluate(() => window.editorRegression.calls.saves.at(-1).markdown), workerSource.replace(workerMarker, workerMarker + '校对'));
  });
  await step('a tall Mermaid fence scrolls locally and clicking the image still edits the source', async () => {
    await openRecord(tallName);
    const preview = page.locator('.editable-diagram .inkstone-diagram');
    await preview.locator('img').waitFor();
    const bounds = await preview.evaluate(node => ({ h: node.clientHeight, sh: node.scrollHeight, w: node.offsetWidth - node.clientWidth }));
    assert.ok(bounds.sh > 1200 && bounds.h <= 576 && bounds.h < bounds.sh, JSON.stringify(bounds));
    const box = await preview.boundingBox();
    if (bounds.w > 0) {
      await page.mouse.move(box.x + box.width - bounds.w / 2, box.y + 8);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - bounds.w / 2, box.y + 120, { steps: 6 });
      await page.mouse.up();
      assert.ok(await preview.evaluate(node => node.scrollTop > 0));
      assert.equal(await page.locator('.editable-diagram > .editable-format-source:visible').count(), 0);
    }
    await page.mouse.click(box.x + box.width / 2, box.y + 45);
    await page.locator('.editable-diagram > .editable-format-source').waitFor();
    assert.match(await page.locator('.editable-diagram .editable-format-source').textContent(), /纵向图表结束/);
  });
  await step('unified header, single save state and keyboard encoding controls fit responsive layouts', async () => {
    await page.locator('.status-primary').getByText('所有更改已保存', { exact: true }).waitFor();
    const cdp = await page.context().newCDPSession(page);
    const screenshots = process.env.INKSTONE_TEST_LAYOUT_DIR;
    if (screenshots) await fs.mkdir(screenshots, { recursive: true });
    for (const [width, height, scale] of [[1440, 900, 1], [1024, 768, 1.5], [720, 600, 2], [390, 844, 1]]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
      await page.waitForFunction(({ width, scale }) => innerWidth === width && devicePixelRatio === scale, { width, scale });
      if (width < 800 && await page.locator('.app.sidebar-open').count()) {
        await menu('sidebar');
        await page.locator('.app.sidebar-closed').waitFor();
      }
      const layout = await page.locator('.document-header-unified').evaluate(header => {
        const bounds = header.getBoundingClientRect();
        const rectangle = selector => header.querySelector(selector).getBoundingClientRect().toJSON();
        return { width: bounds.width, left: bounds.left, right: bounds.right,
          options: rectangle('.view-options'), actions: rectangle('.header-actions') };
      });
      for (const rectangle of [layout.options, layout.actions]) {
        assert.ok(rectangle.left >= layout.left && rectangle.right <= layout.right, JSON.stringify({ width, layout }));
      }
      if (width > 640) assert.ok(layout.options.top < layout.actions.bottom && layout.actions.top < layout.options.bottom);
      assert.equal(await page.locator('.document-state:visible').count(), 1);
      if (screenshots) {
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const png = Buffer.from(data, 'base64');
        assert.equal(png.readUInt32BE(16), width * scale);
        assert.equal(png.readUInt32BE(20), height * scale);
        await fs.writeFile(path.join(screenshots, `layout-${width}.png`), png);
      }
    }
    await menu('show-statusbar');
    const encoding = page.locator('.encoding-toolbar summary');
    await encoding.press('Enter');
    await page.getByRole('group', { name: '文本编码选项' }).waitFor();
    assert.equal(await page.locator('.encoding-toolbar select option').count(), 9);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement === document.querySelector('.encoding-toolbar summary'));
    assert.equal(await page.locator('.document-header .document-state:visible').count(), 1);
  });
  await step('Markdown opens at the first heading with the caret at the start', async () => {
    await page.goto(url + '?open-md');
    await page.locator('.tiptap[contenteditable=true] h1').waitFor();
    await page.locator('.tiptap').focus();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const position = await page.evaluate(() => {
      const scroll = document.querySelector('#document-scroll');
      return [scroll.scrollHeight > scroll.clientHeight, scroll.scrollTop, document.querySelector('.tiptap h1').contains(getSelection().anchorNode)];
    });
    assert.deepEqual(position, [true, 0, true]);
  });
  assert.deepEqual(pageErrors, []);
  console.log('12 App startup, settings, editor and reader cases passed in isolated Chromium.');
} finally {
  if (browser) await browser.close();
  if (server) await server.close();
  await fs.rm(temporary, { recursive: true, force: true });
}
