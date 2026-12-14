import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import hljs from 'highlight.js';
import { chromium } from 'playwright';
import { build } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-highlight-'));
const step = async (label, check) => { await check(); console.log(`PASS ${label}`); };
const utf8 = text => Buffer.from(text, 'utf8');
const token = (label, text, expected, match) => ({ label, text, expected, match });
const fixtures = [
  token('PyTHon linenos="1"', 'def foo(): return True', 'python', ['keyword', 'def']),
  token('js', 'const z = 4;', 'javascript', ['keyword', 'const']),
  token('JSX', 'const tag = <button>Hi</button>;', 'javascript', ['name', 'button']),
  token('ts', 'interface Box { value: number }', 'typescript', ['keyword', 'interface']),
  token('TSX title="Example"', 'const item: number = 2; const tag = <section />;', 'typescript', ['name', 'section']),
  token('java', 'public class Main {}', 'java', ['keyword', 'public']),
  token('c', '#include <stdio.h>\nint main(void) {}', 'c'),
  token('C++', 'constexpr auto n = 7;', 'cpp', ['keyword', 'constexpr']),
  token('C#', 'public class Demo { string value = "hey"; }', 'csharp'),
  token('kt', 'fun main() = println("ok")', 'kotlin', ['keyword', 'fun']),
  token('swift', 'let name: String = "ok"', 'swift', ['keyword', 'let']),
  token('go', 'package main\nfunc main() {}', 'go', ['keyword', 'package']),
  token('rs', 'fn main() { let n = 1; }', 'rust', ['keyword', 'fn']),
  token('rb', 'def greet(name); puts "hi"; end', 'ruby', ['keyword', 'def']),
  token('php', '<?php function greet() { return "hi"; }', 'php', ['keyword', 'function']),
  token('php-template', '<p><?= strtoupper("hi") ?></p>', 'php-template', ['name', 'p']),
  token('sh', 'if true; then echo "ok"; fi', 'bash', ['keyword', 'then']),
  token('shell', '$ echo "ok"\nok', 'shell', ['string', '"ok"']),
  token('pwsh', 'function Test { Write-Output "ok" }', 'powershell', ['keyword', 'function']),
  token('Batch', '@echo off\nset NAME=hello', 'dos'),
  token('sql', 'SELECT id FROM users WHERE id = 1;', 'sql', ['keyword', 'SELECT']),
  token('postgresql', 'SELECT 1::integer;', 'pgsql', ['keyword', 'SELECT']),
  token('html', '<style>.demo { color: red }</style><script>const n = 1;</script>', 'xml', ['keyword', 'const']),
  token('html', '<style>.demo { color: red }</style>', 'xml', ['selector-class', '.demo']),
  token('css', '.a { color: red }', 'css', ['selector-class', '.a']),
  token('json', '{"hello":"💡"}', 'json', ['attr', '"hello"']),
  token('yml', 'enabled: true\namount: 12', 'yaml', ['attr', 'enabled:']),
  token('YAML', 'value: <%= puts "ruby" %>', 'yaml', ['string', '"ruby"']),
  token('TOML', '[[products]]\n[package.metadata]\n"task key".name = "test"\nfeatures = [true]\ntext = """one\ntwo"""', 'ini', ['attr', '"task key".name']),
  token('toml', 'text = """one\ntwo"""', 'ini', ['string', '"""one\ntwo"""']),
  token('Dockerfile', 'FROM node:22\nRUN echo "ok"', 'dockerfile', ['string', '"ok"']),
  token('lua', 'local n = 1', 'lua', ['keyword', 'local']),
  token('dart', 'void main() { print("ok"); }', 'dart'),
  token('r', 'value <- function(x) TRUE', 'r', ['keyword', 'function']),
  token('julia', 'function greet()\n println("hi")\nend', 'julia', ['keyword', 'function']),
  token('julia-repl', 'julia> println("hi")\nhi', 'julia-repl', ['string', '"hi"']),
  token('scala', 'object Main extends App { val name = "hi" }', 'scala', ['keyword', 'object']),
  token('hs', 'module Main where\nmain = putStrLn "Hello"', 'haskell', ['keyword', 'module']),
  token('hbs', '<b>{{name}}</b>', 'handlebars', ['name', 'b']),
  token('jinja', '<p>{% if user %}{{ user }}{% endif %}</p>', 'django', ['name', 'p']),
  token('brainfuck', '++[>++<-]>.', 'brainfuck'),
  token('http', 'POST /demo HTTP/1.1\nContent-Type: application/json\n\n{"id": 42}', 'http', ['attribute', 'Content-Type']),
];

