import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const raster = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const hostCsp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws:; frame-src blob:; object-src 'none'; base-uri 'none'; form-action 'none'";
const harness = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { HtmlDocumentPreview, sanitizeHtmlBody, renderHtmlBody } from '/src/HtmlDocumentPreview.tsx';
import '/src/styles.css';
import '/src/preferences-effects.css';
const root = createRoot(document.querySelector('#test-host'));
const created = [], revoked = [], calls = [], pending = [];
const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = blob => { const url = create(blob); created.push(url); return url; };
URL.revokeObjectURL = url => { revoked.push(url); revoke(url); };
const resolveImage = src => {
  calls.push(src);
  if (src === 'assets/slow.png') return new Promise(resolve => pending.push(resolve));
  if (src === 'assets/unavailable.png') return Promise.resolve('https://example.invalid/unavailable.png');
  return Promise.resolve(${JSON.stringify(raster)});
};
function render(source) {
  root.render(React.createElement(React.Fragment, null,
    React.createElement('textarea', { className: 'source-editor', 'aria-label': 'HTML source', defaultValue: source }),
    React.createElement(HtmlDocumentPreview, { source, resolveImage })));
}
window.previewHarness = { sanitizeHtmlBody, renderHtmlBody, render, calls, created, revoked,
  release: () => { for (const resolve of pending.splice(0)) resolve(${JSON.stringify(raster)}); },
  unmount: () => root.unmount() };
`;

const sample = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>网页样稿</title>
<link rel="stylesheet" href="https://example.invalid/site.css">
<style>.article { font-size: 19px; color: rgb(40, 80, 120); } #topic { text-align: right; }
p { line-height: 2; background-image: url('/assets/paper.png'); }</style>
</head><body><h1 class="article" id="topic" onclick="">中文标题</h1>
<p style="text-align: center; color: rgb(10, 20, 30); background-image: url('https://example.invalid/background.png')">离线<strong>预览</strong> <a href="https://example.invalid/article">文章</a></p>
<table><thead><tr><th>项目</th><th>数量</th></tr></thead><tbody><tr><td colspan="2">中文表格</td></tr></tbody></table>
<img src="assets/photo.png" alt="本地图像"><img src="assets/photo.png" alt="第二张图像">
<img src="assets/unavailable.png" alt="图片不可用"><img src="https://example.invalid/photo.png" alt="外部图像">
<img src="/assets/cover.png" alt="绝对路径图像">
<form action="https://example.invalid/submit"><input name="search"></form>
<iframe src="https://example.invalid/frame"></iframe><object data="https://example.invalid/object"></object>
<script type="application/json">{"title":"网页样稿"}</script></body></html>`;

