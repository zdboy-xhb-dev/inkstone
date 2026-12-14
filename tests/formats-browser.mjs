import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js/lib/zip-native.js';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import { mermaidFixtures } from './mermaid-fixtures.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = await mkdtemp(path.join(os.tmpdir(), 'inkstone-formats-'));
const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-src 'none'; object-src 'none'; form-action 'none'";
let browser, service;
try {
  const vite = { root, configFile: false, logLevel: 'error', build: { outDir: output, emptyOutDir: true, rollupOptions: { input: path.join(root, 'tests/formats-browser.html') } } };
  await build(vite);
  service = await preview({ ...vite, preview: { host: '127.0.0.1', port: 0, headers: { 'Content-Security-Policy': csp } } });
  const address = service.httpServer.address();
  const url = `http://127.0.0.1:${address.port}`;
  const executablePath = process.env.INKSTONE_TEST_CHROMIUM;
  const launch = executablePath ? { executablePath } : process.platform === 'win32' && !existsSync(chromium.executablePath()) ? { channel: 'msedge' } : {};
  browser = await chromium.launch(launch);
  const context = await browser.newContext();
  const network = [];
  await context.route('**/*', route => {
    const request = route.request().url();
    if (request.startsWith(url + '/')) return route.continue();
    network.push(request);
    return route.abort();
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(url + '/tests/formats-browser.html');
  await page.waitForFunction(() => !!window.inkstoneFormats);

  const diagrams = [
    ['mermaid', 'flowchart LR\nA[中文开始] --> B[流程结束]', '中文开始'],
    ['mermaid', 'sequenceDiagram\nparticipant A as 客户端\nparticipant B as 服务端\nA->>B: 请求记录', '请求记录'],
    ['mermaid', 'mindmap\n  root((主题))\n    分支\n      实作\n    验收', '分支'],
    ['mermaid', 'stateDiagram-v2\nstate "准备" as ready\n[*] --> ready', '准备'],
    ['mermaid', 'classDiagram\nclass Book["文稿"]\nclass Directory["工作区"]\nDirectory --> Book', '文稿'],
    ['mermaid', 'gantt\ntitle 写作计划\ndateFormat YYYY-MM-DD\nsection 进度\n起稿 :draft, 2026-12-01, 2d', '起稿'],
    ['flow', 's=>start: 开始\nc=>condition: 完成？\ne=>end: 结束\ns->c\nc(yes)->e', '完成？'],
    ['sequence', 'Title: 消息流\nparticipant 客户端\n客户端->服务端: 你好\nNote right of 服务端: 收到', '收到'],
  ];
  const rendered = await page.evaluate(async diagrams => {
    const f = window.inkstoneFormats;
    const results = await Promise.all(diagrams.map(([language, source], index) => f.renderFormat({ kind: 'diagram', language, source }, { theme: index % 2 ? 'dark' : 'light' })));
    const previews = await Promise.all(results.map(async result => {
      if (result.error) return { error: result.error };
      const template = document.createElement('template');
      template.innerHTML = result.html;
      const image = template.content.querySelector('img');
      document.body.append(image);
      await image.decode();
      const svg = new TextDecoder().decode(Uint8Array.from(atob(image.src.split(',')[1]), character => character.charCodeAt(0)));
      const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
      return { svg: root.textContent, paths: root.querySelectorAll('path, line, polyline').length, width: image.naturalWidth, height: image.naturalHeight, style: root.getAttribute('style') };
    }));
    return previews;
  }, diagrams);
  for (const [index, result] of rendered.entries()) {
    assert.equal(result.error, undefined, `${diagrams[index][1]}\n${result.error}`);
    assert.ok(result.width > 20 && result.height > 20, JSON.stringify(result));
    assert.ok(result.paths > 0, diagrams[index][1]);
    assert.ok(result.svg.includes(diagrams[index][2]), diagrams[index][1]);
    if (index % 2) assert.match(result.style, /background-color:\s*rgb\(32, 35, 40\)/);
  }
  console.log(`通过 ${rendered.length} 种 Mermaid 与旧围栏图表，包含中文、尺寸和连线。`);

  const coverage = await page.evaluate(async fixtures => {
    const f = window.inkstoneFormats;
    const rendered = await Promise.all(fixtures.map((fixture, index) =>
      f.renderFormat({ kind: 'diagram', language: 'mermaid', source: fixture.source }, { theme: index % 2 ? 'dark' : 'light' })));
    return Promise.all(rendered.map(async result => {
      if (result.error) return { error: result.error };
      const template = document.createElement('template');
      template.innerHTML = result.html;
      const image = template.content.querySelector('img');
      document.body.append(image);
      await image.decode();
      const box = image.getBoundingClientRect();
      const svg = new TextDecoder().decode(Uint8Array.from(atob(image.src.split(',')[1]), character => character.charCodeAt(0)));
      const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
      return {
        role: root.getAttribute('aria-roledescription'),
        width: box.width,
        height: box.height,
        viewBox: root.getAttribute('viewBox'),
        shapes: root.querySelectorAll('path, line, polyline, rect, circle, ellipse, polygon').length,
        foreignObjects: root.querySelectorAll('foreignObject').length,
        labels: [...root.querySelectorAll('text, foreignObject')].map(node => node.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean),
        style: root.getAttribute('style'),
      };
    }));
  }, mermaidFixtures);
  const registered = [
    'c4', 'flowchart', 'flowchart-v2', 'swimlane', 'er', 'gitGraph', 'gantt', 'info', 'pie', 'quadrantChart',
    'xychart', 'requirement', 'sequence', 'class', 'classDiagram', 'state', 'stateDiagram', 'journey',
    'flowchart-elk', 'timeline', 'mindmap', 'kanban', 'sankey', 'packet', 'radar', 'block', 'treeView',
    'architecture', 'eventmodeling', 'ishikawa', 'venn', 'treemap', 'wardley', 'cynefin', 'railroad',
    'railroadEbnf', 'railroadAbnf', 'railroadPeg',
  ];
  assert.equal(registered.length, 38);
  for (const [index, fixture] of mermaidFixtures.entries()) {
    const result = coverage[index];
    assert.equal(result.error, undefined, `${fixture.name}\n${result.error}`);
    assert.equal(result.role, fixture.type, fixture.name);
    assert.ok(result.width > 20 && result.height > 20, `${fixture.name} ${result.width}x${result.height} ${result.viewBox}`);
    assert.ok(result.shapes > 0 || fixture.shapes === false, `${fixture.name} shapes=${result.shapes}`);
    assert.ok(result.labels.join('\n').includes(fixture.label), `${fixture.name} 缺少 ${fixture.label}: ${result.labels.join(' / ')}`);
    if (fixture.foreignObject) assert.ok(result.foreignObjects > 0, `${fixture.name} foreignObject=${result.foreignObjects}`);
    if (index % 2) assert.match(result.style, /background-color:\s*rgb\(32, 35, 40\)/, fixture.name);
  }
  const covered = new Set(coverage.map((result, index) => mermaidFixtures[index].registeredId ?? result.role));
  assert.deepEqual(
    [...covered].sort(),
    registered.slice().sort(),
  );
  console.log(`通过 ${mermaidFixtures.length} 个 Mermaid 图型夹具，覆盖 ${covered.size}/38 个注册 ID；旧 state defaultRenderer 已兼容路由到 stateDiagram-v2。`);

  const previewReadability = await page.evaluate(async source => {
    const f = window.inkstoneFormats;
    const host = document.createElement('div');
    host.style.cssText = 'width:720px;min-height:96px;max-height:42vh;overflow:auto;padding:12px 0 6px;border-top:1px solid rgb(221,216,207);overscroll-behavior:contain';
    document.body.append(host);
    const result = await f.mountFormatPreview(host, { kind: 'diagram', language: 'mermaid', source }, { theme: 'light' });
    const image = host.querySelector('img');
    const diagram = host.querySelector('.inkstone-diagram');
    await image.decode();
    const box = image.getBoundingClientRect();
    return {
      error: result.error,
      width: box.width,
      height: box.height,
      scrollWidth: diagram.scrollWidth,
      clientWidth: diagram.clientWidth,
      overflowX: getComputedStyle(diagram).overflowX,
    };
  }, mermaidFixtures.find(fixture => fixture.name === 'eventmodeling').source);
  assert.equal(previewReadability.error, undefined, previewReadability.error);
  assert.ok(previewReadability.width > 600 && previewReadability.height > 200, JSON.stringify(previewReadability));
  assert.equal(previewReadability.overflowX, 'auto');
  assert.ok(previewReadability.scrollWidth > previewReadability.clientWidth, JSON.stringify(previewReadability));
  console.log('通过独立 Mermaid 预览的宽图完整尺寸与横向滚动。');

  const local = await page.evaluate(async () => {
    const f = window.inkstoneFormats;
    const host = document.createElement('div');
    document.body.append(host);
    const malformed = { kind: 'diagram', language: 'mermaid', source: 'flowchart LR\nA-->' };
    const failed = await f.mountFormatPreview(host, malformed);
    const localError = host.querySelector('[role=status]')?.textContent;
    const first = f.mountFormatPreview(host, malformed);
    const second = f.mountFormatPreview(host, { ...malformed, source: 'flowchart LR\nA[修复]-->B[成功]' });
    await Promise.all([first, second]);
    const repaired = Boolean(host.querySelector('img'));
    const pending = f.mountFormatPreview(host, malformed);
    f.cancelFormatPreview(host);
    host.textContent = '继续编辑源码';
    await pending;
    const offline = await f.renderFormat({ ...malformed, source: 'flowchart LR\nA@{ img: "https://example.invalid/diagram.png" }' });
    return { error: failed.error, localError, repaired, text: host.textContent, offline: offline.error };
  });
  assert.ok(local.error);
  assert.match(local.localError, /图表无法渲染/);
  assert.equal(local.repaired, true);
  assert.equal(local.text, '继续编辑源码');
  assert.match(local.offline, /外部样式引用/);
  console.log('通过单块错误、连续修复、预览取消及外部资源降级。');

  const localized = await page.evaluate(async () => {
    const f = window.inkstoneFormats;
    const empty = { kind: 'diagram', language: 'mermaid', source: '' };
    const zh = await f.renderFormat(empty);
    const en = await f.renderFormat(empty, { locale: 'en' });
    const valid = await f.renderFormat({ kind: 'diagram', language: 'mermaid', source: 'flowchart LR\nA[开始]-->B[结束]' }, { locale: 'en' });
    const offline = await f.renderFormat({ kind: 'diagram', language: 'mermaid', source: 'flowchart LR\nA@{ img: "https://example.invalid/x.png" }' }, { locale: 'en' });
    const long = await f.renderFormat({ kind: 'diagram', language: 'mermaid', source: 'x'.repeat(50001) }, { locale: 'en' });
    const template = document.createElement('template');
    template.innerHTML = valid.html;
    return { zh: zh.error, en: en.error, offline: offline.error, long: long.error, alt: template.content.querySelector('img')?.alt };
  });
  assert.match(localized.zh, /请在此块输入 Mermaid 图表源码/);
  assert.match(localized.en, /Enter Mermaid diagram source/);
  assert.match(localized.offline, /cannot be rendered offline/);
  assert.match(localized.long, /exceeds 50,000 characters/);
  assert.equal(localized.alt, 'Mermaid diagram (flowchart-v2)');
  console.log('通过 Mermaid 空源、超长、外部资源与 alt 的 zh-CN/en 本地化。');

  const workbook = new ZipWriter(new BlobWriter(), { useWebWorkers: false, level: 6 });
  await workbook.add('content.json', new TextReader(JSON.stringify([
    { title: '首张画布', rootTopic: { title: '根', children: { attached: [{ title: '分支' }] } } },
    { title: '第二张画布', rootTopic: { title: '另一个根' } },
  ])));
  const archive = new Uint8Array(await (await workbook.close()).arrayBuffer());
  const mindmap = await page.evaluate(async bytes => {
    const f = window.inkstoneFormats;
    const result = await f.parseXMind(Uint8Array.from(bytes));
    return result.ok ? { preview: f.renderXMindPreview(result.document, 0), markdown: f.xmindToMarkdown(result.document) } : result;
  }, [...archive]);
  assert.match(mindmap.preview ?? '', /首张画布.*<ul><li>根<ul><li>分支/);
  assert.match(mindmap.markdown, /# 第二张画布\n\n## 另一个根/);
  console.log('通过浏览器本地分块的 XMind ZIP 读取、画布预览和 Markdown 大纲。');

  const exported = await page.evaluate(async () => {
    const f = window.inkstoneFormats;
    const template = document.createElement('template');
    template.innerHTML = '<h1>墨页离线测试</h1><p id="mix">中文行内 </p><table><tr><th>表格</th><td>数值</td></tr></table><p>结束段落</p>';
    const inputs = f.scanMarkdownFormats(String.raw`$\RR + x_1$ 与 \eqref{matrix}

$$
\begin{pmatrix} a & b \\ c & d \end{pmatrix}
\label{matrix}
$$

$$f(x)=\begin{cases}x & x>0 \\ 0 & x\le0\end{cases}\tag{B}\label{piece}$$

$\unknown{<说明>}$`);
    inputs.push({ kind: 'diagram', language: 'mermaid', source: 'flowchart LR\nA[起点]-->B[终点]' });
    inputs.slice(0, 2).forEach(input => template.content.querySelector('#mix').append(f.createFormatPlaceholder(document, input)));
    inputs.slice(2).forEach(input => {
      const node = f.createFormatPlaceholder(document, input);
      if (input.source.startsWith('\\unknown')) {
        delete node.dataset.raw;
        node.dataset.open = '$';
        node.dataset.close = '$';
      }
      template.content.append(node);
    });
    const { css, results } = await f.renderFormatPlaceholders(template.content, { macros: { '\\RR': '\\mathbb{R}' } });
    return { html: template.innerHTML, css, errors: results.map(item => item.error ?? null) };
  });
  assert.deepEqual(exported.errors.map(Boolean), [false, false, false, false, true, false], JSON.stringify(exported.errors));
  assert.match(exported.html, /<mtable/);
  assert.match(exported.html, /<code>\$\\unknown\{&lt;说明&gt;\}\$<\/code>/);
  assert.match(exported.html, /<annotation encoding="application\/x-tex">\\RR \+ x_1<\/annotation>/);
  assert.equal((exported.css.match(/data:font\/woff2;base64,/g) ?? []).length, 20);
  assert.ok(Buffer.byteLength(exported.css) < 2 * 1024 * 1024);
  assert.doesNotMatch(exported.css, /url\((?!"data:)/);
  const exportedPage = await context.newPage();
  await context.setOffline(true);
  await exportedPage.setContent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"><style>${exported.css}</style></head><body><article>${exported.html}</article></body></html>`);
  const layout = await exportedPage.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(Array.from(document.images, image => image.decode()));
    return {
      fonts: [...document.fonts].filter(font => font.status === 'loaded').map(font => font.family),
      equations: document.querySelectorAll('.katex').length,
      imageWidth: document.images[0]?.getBoundingClientRect().width,
      table: document.querySelector('td')?.textContent,
    };
  });
  assert.ok(layout.fonts.some(name => name.startsWith('KaTeX')));
  assert.equal(layout.equations, 4);
  assert.equal(layout.table, '数值');
  assert.ok(layout.imageWidth > 50);
  const pdfPath = process.env.INKSTONE_TEST_PDF;
  const pdf = await exportedPage.pdf({ printBackground: true, format: 'A4' });
  if (pdfPath) await writeFile(pdfPath, pdf, { flag: 'wx' });
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.length > 10_000);

  const foreignDiagrams = [
    { name: 'eventmodeling', source: mermaidFixtures.find(fixture => fixture.name === 'eventmodeling').source },
    { name: 'venn', source: mermaidFixtures.find(fixture => fixture.name === 'venn').source },
  ];
  const foreignRendered = await page.evaluate(async diagrams => {
    const f = window.inkstoneFormats;
    return Promise.all(diagrams.map(async diagram => {
      const result = await f.renderFormat({ kind: 'diagram', language: 'mermaid', source: diagram.source }, { theme: 'light' });
      return { name: diagram.name, error: result.error, html: result.html };
    }));
  }, foreignDiagrams);
  for (const result of foreignRendered) assert.equal(result.error, undefined, `${result.name}\n${result.error}`);
  const foreignPage = await context.newPage();
  await foreignPage.setViewportSize({ width: 1000, height: 900 });
  await foreignPage.setContent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"><style>body{margin:24px;background:#fff;color:#1c1b19;font:14px "Microsoft YaHei","Segoe UI",sans-serif}figure{margin:0 0 24px;padding:16px;border:1px solid #d8d2c7;border-radius:8px;break-inside:avoid}figcaption{font-weight:600;margin-bottom:8px}img{display:block;max-width:100%;height:auto;margin:0 auto}</style></head><body>${foreignRendered.map(result => `<figure id="${result.name}"><figcaption>${result.name} foreignObject labels</figcaption>${result.html}</figure>`).join('')}</body></html>`);
  const foreignLayout = await foreignPage.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(Array.from(document.images, image => image.decode()));
    return [...document.querySelectorAll('figure')].map(figure => {
      const image = figure.querySelector('img');
      const box = image.getBoundingClientRect();
      return { name: figure.id, width: box.width, height: box.height, source: image.src.slice(0, 30) };
    });
  });
  assert.equal(foreignLayout.length, 2, JSON.stringify(foreignLayout));
  for (const figure of foreignLayout) {
    assert.ok(figure.width > 300 && figure.height > 150, JSON.stringify(figure));
    assert.match(figure.source, /^data:image\/svg\+xml;base64,/);
  }
  const evidencePath = process.env.INKSTONE_TEST_MERMAID_EVIDENCE;
  if (evidencePath) {
    await mkdir(evidencePath, { recursive: true });
    await foreignPage.locator('#eventmodeling').screenshot({ path: path.join(evidencePath, 'eventmodeling-labels.png') });
    await foreignPage.locator('#venn').screenshot({ path: path.join(evidencePath, 'venn-labels.png') });
    await writeFile(path.join(evidencePath, 'foreign-labels.pdf'), await foreignPage.pdf({ printBackground: true, format: 'A4' }));
  }
  console.log(`通过断网 CSP 下 eventmodeling 与 venn 的 foreignObject 标签解码，尺寸 ${foreignLayout.map(figure => `${figure.name} ${Math.round(figure.width)}x${Math.round(figure.height)}`).join('、')}。`);

  assert.deepEqual(network, []);
  assert.deepEqual(pageErrors, []);
  console.log(`通过断网 HTML 中的 ${layout.equations} 个公式、${layout.fonts.length} 个加载的本地字体族、中文表格与 SVG，PDF ${pdf.length} 字节。`);
} finally {
  await browser?.close();
  await service?.close();
  await rm(output, { recursive: true, force: true });
}
