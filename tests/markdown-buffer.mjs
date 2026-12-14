import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'rolldown';
import { mixedMarkdown } from './markdown-buffer.fixture.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-editor-regression-'));
const utf8 = text => Buffer.from(text, 'utf8');
const step = async (name, run) => { await run(); console.log(`PASS ${name}`); };
let browser;
try {
  await build({ input: path.join(root, 'tests/markdown-buffer-entry.ts'), output: { file: path.join(temp, 'editor.js'), format: 'iife' } });
  await fs.writeFile(path.join(temp, 'index.html'), '<!doctype html><meta charset="utf-8"><div id="editor"></div><script src="editor.js"></script>');
  browser = await chromium.launch({ executablePath: process.env.INKSTONE_TEST_BROWSER || undefined, headless: true });
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.stack || error.message));
  await page.goto(pathToFileURL(path.join(temp, 'index.html')).href);
  await page.waitForFunction(() => typeof window.raw === 'function');
  await step('UTF-8 BOM, mixed CRLF/LF, raw reference links, spaces and trailing newlines', async () => {
    const data = await page.evaluate(() => {
      const before = raw();
      const match = findMatches(editor.state.doc, '改这里')[0];
      editor.view.dispatch(editor.state.tr.insertText('只改此处', match.from, match.to));
      const changed = raw();
      const undo = editor.commands.undo(), afterUndo = raw();
      const redo = editor.commands.redo(), afterRedo = raw();
      const mapped = createSelectionMap(editor.state.doc, raw(), editor.markdown);
      const rich = findMatches(editor.state.doc, '只改此处')[0];
      return { before, changed, undo, afterUndo, redo, afterRedo, selection: raw().slice(mapped.toSource(rich.from), mapped.toSource(rich.to)), errors };
    });
    const expected = mixedMarkdown.replace('改这里', '只改此处');
    assert.deepEqual(utf8(data.before), utf8(mixedMarkdown));
    assert.deepEqual(utf8(data.changed), utf8(expected));
    assert.equal(data.undo && data.redo, true);
    assert.deepEqual(utf8(data.afterUndo), utf8(mixedMarkdown));
    assert.deepEqual(utf8(data.afterRedo), utf8(expected));
    assert.equal(data.selection, '只改此处');
    assert.deepEqual(data.errors, []);
  });
  await step('GFM tables edit an individual cell and undo structural column edits', async () => {
    const result = await page.evaluate(() => {
      putMarkdown(editor, mixedMarkdown, false);
      const match = findMatches(editor.state.doc, '北京')[0];
      editor.view.dispatch(editor.state.tr.insertText('上海', match.from, match.to));
      const edited = raw();
      editor.commands.setTextSelection(match.from);
      const added = editor.commands.addColumnAfter(), withColumn = raw();
      editor.commands.undo();
      return { edited, added, withColumn, afterUndo: raw(), errors };
    });
    assert.equal(result.edited, mixedMarkdown.replace('北京', '上海'));
    assert.equal(result.added, true);
    assert.match(result.withColumn, /\|[^\r\n]+姓名[^\r\n]+城市[^\r\n]+\|[^\r\n]*\|/);
    assert.equal(result.afterUndo, result.edited);
    assert.deepEqual(result.errors, []);
  });
  await step('the paragraph after a final table accepts typing without changing the table', async () => {
    const fixture = '| 甲 | 城市 |\r\n|----|:---:|\n|乙|北京|\r\n';
    const result = await page.evaluate(fixture => {
      putMarkdown(editor, fixture, false);
      const cell = findMatches(editor.state.doc, '北京')[0];
      editor.commands.setTextSelection(cell.to);
      const before = raw();
      const last = editor.state.doc.lastChild.type.name;
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.view.dispatch(editor.state.tr.insertText('表后正文'));
      const after = raw();
      editor.commands.undo();
      return { before, after, last, undid: raw() };
    }, fixture);
    assert.equal(result.last, 'paragraph');
    assert.equal(result.before, fixture);
    assert.equal(result.after, fixture.slice(0, -2) + '\r\n\r\n表后正文\r\n');
    assert.equal(result.undid, fixture);
  });
  await step('browser paste replaces a backward cross-paragraph selection and undo restores bytes', async () => {
    const fixture = '\ufeff## 保留 ## \r\n\r\n头部 甲乙\n\n第二段 丙丁 尾部\r\n\r\n+ 保留列表\r\n\n';
    const selection = await page.evaluate(fixture => {
      putMarkdown(editor, fixture, false);
      const first = findMatches(editor.state.doc, '甲乙')[0];
      const second = findMatches(editor.state.doc, '丙丁')[0];
      return { anchor: second.to, head: first.from };
    }, fixture);
    await page.locator('.tiptap').focus();
    await page.evaluate(({ anchor, head }) => {
      const { selection } = editor.state;
      editor.view.dispatch(editor.state.tr.setSelection(selection.constructor.create(editor.state.doc, anchor, head)));
      const data = new DataTransfer();
      data.setData('text/plain', '粘贴甲\n\n粘贴乙');
      editor.view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, selection);
    const changed = await page.evaluate(() => raw());
    assert.match(changed, /头部 粘贴甲\r?\n\r?\n粘贴乙 尾部/);
    assert.ok(changed.startsWith('\ufeff## 保留 ## \r\n\r\n'));
    assert.ok(changed.endsWith('\r\n\r\n+ 保留列表\r\n\n'));
    await page.locator('.tiptap').press('Control+z');
    assert.deepEqual(utf8(await page.evaluate(() => raw())), utf8(fixture));
  });
  await step('Blink composition commit, replace, cancel and undo for Chinese text', async () => {
    const fixture = '## 原样 ##  \r\n\r\n中文开始  \n\n末尾 \t\n';
    await page.evaluate(fixture => {
      putMarkdown(editor, fixture, false);
      const point = findMatches(editor.state.doc, '中文开始')[0].to;
      editor.view.focus(); editor.commands.setTextSelection(point);
    }, fixture);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    await cdp.send('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 });
    await cdp.send('Input.insertText', { text: '中文' });
    await page.waitForFunction(() => raw().includes('中文开始中文'));
    await cdp.send('Input.imeSetComposition', { text: '取消', selectionStart: 2, selectionEnd: 2 });
    await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
    await page.waitForFunction(() => !raw().includes('取消'));
    assert.equal(await page.evaluate(() => raw()), fixture.replace('中文开始', '中文开始中文'));
    // ProseMirror groups the provisional replacements into one history event.
    await page.waitForFunction(() => !editor.view.composing);
    for (let count = 0; count < 3 && await page.evaluate(() => raw()) !== fixture; count++) await page.locator('.tiptap').press('Control+z');
    assert.deepEqual(utf8(await page.evaluate(() => raw())), utf8(fixture));
  });
  assert.deepEqual(pageErrors, []);
  console.log('5 Markdown source-buffer cases passed.');
} finally {
  if (browser) await browser.close();
  await fs.rm(temp, { recursive: true, force: true });
}