test('HTML preview sanitizes offline content and isolates the frame', { timeout: 120_000 }, async t => {
  const plugin = {
    name: 'html-preview-test-harness',
    resolveId(id) { if (id === 'virtual:html-preview-harness') return '\0html-preview-harness'; },
    load(id) { if (id === '\0html-preview-harness') return harness; },
  };
  const built = await build({ root, configFile: false, logLevel: 'silent', plugins: [plugin],
    build: { write: false, minify: false, rollupOptions: { input: 'virtual:html-preview-harness', output: { entryFileNames: 'harness.js' } } } });
  const assets = new Map(built.output.map(item => ['/' + item.fileName, item]));
  const css = [...assets.keys()].filter(name => name.endsWith('.css')).map(name => `<link rel="stylesheet" href="${name}">`).join('');
  const unexpectedPaths = [];
  const server = createServer((request, response) => {
    if (request.url === '/__html_preview_test__') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.setHeader('Content-Security-Policy', hostCsp);
      response.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${css}</head><body><div id="test-host" class="source-column"></div><script type="module" src="/harness.js"></script></body></html>`);
      return;
    }
    const asset = assets.get(request.url);
    if (!asset) { if (request.url !== '/favicon.ico') unexpectedPaths.push(request.url); response.statusCode = 404; response.end(); return; }
    response.setHeader('Content-Type', request.url.endsWith('.css') ? 'text/css' : 'text/javascript');
    response.end(asset.type === 'chunk' ? asset.code : asset.source);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const executablePath = process.env.INKSTONE_TEST_CHROMIUM;
  const launch = executablePath ? { executablePath } : process.platform === 'win32' && !existsSync(chromium.executablePath()) ? { channel: 'msedge' } : {};
  const browser = await chromium.launch({ ...launch, headless: true });
  const context = await browser.newContext({ viewport: { width: 900, height: 800 } });
  const network = [];
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith(origin + '/') || url.startsWith('blob:') || url.startsWith('data:')) return route.continue();
    network.push(url);
    return route.abort();
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await browser.close(); await server.close(); });
  await page.goto(origin + '/__html_preview_test__');
  await page.waitForFunction(() => Boolean(window.previewHarness));

  await t.test('static body retains Chinese text, tables and safe inline typography', async () => {
    const result = await page.evaluate(source => {
      const html = window.previewHarness.sanitizeHtmlBody(source);
      const template = document.createElement('template');
      template.innerHTML = html;
      return {
        html,
        title: template.content.querySelector('h1')?.textContent,
        cell: template.content.querySelector('td')?.textContent,
        colspan: template.content.querySelector('td')?.getAttribute('colspan'),
        textAlign: template.content.querySelector('p')?.style.textAlign,
        background: template.content.querySelector('p')?.style.backgroundImage,
        active: template.content.querySelectorAll('script,style,form,input,iframe,object,link,meta').length,
        links: template.content.querySelectorAll('[href],[src],[onclick]').length,
      };
    }, sample);
    assert.equal(result.title, '中文标题');
    assert.equal(result.cell, '中文表格');
    assert.equal(result.colspan, '2');
    assert.equal(result.textAlign, 'center');
    assert.equal(result.background, '');
    assert.equal(result.active, 0);
    assert.equal(result.links, 0);
    assert.match(result.html, /本地图像/);
    assert.doesNotMatch(result.html, /example\.invalid/);
  });

  await t.test('export resolves only permitted relative images and validates the returned data', async () => {
    const result = await page.evaluate(async ({ source, data }) => {
      const calls = [];
      const html = await window.previewHarness.renderHtmlBody(source, async src => {
        calls.push(src);
        return src === 'assets/unavailable.png' ? 'https://example.invalid/unavailable.png' : data;
      });
      const template = document.createElement('template');
      template.innerHTML = html;
      return { html, calls, sources: [...template.content.querySelectorAll('img')].map(image => image.getAttribute('src')) };
    }, { source: sample + '<img src="../outside.png" alt="上级目录图像">', data: raster });
    assert.deepEqual(result.calls, ['assets/photo.png', 'assets/unavailable.png']);
    assert.deepEqual(result.sources, [raster, raster]);
    assert.match(result.html, /图片不可用/);
    assert.match(result.html, /外部图像/);
    assert.match(result.html, /上级目录图像/);
    assert.doesNotMatch(result.html, /example\.invalid|<style|class="article"/);
  });

  await t.test('sandbox, CSP, ordinary styles and sizing work in the browser', async () => {
    await page.evaluate(source => window.previewHarness.render(source), sample);
    const iframe = page.locator('.html-document-preview iframe');
    await iframe.waitFor();
    await page.frameLocator('iframe').getByText('中文标题').waitFor();
    assert.equal(await iframe.getAttribute('sandbox'), '');
    assert.equal(await iframe.getAttribute('referrerpolicy'), 'no-referrer');
    assert.match(await iframe.getAttribute('src'), /^blob:/);
    assert.equal(await iframe.getAttribute('title'), 'HTML 预览');
    const blobDocument = await page.frameLocator('iframe').locator('html').evaluate(element => element.outerHTML);
    assert.match(blobDocument, /default-src 'none'; script-src 'none'/);
    assert.match(blobDocument, /connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'/);
    assert.match(blobDocument, /base-uri 'none'; form-action 'none'/);
    assert.doesNotMatch(blobDocument, /example\.invalid/);
    const computed = await page.frameLocator('iframe').locator('h1').evaluate(element => ({ size: getComputedStyle(element).fontSize, align: getComputedStyle(element).textAlign }));
    assert.deepEqual(computed, { size: '19px', align: 'right' });
    const normal = await page.evaluate(() => ({ source: document.querySelector('.source-editor').getBoundingClientRect().height, preview: document.querySelector('.html-document-preview').getBoundingClientRect().height }));
    assert.ok(normal.source > 250 && normal.preview > 200, JSON.stringify(normal));
    await page.setViewportSize({ width: 390, height: 400 });
    const small = await page.evaluate(() => ({ source: document.querySelector('.source-editor').getBoundingClientRect().height, preview: document.querySelector('.html-document-preview').getBoundingClientRect().height }));
    assert.ok(small.source > 140 && small.preview > 80, JSON.stringify(small));
  });

  await t.test('updates reuse image results, discard stale work and revoke blob URLs', async () => {
    const initialCalls = await page.evaluate(() => [...window.previewHarness.calls]);
    assert.deepEqual(initialCalls, ['assets/photo.png', 'assets/unavailable.png']);
    const oldUrl = await page.locator('iframe').getAttribute('src');
    await page.evaluate(source => window.previewHarness.render(source.replace('中文标题', '更新标题')), sample);
    await page.frameLocator('iframe').getByText('更新标题').waitFor();
    assert.deepEqual(await page.evaluate(() => [...window.previewHarness.calls]), initialCalls);
    assert.ok(await page.evaluate(url => window.previewHarness.revoked.includes(url), oldUrl));

    await page.evaluate(() => window.previewHarness.render('<h1>较早的内容</h1><img src="assets/slow.png" alt="图像">'));
    await page.waitForFunction(() => window.previewHarness.calls.includes('assets/slow.png'));
    await page.evaluate(() => window.previewHarness.render('<h1>最新内容</h1>'));
    await page.frameLocator('iframe').getByText('最新内容').waitFor();
    await page.evaluate(() => window.previewHarness.release());
    await page.waitForTimeout(200);
    assert.equal(await page.frameLocator('iframe').locator('h1').textContent(), '最新内容');

    const beforeThemeUrl = await page.locator('iframe').getAttribute('src');
    await page.evaluate(() => { document.documentElement.lang = 'en'; document.documentElement.dataset.theme = 'dark'; });
    await page.locator('iframe[title="HTML preview"]').waitFor();
    await page.waitForFunction(url => document.querySelector('iframe')?.getAttribute('src') !== url, beforeThemeUrl);
    const background = await page.frameLocator('iframe').locator('body').evaluate(element => getComputedStyle(element).backgroundColor);
    assert.equal(background, 'rgb(32, 36, 34)');
    const lastUrl = await page.locator('iframe').getAttribute('src');
    await page.evaluate(() => window.previewHarness.unmount());
    await page.waitForFunction(url => window.previewHarness.revoked.includes(url), lastUrl);
  });

  assert.deepEqual(network, []);
  assert.deepEqual(unexpectedPaths, []);
  assert.deepEqual(errors, []);
});
