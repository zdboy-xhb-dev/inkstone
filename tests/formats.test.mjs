import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js/lib/zip-native.js';
import { mathAt, scanMarkdownFormats } from '../src/formats/markdown.ts';
import { collectEquationTags, prepareEquation } from '../src/formats/equations.ts';
import { formatForPath } from '../src/formats/types.ts';
import { parseXMind, parseXMindContent, renderXMindPreview, xmindToMarkdown } from '../src/formats/xmind.ts';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function zip(entries, level = 6) {
  const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false, level });
  for (const [name, text] of Object.entries(entries)) await writer.add(name, new TextReader(text));
  return new Uint8Array(await (await writer.close()).arrayBuffer());
}

test('Markdown math and diagram ranges retain delimiters, CRLF and exact UTF-16 offsets', () => {
  const source = [
    '\uFEFF---', 'literal: "$hidden$"', '---',
    '🙂中文$x_1$，单价 $100，另有 $200 元，转义 \\$5 和代码 `` `$literal$` ``。',
    '链接 [价格](https://example.invalid/$literal$)，<code>$html$</code>。',
    '<!-- $comment$ -->', '    $indented$', '',
    'See \\eqref{mat} and \\(x+1\\).',
    '$$', '\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}\\label{mat}', '$$',
    '````md', '```', '$code$', '```mermaid', '````',
    '> ```plain', '> $quoted$', '> ```', '~~~mermaid', 'flowchart LR', '  a[甲] --> b[乙]', '~~~~',
    '```flow', 'a=>start: 甲', '```',
    '```sequence', '甲->乙: 你好', '```',
  ].join('\r\n');
  const formats = scanMarkdownFormats(source);
  assert.deepEqual(formats.map(value => value.kind === 'diagram' ? value.language : value.source.trim()), [
    'x_1', '\\eqref{mat}', 'x+1', '\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}\\label{mat}', 'mermaid', 'flow', 'sequence',
  ]);
  for (const value of formats) {
    assert.equal(source.slice(value.from, value.to), value.raw);
    assert.equal(source.slice(value.sourceFrom, value.sourceTo), value.source);
  }
  assert.equal(mathAt('$100$')?.source, '100');
  assert.equal(mathAt(String.raw`$\$200$`)?.source, '\\$200');
  assert.equal(mathAt('$$ 未闭合'), null);
  assert.equal(mathAt(String.raw`\[x^2\]`)?.displayMode, true);
  assert.equal(formatForPath('路径\\图表.MMD'), 'mermaid');
  assert.equal(formatForPath('图表.mermaid'), 'mermaid');
  assert.equal(formatForPath('导图.XMIND'), 'xmind');
  assert.equal(formatForPath('导图.merxmind'), null);
  assert.equal(formatForPath('首页.HTML'), 'html');
  assert.equal(formatForPath('归档.HtM'), 'html');
  assert.equal(formatForPath('网页.html.md'), null);
});

test('Equation tags and forward references preserve original commands', () => {
  const source = String.raw`参见 \eqref{auto} 和 $\ref{manual}$。

$$x^2 \label{auto}$$

$$y^2 \tag*{A} \label{manual}$$`;
  const formats = scanMarkdownFormats(source);
  const tags = collectEquationTags(formats);
  assert.deepEqual([...tags], [['auto', { text: '1' }], ['manual', { text: 'A', starred: true }]]);
  assert.equal(prepareEquation(formats[0], tags), '{(1)}');
  assert.equal(prepareEquation(formats[1], tags), '{A}');
  assert.match(prepareEquation(formats[2], tags), /x\^2\s*\\tag\{1\}/);
  assert.equal(formats[2].source, 'x^2 \\label{auto}');
  assert.throws(() => prepareEquation({kind: 'math', displayMode: false, source: '\\ref{unknown}'}, tags), /unknown/);
});

test('XMind reads all canvases, topics and notes without modifying the input file', async t => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'inkstone-xmind-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const source = path.join(temporary, '中文 多画布.xmind');
  const markdown = path.join(temporary, '导入.md');
  const content = [
    { class: 'sheet', title: '画布一', rootTopic: {
      title: '中心主题', image: { src: 'xap:resources/a.png' },
      children: {
        attached: [{ title: '子主题 <说明>', labels: ['标签'], notes: { plain: { content: '第一行\n第二行' } },
          children: { attached: [{ title: '孙主题' }] } }],
        detached: [{ title: '独立主题', href: 'https://example.invalid' }],
      },
    }, relationships: [{ end1Id: '甲', end2Id: '乙' }] },
    { class: 'sheet', title: '画布二', rootTopic: { title: '第二根' } },
    { class: 'sheet', title: '空白画布' },
  ];
  await writeFile(source, await zip({ 'content.json': JSON.stringify(content), 'resources/a.png': '资源样本' }));
  const bytes = await readFile(source);
  const before = sha(bytes);
  const parsed = await parseXMind(bytes);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  const { document } = parsed;
  assert.deepEqual(document.sheets.map(sheet => sheet.title), ['画布一', '画布二', '空白画布']);
  assert.equal(document.sheets[0].root.attached[0].attached[0].title, '孙主题');
  assert.deepEqual(document.omitted, { resources: 1, images: 1, relationships: 1, links: 1, richNotes: 0, summaries: 0 });
  const preview = renderXMindPreview(document, 0);
  assert.match(preview, /子主题 &lt;说明&gt;.*标签/);
  assert.match(preview, /浮动主题 · <\/span>独立主题/);
  assert.match(preview, /1 条关系线/);
  assert.doesNotMatch(preview, /第二根|example\.invalid/);
  assert.match(renderXMindPreview(document), /画布二.*第二根/);
  const output = xmindToMarkdown(document);
  await writeFile(markdown, output, { flag: 'wx' });
  assert.match(await readFile(markdown, 'utf8'), /^# 画布一\n\n## 中心主题\n- 子主题 \\<说明\\>（标签）[\s\S]*  > 第一行\n  > 第二行\n\n  - 孙主题\n- \*\*浮动主题\*\* 独立主题[\s\S]*# 画布二\n\n## 第二根\n\n# 空白画布\n$/);
  assert.equal(sha(bytes), before);
  assert.equal(sha(await readFile(source)), before);
});

test('XMind distinguishes legacy XML, missing and corrupt containers, and invalid JSON', async () => {
  const legacy = await parseXMind(await zip({ 'content.xml': '<xmap-content/>' }));
  assert.equal(legacy.code, 'legacy-xml');
  assert.equal((await parseXMind(await zip({ 'manifest.json': '{}' }))).code, 'invalid-archive');
  assert.equal((await parseXMind(await zip({ 'content.json': '{' }))).code, 'invalid-content');
  assert.equal((await parseXMind(Uint8Array.of(0x50, 0x4b))).code, 'invalid-archive');
  assert.equal(parseXMindContent('[{}]').code, 'invalid-content');
  const archive = await zip({ 'content.json': '[{"title":"Sheet","rootTopic":{"title":"Alpha"}}]' }, 0);
  const bytes = Buffer.from(archive);
  const dataOffset = bytes.indexOf('Alpha');
  assert.ok(dataOffset > 0);
  bytes[dataOffset] = 'O'.charCodeAt(0);
  assert.equal((await parseXMind(bytes)).code, 'invalid-archive');
});
