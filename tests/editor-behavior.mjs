// Runs the real installed Tiptap model and source textarea in an isolated Electron window.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { chromium, _electron as electron } from 'playwright';
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-editor-test-'));
const output = path.resolve(process.env.INKSTONE_TEST_OUTPUT || path.join(root, 'test-results'));
const results = [], errors = [];
let application, browser, page;
const assertStep = async (name, run) => {
  try { await run(); results.push({ name, status: 'passed' }); console.log(`PASS ${name}`); }
  catch (error) { results.push({ name, status: 'failed', error: error.stack }); console.error(`FAIL ${name}: ${error.message}`); }
};
try {
  // Use Vite's asset transforms for the real editor imports. An IIFE can load
  // from the same offline file URL in Chromium and Electron.
  await build({
    root, configFile: false, base: './', publicDir: false, logLevel: 'error', plugins: [react()],
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      target: 'es2022', outDir: temporary, emptyOutDir: true,
      lib: {
        entry: path.join(root, 'tests', 'editor-behavior-entry.tsx'),
        name: 'InkstoneEditorHarness', formats: ['iife'], fileName: () => 'harness.js', cssFileName: 'harness',
      },
    },
  });
  await fs.copyFile(path.join(root, 'src', 'styles.css'), path.join(temporary, 'styles.css'));
  await fs.writeFile(path.join(temporary, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="styles.css"><link rel="stylesheet" href="harness.css"></head><body><div id="rich"></div><div id="source"></div><script src="harness.js"></script></body></html>');
  await fs.writeFile(path.join(temporary, 'main.cjs'), `const {app,BrowserWindow}=require('electron');const path=require('node:path');app.setPath('userData',path.join(__dirname,'user-data'));app.whenReady().then(()=>{const w=new BrowserWindow({show:false,width:900,height:1000,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});w.loadFile(path.join(__dirname,'index.html'));});app.on('window-all-closed',()=>app.quit());`);
  if (process.env.INKSTONE_TEST_BROWSER) {
    browser = await chromium.launch({ executablePath: process.env.INKSTONE_TEST_BROWSER, headless: true, args: ['--disable-background-networking', '--disable-extensions'] });
    const context = await browser.newContext({ offline: true, viewport: { width: 900, height: 1000 } });
    page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(pathToFileURL(path.join(temporary, 'index.html')).href);
  } else {
    const environment = { ...process.env }; delete environment.ELECTRON_RUN_AS_NODE;
    application = await electron.launch({ executablePath: require('electron'), args: [path.join(temporary, 'main.cjs')], env: environment });
    page = await application.firstWindow();
    page.on('pageerror', error => errors.push(error.message));
  }
  await page.waitForFunction(() => !!window.inkstoneEditorTest && !!window.setSourcePreferences);
  const invoke = (fn, value) => page.evaluate(fn, value);
  await assertStep('Custom Markdown marks parse and serialize without consuming strike or inline code', async () => {
    const result = await invoke(() => {
      const { editor } = window.inkstoneEditorTest;
      editor.commands.setContent('==highlight== H~2~O x^2^ ~~removed~~ `~code~`', { contentType: 'markdown' });
      return { html: editor.getHTML(), markdown: editor.getMarkdown() };
    });
    assert.match(result.html, /<mark>highlight<\/mark>/); assert.match(result.html, /H<sub>2<\/sub>O/); assert.match(result.html, /x<sup>2<\/sup>/); assert.match(result.html, /<s>removed<\/s>/); assert.match(result.html, /<code>~code~<\/code>/);
    for (const marker of ['==highlight==', '~2~', '^2^', '~~removed~~', '`~code~`']) assert.ok(result.markdown.includes(marker), marker);
  });
  await assertStep('Disabled Markdown mark syntax stays literal and is reported for source protection', async () => {
    const result = await invoke(() => {
      const test = window.inkstoneEditorTest; test.setPreferences({ highlightEnabled: false, superscriptEnabled: false, subscriptEnabled: false });
      test.editor.commands.setContent('==literal== x^2^ H~2~O', { contentType: 'markdown' });
      const result = { html: test.editor.getHTML(), flags: test.unsupported('==literal== x^2^ H~2~O'), codeFlags: test.unsupported('```text\n==code== x^2^ H~2~O\n```') };
      test.setPreferences({ highlightEnabled: true, superscriptEnabled: true, subscriptEnabled: true });
      return result;
    });
    assert.doesNotMatch(result.html, /<mark>|<sup>|<sub>/); assert.equal(result.flags.length, 3); assert.deepEqual(result.codeFlags, []);
  });
  await assertStep('Bullet marker preference serializes structured lists and leaves fenced code untouched', async () => {
    const markdown = await invoke(() => { const test = window.inkstoneEditorTest; test.setPreferences({ markdownBullet: '+' }); test.editor.commands.setContent('- first\n  - nested\n\n- [x] task\n\n```js\nconst literal = "- fake";\n```', { contentType: 'markdown' }); return test.editor.getMarkdown(); });
    assert.match(markdown, /^\+ first/m); assert.match(markdown, /  \+ nested/); assert.match(markdown, /\+ \[x\] task/); assert.ok(markdown.includes('const literal = "- fake";'));
  });
  await assertStep('Menu command transactions change heading, marks, table and reject unknown command', async () => {
    const result = await invoke(() => {
      const test = window.inkstoneEditorTest, editor = test.editor;
      editor.commands.setContent('hello', { contentType: 'markdown' }); editor.commands.setTextSelection({ from: 1, to: 6 });
      test.execute('format:highlight'); test.execute('heading:3');
      const formatted = editor.getHTML(); test.execute('format:clear');
      const cleared = editor.getHTML(); test.execute('paragraph:table');
      return { formatted, cleared, table: editor.getHTML().includes('<table'), unknown: test.execute('format:does-not-exist') };
    });
    assert.match(result.formatted, /<h3><mark>hello<\/mark><\/h3>/); assert.match(result.cleared, /^<p>hello<\/p>(?:<p><\/p>)*$/); assert.equal(result.table, true); assert.equal(result.unknown, false);
  });
  const rich = page.locator('#rich .tiptap');
  await assertStep('Smart bracket pairing skips existing close and paired Backspace stays atomic', async () => {
    await invoke(() => { const test = window.inkstoneEditorTest; test.editor.commands.setContent(''); test.editor.commands.focus(); });
    await rich.pressSequentially('('); assert.equal(await rich.innerText(), '()');
    await rich.pressSequentially(')'); assert.equal(await rich.innerText(), '()');
    await invoke(() => { const test = window.inkstoneEditorTest; test.editor.commands.setContent(''); test.editor.commands.focus(); });
    await rich.pressSequentially('['); await rich.press('Backspace'); assert.equal((await rich.innerText()).trim(), '');
  });
  await assertStep('Markdown input rules are switched live without rebuilding the editor', async () => {
    await invoke(() => { const test = window.inkstoneEditorTest; test.setPreferences({ markdownShortcuts: false }); test.editor.commands.setContent(''); test.editor.commands.focus(); });
    await rich.pressSequentially('# '); assert.equal(await rich.locator('h1').count(), 0);
    await invoke(() => { const test = window.inkstoneEditorTest; test.setPreferences({ markdownShortcuts: true }); test.editor.commands.setContent(''); test.editor.commands.focus(); });
    await rich.pressSequentially('# '); assert.equal(await rich.locator('h1').count(), 1);
  });
  const source = page.getByRole('textbox', { name: 'Markdown 源码', exact: true });
  await assertStep('TXT plain-text mode hides the Markdown formatting toolbar and Markdown source keeps it', async () => {
    await invoke(() => window.setSourceMode(true));
    await page.waitForFunction(() => !document.querySelector('#source .format-toolbar'));
    await invoke(() => window.setSourceMode(false));
    await page.waitForFunction(() => !!document.querySelector('#source .format-toolbar'));
  });
  await assertStep('Source textarea obeys tab size, pairing and word-wrap settings', async () => {
    await invoke(() => window.setSourcePreferences({ tabSize: 4, sourceWordWrap: false }));
    await page.waitForFunction(() => document.querySelector('textarea')?.getAttribute('wrap') === 'off');
    await source.fill(''); await source.press('Tab'); assert.equal(await source.inputValue(), '    ');
    await source.fill(''); await source.pressSequentially('('); assert.equal(await source.inputValue(), '()');
    assert.equal(await source.getAttribute('wrap'), 'off');
  });
  await assertStep('Source line-number gutter measures wrapped logical lines and synchronizes scrolling', async () => {
    await invoke(() => window.setSourcePreferences({ sourceLineNumbers: true, sourceWordWrap: true }));
    await page.waitForFunction(() => document.querySelector('textarea')?.getAttribute('wrap') === 'soft');
    await source.fill('长行文本 '.repeat(400) + '\n第二行\n');
    await page.waitForFunction(() => document.querySelector('.source-gutter > div > div')?.getBoundingClientRect().height > 26);
    assert.equal(await page.locator('.source-gutter > div > div').count(), 3);
    const scrollTop = await source.evaluate(element => { element.scrollTop = 80; element.dispatchEvent(new Event('scroll')); return element.scrollTop; });
    const gutterY = await page.locator('.source-gutter > div').evaluate(element => new DOMMatrix(getComputedStyle(element).transform).m42);
    assert.ok(scrollTop > 0 && Math.abs(gutterY + scrollTop) < 0.01);
    await invoke(() => window.setSourcePreferences({ sourceLineNumbers: false })); assert.equal(await page.locator('.source-gutter').count(), 0);
  });
  assert.deepEqual(errors, []);
  console.log(`${results.filter(result => result.status === 'passed').length}/${results.length} editor behavior cases passed.`);
} catch (error) {
  console.error(error.stack);
  results.push({ name: 'Harness', status: 'failed', error: error.stack });
} finally {
  if (browser) await browser.close();
  if (application) await application.evaluate(({ app }) => app.exit(0)).catch(() => {});
  await fs.mkdir(output, { recursive: true });
  await fs.writeFile(path.join(output, 'editor-behavior-results.json'), JSON.stringify({ engine: process.env.INKSTONE_TEST_BROWSER || 'Electron', results, rendererErrors: errors, temporary }, null, 2));
  if (results.some(result => result.status === 'failed')) process.exitCode = 1;
}