function inventory() {
  const names = hljs.listLanguages();
  return names.map(name => {
    const grammar = hljs.getLanguage(name);
    const required = new Set();
    const seen = new Set();
    const walk = mode => {
      if (!mode || typeof mode !== 'object' || seen.has(mode)) return;
      seen.add(mode);
      for (const child of [mode.subLanguage ?? []].flat()) if (child !== name) required.add(child);
      for (const property of ['contains', 'starts', 'variants']) for (const child of [mode[property]].flat()) walk(child);
    };
    walk(grammar);
    return { name, aliases: (grammar.aliases ?? []).filter(alias => hljs.getLanguage(alias) === grammar), requires: [...required] };
  });
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    const file = path.resolve(temp, `.${url.pathname}`);
    if (!file.startsWith(temp + path.sep)) { response.writeHead(404).end(); return; }
    const extension = path.extname(file);
    const type = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' }[extension] ?? 'application/octet-stream';
    const data = await fs.readFile(file);
    response.writeHead(200, { 'content-type': type }).end(data);
  } catch {
    response.writeHead(404).end();
  }
});

// Exercise the proposed shared hook without modifying markdown-buffer.ts on disk.
const temporaryFenceHook = process.env.INKSTONE_TEST_TEMPORARY_FENCE_HOOK === '1';
const strictFence = temporaryFenceHook || process.env.INKSTONE_CHECK_INTEGRATED_FENCE === '1';
const fenceHookPlugin = {
  name: 'test-markdown-buffer-code-fence-hook',
  enforce: 'pre',
  transform(source, id) {
    if (!id.replaceAll('\\', '/').endsWith('/src/markdown-buffer.ts') || source.includes('preserveCodeFence(')) return;
    const anchor = '  if (!raw || before === raw) return canonical;';
    assert.ok(source.includes(anchor), 'shared editSpelling hook drifted');
    const hook = '  if (raw && before !== canonical) {\n    const fenced = preserveCodeFence(raw, oldNodes, newNodes, (candidate, expected) => sameMarkdown(candidate, expected === newNodes ? canonical : render(expected, codec), definitions, codec));\n    if (fenced !== undefined) return fenced;\n  }\n';
    return "import { preserveCodeFence } from './code-fence-spelling';\n" + source.replace(anchor, hook + anchor);
  },
};

let browser;
try {
  if (temporaryFenceHook) console.log('Testing the proposed shared fence hook in the temporary bundle.');
  await build({ configFile: false, root, base: './', logLevel: 'silent', plugins: temporaryFenceHook ? [fenceHookPlugin] : [], build: {
    outDir: temp, chunkSizeWarningLimit: 2000, rollupOptions: { input: path.join(root, 'tests/code-highlight.html') },
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.INKSTONE_TEST_BROWSER || undefined, headless: true });
  const page = await browser.newPage();
  const pageErrors = [], external = [], loaded = [];
  const rustRequested = Promise.withResolvers(), rustRelease = Promise.withResolvers();
  page.on('pageerror', error => pageErrors.push(error.stack || error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { external.push(url.href); await route.abort(); return; }
    loaded.push(url.pathname);
    if (/\/rust-[^/]+\.js$/.test(url.pathname)) {
      rustRequested.resolve();
      await rustRelease.promise;
    }
    await route.continue();
  });
  await page.goto(`${origin}/tests/code-highlight.html`);
  await page.waitForFunction(() => typeof window.raw === 'function');

  await step('a delayed offline grammar decorates the active snapshot and does not enter undo or move selection', async () => {
    assert.equal(await page.evaluate(() => codeLanguageReady('rust')), false);
    assert.equal(loaded.some(url => /\/rust-/.test(url)), false);
    await page.evaluate(() => putMarkdown('```rust\nfn old() {}\n```'));
    await Promise.race([rustRequested.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Rust chunk not requested')), 5000).unref())]);
    const fixture = '\ufeff# Active\r\n\r\n``` RuSt linenos="right"  \r\nfn current() {}\r\n```` \r\n';
    const before = await page.evaluate(source => {
      putMarkdown(source);
      editor.commands.setTextSelection(3);
      transactions.length = 0;
      return { selection: editor.state.selection.toJSON(), depth: depth(), text: raw() };
    }, fixture);
    assert.equal(await page.locator('.tiptap pre span').count(), 0);
    rustRelease.resolve();
    await page.locator('.tiptap pre .hljs-keyword').waitFor();
    assert.equal(await page.locator('.tiptap pre').textContent(), 'fn current() {}');
    const byArrival = await page.evaluate(() => ({ selection: editor.state.selection.toJSON(), depth: depth(), text: raw(), transactions }));
    assert.deepEqual(byArrival, { ...before, text: fixture, transactions: [{ docChanged: false, history: false, trailing: true }] });
    assert.equal(loaded.filter(url => /\/rust-/.test(url)).length, 1);
  });

  await step('opening, view projection, rich edits, undo/redo, and reopening preserve BOM, CRLF, case, info, and nested fences', async () => {
    const original = '\ufeff# 原稿 ## \r\n\r\n~~~~  PyThOn print="码"  \r\nold = "💡"\r\n~~~~~  \r\n\r\n> ~~~  JS meta=quoted  \r\n> const nested = 2;\r\n> ~~~~  \r\n\r\n``` Unknown full=info  \r\noriginal  \r\n```\r\n\r\n旁边段落\n';
    const state = await page.evaluate(original => {
      putMarkdown(original);
      const before = raw();
      putMarkdown(raw()); // Same buffer projection on the way from source to rich view.
      const switched = raw();
      const paragraph = replace('旁边段落', '替换段落');
      const top = replace('old', 'new_name');
      const nested = replace('nested', 'inner');
      const depthBeforeUndo = depth();
      const undone = [];
      for (let index = 0; index < depthBeforeUndo; index++) { editor.commands.undo(); undone.push(raw()); }
      const redone = [];
      for (let index = 0; index < depthBeforeUndo; index++) { editor.commands.redo(); redone.push(raw()); }
      putMarkdown(raw());
      return { before, switched, paragraph, top, nested, undone, redone, reopened: raw(), errors };
    }, original);
    const paragraph = original.replace('旁边段落', '替换段落');
    const top = paragraph.replace('old =', 'new_name =');
    const nested = top.replace('nested =', 'inner =');
    for (const [key, expected] of Object.entries({ before: original, switched: original, paragraph, top, nested, reopened: nested })) {
      assert.deepEqual(utf8(state[key]), utf8(expected), `${key}: ${JSON.stringify(state[key])}`);
    }
    assert.equal(state.undone.at(-1), original);
    assert.equal(state.redone.at(-1), nested);
    assert.deepEqual(state.errors, []);
  });

  await step('source-range edits preserve closed, open, nested, and adjacent fences and their info', async () => {
    const backticks = 'start\n`````\nend';
    const inlineBackticks = 'start = "`````"';
    const cases = [
      { source: '```  PyThOn  \r\nstart\r\n```\r\n', insertion: 'start\n```~\nend', expected: '````  PyThOn  \r\nstart\r\n```~\r\nend\r\n````\r\n' },
      { source: '~~~  Unknown  \r\nstart\r\n~~~\r\n', insertion: 'start\n~~~`\nend', expected: '~~~~  Unknown  \r\nstart\r\n~~~`\r\nend\r\n~~~~\r\n' },
      { source: '\ufeff~~~  PyThOn meta="raw"  \r\nstart\r\n~~~~  \r\n', insertion: backticks },
      { source: '\ufeff~~~  PyThOn meta="raw"  \r\nstart\r\n', insertion: backticks },
      { source: '\ufeff~~~  PyThOn meta="raw"  \r\nstart', insertion: backticks },
      { source: '~~~ ~custom meta=`x`\r\nstart\r\n~~~\r\n', insertion: backticks, info: '~custom meta=`x`' },
      { source: '~~~ ~custom meta=`x`\r\nstart\r\n~~~\r\n', insertion: 'start\n~~~~~\nend', info: '~custom meta=`x`', expected: '~~~~~~ ~custom meta=`x`\r\nstart\r\n~~~~~\r\nend\r\n~~~~~~\r\n' },
      { source: '``` Unknown meta=\\\\+\r\nstart\r\n```\r\n', insertion: inlineBackticks, info: 'Unknown meta=\\+' },
      { source: '- item\r\n\r\n  > ~~~  Unknown info  \r\n  > start\r\n  > ~~~~  \r\n', insertion: 'start\n~~~~~\nend', expected: '- item\r\n\r\n  > ~~~~~~  Unknown info  \r\n  > start\r\n  > ~~~~~\r\n  > end\r\n  > ~~~~~~  \r\n' },
      { source: '~~~  PyThOn one  \r\nstart\r\n~~~~  \r\n\r\n~~~  PyThOn two  \r\nstart\r\n~~~\r\n', insertion: backticks },
    ];
    for (const { source, insertion, info, expected = source.replaceAll('start', insertion.replaceAll('\n', '\r\n')) } of cases) {
      assert.equal(await page.evaluate(({ source, insertion }) => rewriteFence(source, 'start', insertion), { source, insertion }), expected);
      const result = await page.evaluate(({ source, insertion, strictFence }) => {
        putMarkdown(source);
        const original = editor.state.doc;
        const codec = editor.markdown;
        const printed = editor.getMarkdown();
        const parsed = editor.schema.nodeFromJSON(codec.parse(printed));
        const code = [];
        parsed.descendants(node => { if (node.type.name === 'codeBlock') code.push(node.attrs.language); });
        if (!strictFence) return { code };
        const codeBlocks = doc => {
          const blocks = [];
          doc.descendants(node => { if (node.type.name === 'codeBlock') blocks.push(node.toJSON()); });
          return JSON.stringify(blocks);
        };
        const transaction = editor.state.tr;
        for (const { from, to } of findMatches(original, 'start').reverse()) transaction.insertText(insertion, from, to);
        editor.view.dispatch(transaction);
        const written = raw();
        const model = codeBlocks(editor.state.doc);
        const undo = editor.commands.undo() && raw();
        const redo = editor.commands.redo() && raw();
        putMarkdown(written);
        return { code, written, undo, redo, reopen: codeBlocks(editor.state.doc) === model };
      }, { source, insertion, strictFence });
      if (info) assert.deepEqual(result.code, [info]);
      if (strictFence) {
        assert.equal(result.written, expected);
        assert.equal(result.undo, source);
        assert.equal(result.redo, expected);
        assert.equal(result.reopen, true);
      }
    }
    if (strictFence) {
      const fence = '> ~~~ Unknown  \r\n> start\r\n> ~~~\r\n';
      const prefix = (fence + '>\r\n').repeat(68);
      const source = prefix + fence;
      const written = await page.evaluate(source => {
        putMarkdown(source);
        const { from, to } = findMatches(editor.state.doc, 'start').at(-1);
        editor.view.dispatch(editor.state.tr.insertText('start\n~~~~~\nend', from, to));
        return raw();
      }, source);
      assert.equal(written, prefix + '> ~~~~~~ Unknown  \r\n> start\r\n> ~~~~~\r\n> end\r\n> ~~~~~~\r\n');
    }
  });

  await step(`${fixtures.length} language fixtures cover mainstream labels, native aliases, and embedded grammars`, async () => {
    const results = await page.evaluate(async fixtures => Promise.all(fixtures.map(async ({ label, text, expected }) => {
      const language = resolveCodeLanguage(label);
      return { language, loaded: await loadCodeLanguage(expected), spans: highlightCode(expected, text) };
    })), fixtures);
    for (const [index, fixture] of fixtures.entries()) {
      const { language, loaded, spans } = results[index];
      assert.equal(language, fixture.expected, fixture.label);
      assert.equal(loaded, true, fixture.label);
      assert.ok(spans.length, fixture.label);
      if (fixture.match) {
        const [kind, value] = fixture.match;
        assert.ok(spans.some(span => span.className.split(' ').includes(`hljs-${kind}`) && fixture.text.slice(span.from, span.to) === value),
          `${fixture.label}: ${JSON.stringify(spans.map(span => [span.className, fixture.text.slice(span.from, span.to)]))}`);
      }
      if (fixture.expected === 'http') assert.ok(spans.every(span => span.to <= fixture.text.indexOf('\n\n') + 2));
    }
  });

  await step('keyboard fence shortcuts and rich HTML paste retain case, symbols, unknown labels, blank labels, and info', async () => {
    const keyboardCases = ['PyTHon', 'C++', 'json5', 'unknown-ext', 'tsx', 'PyTHon title="demo"', 'C++ line-numbers', 'unknown-ext meta=x', ''].map(info => ({ typed: '```' + info, key: 'Enter', info: info || null }));
    keyboardCases.push({ typed: '```', key: 'Space', info: null });
    for (const { typed, key, info } of keyboardCases) {
      await page.evaluate(() => putMarkdown(''));
      await page.locator('.tiptap').focus();
      await page.keyboard.type(typed);
      await page.keyboard.press(key);
      const model = await page.evaluate(() => ({ node: editor.state.doc.firstChild.type.name, info: editor.state.doc.firstChild.attrs.language }));
      assert.deepEqual(model, { node: 'codeBlock', info }, typed);
    }
    const pasted = await page.evaluate(() => {
      putMarkdown('~~~  PyThOn title="示例"\nprint(1)\n~~~');
      const { html } = copyFirstCodeBlock();
      putMarkdown('');
      editor.view.pasteHTML(html);
      return { html, info: editor.state.doc.firstChild.attrs.language, markdown: raw() };
    });
    assert.match(pasted.html, /language-PyThOn inkstone-code-info-/);
    assert.match(pasted.html, /hljs-/);
    assert.equal(pasted.info, 'PyThOn title="示例"');
    assert.match(pasted.markdown, /^```PyThOn title="示例"\nprint\(1\)\n```/);
  });

  await step('code decorations survive local edits, attribute changes, and code block removal', async () => {
    const outcome = await page.evaluate(() => {
      putMarkdown('Heading\n\n```js\nconst saved = 1;\n```\n\n> ```js\n> const changed = 2;\n> ```\n\nEnd');
      const tokenSpans = () => Array.from(editor.view.dom.querySelectorAll('pre > code'), code =>
        Array.from(code.querySelectorAll('span'), span => [span.className, span.textContent]));
      const before = tokenSpans();
      replace('changed', 'new_name');
      const edited = tokenSpans();
      const changed = findMatches(editor.state.doc, 'new_name')[0];
      const pos = editor.state.doc.resolve(changed.from).before();
      editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, 'language', 'unknown-code'));
      const unknown = tokenSpans();
      editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, 'language', 'js'));
      const restored = tokenSpans();
      editor.commands.setTextSelection(changed.from);
      editor.commands.toggleCodeBlock();
      return { before, edited, unknown, restored, outside: editor.view.dom.querySelectorAll('p [class*="hljs-"]').length };
    });
    assert.deepEqual(outcome.before, [[['hljs-keyword', 'const'], ['hljs-number', '1']], [['hljs-keyword', 'const'], ['hljs-number', '2']]]);
    assert.deepEqual(outcome.edited, outcome.before);
    assert.deepEqual(outcome.unknown, [outcome.before[0], []]);
    assert.deepEqual(outcome.restored, outcome.before);
    assert.equal(outcome.outside, 0);
  });

  await step('code search text maintains 4.5:1 contrast on the actual search fill', async () => {
    const samples = await page.evaluate(() => {
      putMarkdown('```js\nconst thing = 42; // demo demo\n```');
      search('demo');
      const active = editor.view.dom.querySelector('.hljs-comment.search-current');
      const other = editor.view.dom.querySelector('.hljs-comment.search-match:not(.search-current)');
      const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      function contrast(span) {
        const foreground = getComputedStyle(span).color;
        canvas.clearRect(0, 0, 2, 1);
        canvas.fillStyle = getComputedStyle(span.closest('pre')).backgroundColor;
        canvas.fillRect(0, 0, 1, 1);
        canvas.fillStyle = getComputedStyle(span).backgroundColor;
        canvas.fillRect(0, 0, 1, 1);
        canvas.fillStyle = foreground;
        canvas.fillRect(1, 0, 1, 1);
        const data = canvas.getImageData(0, 0, 2, 1).data;
        const linear = channel => channel / 255 <= .04045 ? channel / 255 / 12.92 : ((channel / 255 + .055) / 1.055) ** 2.4;
        const luminance = (offset) => [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => sum + weight * linear(data[offset + index]), 0);
        const background = luminance(0), text = luminance(4);
        return (Math.max(background, text) + .05) / (Math.min(background, text) + .05);
      }
      const presets = [['light', 'paper'], ['dark', 'night'], ...['github', 'newsprint', 'pixyll', 'whitey'].map(preset => ['light', preset])];
      const contrasts = presets.map(([theme, preset]) => {
        Object.assign(document.documentElement.dataset, { theme, preset });
        return { preset, active: contrast(active), other: contrast(other) };
      });
      search('');
      Object.assign(document.documentElement.dataset, { theme: 'light', preset: 'paper' });
      return contrasts;
    });
    assert.ok(samples.every(({ active, other }) => active >= 4.5 && other >= 4.5), JSON.stringify(samples));
    console.log(`Search contrast minimum ${Math.min(...samples.flatMap(({ active, other }) => [active, other])).toFixed(2)}:1 across six presets.`);
  });

  await step('regular, nested, unknown, unlabeled, plaintext, and over-budget code export safely with math and offline CSS', async () => {
    const baseline = await page.evaluate(async () => {
      const sensitive = '<img src=x onerror=alert(1)> & "💡"';
      const long = 'const phrase = "long"; '.repeat(MAX_HIGHLIGHT_LENGTH / 10);
      const value = ['```HTML title="a"\n' + sensitive + '\n```', '> ```Python line-numbers\n> def greet(): return 5\n> ```',
        '```no-such-lang\nconst x = "plain";\n```', '```\nconst x = "plain";\n```',
        '```txt\nconst x = "plain";\n```', '```js\n' + long + '\n```', 'Formula $x^2 + 1$.'].join('\n\n');
      putMarkdown(value);
      const rich = await serialize(), source = await serialize(value);
      const code = editor.view.dom.querySelector('pre > code');
      const live = code.querySelector('.hljs-name');
      const light = getComputedStyle(live).color;
      document.documentElement.dataset.theme = 'dark';
      const dark = getComputedStyle(live).color;
      const detached = document.createElement('template');
      detached.innerHTML = '<pre data-inkstone-source="html"><code class="language-JS">const x = 1;</code></pre><pre><code class="language-JS">const x = 1;</code></pre>';
      const synchronous = highlightReadyCodeDOM(detached.content, { inlineColors: true });
      const sourceOnly = await serialize('```elixir\ndefmodule Example do\nend\n```');
      return { value, raw: raw(), rich, source, light, dark, synchronous, syncHtml: detached.innerHTML, clipboard: copyFirstCodeBlock(), sourceOnly, domHasImage: !!code.querySelector('img') };
    });
    assert.deepEqual(baseline.rich, baseline.source);
    assert.deepEqual(baseline.rich.before, baseline.rich.after);
    assert.equal(baseline.rich.highlighted, 2);
    assert.equal(baseline.raw, baseline.value);
    assert.equal(baseline.domHasImage, false);
    assert.match(baseline.rich.html.slice(0, 500), /&lt;<\/span><span[^>]+class="[^"]*hljs-name[^"]*">img<\/span>/);
    assert.ok(!/<img\b/.test(baseline.rich.html));
    assert.match(baseline.rich.html, /class="katex/);
    assert.match(baseline.rich.css, /--syntax-keyword:/);
    assert.match(baseline.rich.css, /data:font\//);
    assert.ok(Buffer.byteLength(baseline.rich.html) < 40 * 1024 * 1024);
    assert.ok(Buffer.byteLength(baseline.rich.css) < 2 * 1024 * 1024);
    assert.notEqual(baseline.light, baseline.dark);
    assert.equal(baseline.synchronous, 1);
    assert.match(baseline.syncHtml, /data-inkstone-source="html"><code class="language-JS">const x = 1;/);
    assert.match(baseline.syncHtml, /class="hljs-keyword" style="color:#[a-f0-9]{6}">const<\/span>/);
    assert.match(baseline.clipboard.html, /class="hljs-tag hljs-name" style="color:#[a-f0-9]{6}">img<\/span>/);
    assert.equal(baseline.clipboard.text, '<img src=x onerror=alert(1)> & "💡"');
    assert.equal(baseline.sourceOnly.highlighted, 1);
  });

  await step('export colors all 200 eligible long fences and respects the remaining HTML budget', async () => {
    const result = await page.evaluate(async () => {
      const block = '```js\n' + 'const v = 1; // note\n'.repeat(95) + '```';
      const blocks = Array(200).fill(block).join('\n\n');
      const value = blocks + '\n\n' + 'x'.repeat(496198 - blocks.length - 2);
      putMarkdown(value);
      const editorHighlighted = editor.view.dom.querySelectorAll('pre:has(.hljs-keyword)').length;
      const { before, after, highlighted, html } = await serialize();
      const template = document.createElement('template');
      template.innerHTML = '<pre><code class="language-js">const x = 1;</code></pre>'.repeat(2);
      const originalText = template.content.textContent;
      const budget = new TextEncoder().encode(template.innerHTML).length + 150;
      const limited = highlightReadyCodeDOM(template.content, { maxHTMLBytes: budget });
      return { editorHighlighted, highlighted, documentSize: value.length, contentsMatch: before.every((text, index) => text === after[index]),
        htmlSize: new TextEncoder().encode(html).length, limited, limitedText: template.content.textContent === originalText,
        withinBudget: new TextEncoder().encode(template.innerHTML).length <= budget };
    });
    assert.equal(result.documentSize, 496198);
    assert.equal(result.editorHighlighted, 200);
    assert.equal(result.highlighted, 200);
    assert.ok(result.contentsMatch && result.limitedText && result.withinBudget);
    assert.equal(result.limited, 1);
    console.log(`Dense export: ${result.highlighted}/${result.editorHighlighted} blocks, ${result.htmlSize} HTML bytes.`);
  });

  await step('four-times CPU throttling retains 22,500 code tokens through five leading paragraph edits', async () => {
    const profile = await page.context().newCDPSession(page);
    await profile.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    try {
      const measured = await page.evaluate(() => {
        const block = '```js\n' + 'const v = 1; // note\n'.repeat(5) + '```';
        const blocks = 'Lead\n\n' + Array(1500).fill(block).join('\n\n');
        const value = blocks + '\n\n' + 'x'.repeat(211513 - blocks.length - 2);
        putMarkdown(value);
        const plugin = editor.state.plugins.find(plugin => plugin.key.startsWith('inkstoneCodeHighlight$'));
        const read = () => plugin.getState(editor.state).decorations.find();
        const original = read();
        const dispatchTimes = [];
        for (let i = 0; i < 5; i++) {
          const start = performance.now();
          editor.view.dispatch(editor.state.tr.insertText('X', 2));
          dispatchTimes.push(Math.round(performance.now() - start));
        }
        const current = read();
        return { characters: value.length, retained: original.length, time: dispatchTimes, reused: current.length === original.length &&
          current.every((decoration, index) => decoration.type === original[index].type && decoration.from === original[index].from + 5) };
      });
      assert.deepEqual({ characters: measured.characters, retained: measured.retained, reused: measured.reused }, { characters: 211513, retained: 22500, reused: true });
      console.log(`Dense edit dispatch milliseconds: ${measured.time.join(', ')}.`);
    } finally {
      await profile.send('Emulation.setCPUThrottlingRate', { rate: 1 });
      await profile.detach();
    }
  });

  await step('an unavailable lazy grammar stays plain, keeps the source, and shares a failed request', async () => {
    const blocked = /\/abnf-[^/]+\.js$/;
    let misses = 0;
    await page.route(blocked, route => { misses++; return route.abort(); });
    const outcome = await page.evaluate(async () => {
      const value = '```ABNF\nname = "a"\n```';
      putMarkdown(value);
      const first = loadCodeLanguage('abnf');
      return { same: first === loadCodeLanguage('abnf'), loaded: await first, source: raw(), exported: await serialize() };
    });
    assert.equal(outcome.same, true);
    assert.equal(outcome.loaded, false);
    assert.equal(outcome.source, '```ABNF\nname = "a"\n```');
    assert.equal(outcome.exported.highlighted, 0);
    assert.equal(misses, 1);
    await page.unroute(blocked);
  });

  await step('192 built-in grammars, one plaintext mode, and every effective upstream alias load from local assets', async () => {
    assert.equal(hljs.versionString, '11.12.0');
    const upstream = inventory();
    assert.equal(upstream.length, 193);
    const matrix = await browser.newPage();
    await matrix.route('**/*', async route => {
      if (new URL(route.request().url()).origin === origin) await route.continue();
      else { external.push(route.request().url()); await route.abort(); }
    });
    await matrix.goto(`${origin}/tests/code-highlight.html`);
    const issues = await matrix.evaluate(async upstream => {
      const issues = [];
      if (Object.keys(codeGrammars).length !== upstream.length) issues.push('grammar count');
      for (const { name, aliases, requires } of upstream) {
        const grammar = codeGrammars[name];
        if (JSON.stringify(grammar.aliases ?? []) !== JSON.stringify(aliases)) issues.push(`${name} alias list`);
        if (JSON.stringify(grammar.requires ?? []) !== JSON.stringify(requires)) issues.push(`${name} dependencies`);
        for (const alias of [name, ...aliases]) if (resolveCodeLanguage(alias.toUpperCase() + ' info') !== name) issues.push(`${name} label ${alias}`);
      }
      await Promise.all(upstream.filter(({ name }) => name !== 'plaintext').map(async ({ name }) => {
        if (!await loadCodeLanguage(name) || !codeLanguageReady(name)) issues.push(`${name} registration`);
      }));
      if (highlightLanguage('plaintext', 4) || highlightLanguage('unrecognized', 4) || highlightLanguage('js', MAX_HIGHLIGHT_LENGTH + 1)) issues.push('plain fallback');
      return issues;
    }, upstream);
    assert.deepEqual(issues, []);
    assert.deepEqual(external, []);
    assert.deepEqual(pageErrors, []);
    console.log(`${upstream.length - 1} grammar registrations, ${upstream.reduce((total, entry) => total + entry.aliases.length, 0)} effective aliases, 0 external requests.`);
  });
} finally {
  if (browser) await browser.close();
  server.close();
  await fs.rm(temp, { recursive: true, force: true });
}
