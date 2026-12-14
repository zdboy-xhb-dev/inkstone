'use strict';
// API verification: Node.js official fs/promises, node:test, assert, path and os
// docs (Node 24 series); sanitize-html options from installed package README.
// See docs/evidence/editor/native-review.md for exact references and test scope.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { FileService, MAX_BYTES } = require('../electron/files.cjs');
const { exportDocument } = require('../electron/export.cjs');

async function fixture(t) {
  const parent = path.resolve(os.tmpdir());
  const base = await fs.mkdtemp(path.join(parent, 'inkstone-native-test-'));
  const links = [];
  t.after(async () => {
    // Resolve and verify our exact newly created fixture before recursive delete.
    assert.equal(path.dirname(path.resolve(base)), parent);
    assert.ok(path.basename(base).startsWith('inkstone-native-test-'));
    for (const link of links) await fs.unlink(link).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    await fs.rm(base, { recursive: true, force: true });
  });
  const root = path.join(base, 'workspace');
  const outside = path.join(base, 'outside');
  await fs.mkdir(root);
  await fs.mkdir(outside);
  const service = new FileService();
  await service.setRoot(root);
  return { base, root, outside, service, links };
}

async function noTemporaryFiles(directory) {
  const entries = await fs.readdir(directory);
  assert.deepEqual(entries.filter((name) => name.includes('.inkstone-') || name.endsWith('.tmp')), []);
}

for (const format of [
  { name: 'UTF-8 LF', bom: '', eol: '\n' },
  { name: 'UTF-8 BOM + CRLF', bom: '\ufeff', eol: '\r\n' },
]) {
  test(`read/edit/save preserves ${format.name} bytes and Unicode`, async (t) => {
    const { root, service } = await fixture(t);
    const file = path.join(root, '编码.md');
    const original = `${format.bom}# 标题${format.eol}${format.eol}中文 😀 café${format.eol}`;
    await fs.writeFile(file, original, 'utf8');
    const document = await service.readFile(file);
    assert.equal(document.markdown, '# 标题\n\n中文 😀 café\n');
    assert.equal(document.name, '编码.md');
    assert.match(document.revision, /^[a-f0-9]{64}$/);
    const unchanged = await service.saveFile({ path: file, markdown: document.markdown, expectedRevision: document.revision });
    assert.deepEqual(await fs.readFile(file), Buffer.from(original, 'utf8'));
    const saved = await service.saveFile({ path: file, markdown: `${unchanged.markdown}新的段落\n`, expectedRevision: unchanged.revision });
    assert.deepEqual(await fs.readFile(file), Buffer.from(`${original}新的段落${format.eol}`, 'utf8'));
    assert.equal(saved.markdown, '# 标题\n\n中文 😀 café\n新的段落\n');
    assert.notEqual(saved.revision, document.revision);
    await noTemporaryFiles(root);
  });
}

test('external edit rejects stale save, preserves external bytes, and queue remains usable', async (t) => {
  const { root, service } = await fixture(t);
  const file = path.join(root, 'shared.md');
  await fs.writeFile(file, '# Original\n');
  const initial = await service.readFile(file);
  const external = Buffer.from('\ufeff# 外部编辑\r\n', 'utf8');
  await fs.writeFile(file, external);
  await assert.rejects(service.saveFile({ path: file, markdown: '# Stale draft\n', expectedRevision: initial.revision }), /外部修改/);
  assert.deepEqual(await fs.readFile(file), external);
  const refreshed = await service.readFile(file);
  const saved = await service.saveFile({ path: file, markdown: '# 合并后的文本\n', expectedRevision: refreshed.revision });
  assert.equal(saved.markdown, '# 合并后的文本\n');
  assert.deepEqual(await fs.readFile(file), Buffer.from('\ufeff# 合并后的文本\r\n'));
  await noTemporaryFiles(root);
});

test('two simultaneous saves from one revision have exactly one winner', async (t) => {
  const { root, service } = await fixture(t);
  const file = path.join(root, 'concurrent.md');
  await fs.writeFile(file, 'baseline');
  const initial = await service.readFile(file);
  const results = await Promise.allSettled([
    service.saveFile({ path: file, markdown: 'draft A', expectedRevision: initial.revision }),
    service.saveFile({ path: file, markdown: 'draft B', expectedRevision: initial.revision }),
  ]);
  const winners = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(winners.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /外部修改/);
  assert.equal(await fs.readFile(file, 'utf8'), winners[0].value.markdown);
  await noTemporaryFiles(root);
});

test('new document cannot overwrite an existing same-name document', async (t) => {
  const { root, service } = await fixture(t);
  const original = Buffer.from('# 已有文稿\n');
  const file = path.join(root, 'same.md');
  await fs.writeFile(file, original);
  await assert.rejects(service.createFile({ name: 'same.md', markdown: '# 新文稿' }), /同名|存在/);
  assert.deepEqual(await fs.readFile(file), original);
  const created = await service.createFile({ name: '独立文稿', markdown: '# 安全新建\n' });
  assert.equal(created.document.name, '独立文稿.md');
  assert.equal(await fs.readFile(created.document.path, 'utf8'), '# 安全新建\n');
});

test('workspace boundary rejects traversal, root-prefix sibling, and absolute outside paths', async (t) => {
  const { root, outside, base, service } = await fixture(t);
  const external = path.join(outside, 'private.md');
  const prefixSibling = `${root}-sibling`;
  await fs.mkdir(prefixSibling);
  await fs.writeFile(external, 'external original');
  await fs.writeFile(path.join(prefixSibling, 'private.md'), 'prefix original');
  for (const file of [external, path.join(root, '..', 'outside', 'private.md'), path.join(prefixSibling, 'private.md')]) {
    await assert.rejects(service.readFile(file));
    await assert.rejects(service.saveFile({ path: file, markdown: 'must not write' }));
  }
  for (const name of ['../escape.md', '..\\escape.md', 'CON.md', 'NUL', 'bad?.md']) {
    await assert.rejects(service.createFile({ name, markdown: 'must not create' }));
  }
  assert.equal(await fs.readFile(external, 'utf8'), 'external original');
  assert.equal(await fs.readFile(path.join(prefixSibling, 'private.md'), 'utf8'), 'prefix original');
  assert.equal((await fs.readdir(base)).includes('escape.md'), false);
});

test('explicit single-file grant permits external document without granting its siblings', async (t) => {
  const { outside, service } = await fixture(t);
  const selected = path.join(outside, 'selected.md');
  const sibling = path.join(outside, 'sibling.md');
  await fs.writeFile(selected, 'selected original');
  await fs.writeFile(sibling, 'private sibling');
  await assert.rejects(service.readFile(selected));
  const grant = await service.grantFile(selected);
  const opened = await service.readFile(grant);
  const saved = await service.saveFile({ path: grant, markdown: 'selected revised', expectedRevision: opened.revision });
  assert.equal(saved.markdown, 'selected revised');
  await assert.rejects(service.readFile(sibling));
  await assert.rejects(service.saveFile({ path: sibling, markdown: 'must not write' }));
  assert.equal(await fs.readFile(sibling, 'utf8'), 'private sibling');
});

test('native Save As selection can create an external file while leaving source intact', async (t) => {
  const { root, outside, service } = await fixture(t);
  const source = path.join(root, 'source.md');
  const selected = path.join(outside, '另存为.md');
  await fs.writeFile(source, 'source original');
  const opened = await service.readFile(source);
  const result = await service.saveFile({ path: source, markdown: 'separate draft', expectedRevision: opened.revision }, selected);
  assert.equal(result.path, selected);
  assert.equal(await fs.readFile(selected, 'utf8'), 'separate draft');
  assert.equal(await fs.readFile(source, 'utf8'), 'source original');
  await noTemporaryFiles(outside);
});

test('file symlink aliases cannot read or replace the target even inside workspace', async (t) => {
  const { root, service, links } = await fixture(t);
  const target = path.join(root, 'real.md');
  const alias = path.join(root, 'alias.md');
  await fs.writeFile(target, 'keep target');
  try { await fs.symlink(target, alias, 'file'); }
  catch (error) { if (process.platform === 'win32' && error.code === 'EPERM') { t.skip('Windows file symlink privilege unavailable; junction tests still run'); return; } throw error; }
  links.push(alias);
  const opened = await service.readFile(target);
  await assert.rejects(service.readFile(alias), undefined, 'read must reject symlink alias');
  await assert.rejects(service.saveFile({ path: alias, markdown: 'must not replace', expectedRevision: opened.revision }));
  await assert.rejects(service.saveFile({ path: null, markdown: 'must not replace' }, alias));
  assert.equal(await fs.readFile(target, 'utf8'), 'keep target');
});

for (const operation of ['read', 'save', 'save-as']) {
  test(`${operation} rejects directory junction aliases even when target remains inside workspace`, async (t) => {
    const { root, service, links } = await fixture(t);
    const realDirectory = path.join(root, 'real');
    const alias = path.join(root, 'junction');
    await fs.mkdir(realDirectory);
    const target = path.join(realDirectory, 'doc.md');
    await fs.writeFile(target, 'keep junction target');
    await fs.symlink(realDirectory, alias, process.platform === 'win32' ? 'junction' : 'dir');
    links.push(alias);
    const snapshot = await service.readFile(target);
    const aliasedFile = path.join(alias, 'doc.md');
    const workspace = await service.workspace();
    assert.equal(workspace.tree.some((node) => node.name === 'junction'), false);
    const action = operation === 'read'
      ? service.readFile(aliasedFile)
      : service.saveFile({ path: operation === 'save' ? aliasedFile : null, markdown: 'must not replace', expectedRevision: snapshot.revision }, operation === 'save-as' ? aliasedFile : null);
    const [result] = await Promise.allSettled([action]);
    assert.deepEqual({ status: result.status, disk: await fs.readFile(target, 'utf8') }, { status: 'rejected', disk: 'keep junction target' });
  });
}

test('junction to outside workspace cannot bypass file authorization', async (t) => {
  const { root, outside, service, links } = await fixture(t);
  const target = path.join(outside, 'outside.md');
  const alias = path.join(root, 'escape');
  await fs.writeFile(target, 'outside untouched');
  await fs.symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
  links.push(alias);
  await assert.rejects(service.readFile(path.join(alias, 'outside.md')));
  await assert.rejects(service.saveFile({ path: path.join(alias, 'outside.md'), markdown: 'must not write' }));
  assert.equal(await fs.readFile(target, 'utf8'), 'outside untouched');
});

test('native open-file grant rejects a junction ancestor before losing its identity', async (t) => {
  const { root, outside, service, links } = await fixture(t);
  const alias = path.join(root, 'grant-alias');
  const target = path.join(outside, 'selected.md');
  await fs.writeFile(target, 'selected target');
  await fs.symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
  links.push(alias);
  // document:open calls grantFile and then readFile with its canonical return value.
  // Refusing only readFile(originalAlias) leaves that public route untested.
  await assert.rejects(service.grantFile(path.join(alias, 'selected.md')));
  await assert.rejects(service.readFile(target), undefined, 'failed grant must not authorize canonical target');
  assert.equal(await fs.readFile(target, 'utf8'), 'selected target');
});

test('oversized files, explicitly malformed UTF-8, and binary text are rejected without modifying bytes', async (t) => {
  const { root, service } = await fixture(t);
  const huge = path.join(root, 'huge.md');
  const handle = await fs.open(huge, 'w');
  try { await handle.truncate(MAX_BYTES + 1); } finally { await handle.close(); }
  await assert.rejects(service.readFile(huge), /50 MiB/);
  for (const [name, bytes, message] of [
    ['bad-utf8.md', Buffer.from([0xc3, 0x28]), /编码/],
    ['binary.md', Buffer.from('valid text\0binary'), /二进制/],
  ]) {
    const file = path.join(root, name);
    await fs.writeFile(file, bytes);
    await assert.rejects(service.readFile(file, 'utf8'), message);
    assert.deepEqual(await fs.readFile(file), bytes);
  }
  await assert.rejects(service.createFile({ name: 'oversize-write.md', markdown: '中'.repeat(Math.ceil(MAX_BYTES / 3)) }), /50 MiB/);
  await assert.rejects(service.createFile({ name: 'binary-write.md', markdown: 'text\0binary' }), /文本/);
  assert.equal((await fs.readdir(root)).includes('oversize-write.md'), false);
  assert.equal((await fs.readdir(root)).includes('binary-write.md'), false);
});

test('failed final rename leaves original intact and removes temporary file', async (t) => {
  const { root, service } = await fixture(t);
  const file = path.join(root, 'blocked.md');
  await fs.writeFile(file, 'original before error');
  const opened = await service.readFile(file);
  t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('simulated rename denied'), { code: 'EACCES' }); });
  await assert.rejects(service.saveFile({ path: file, markdown: 'uncommitted draft', expectedRevision: opened.revision }), /simulated rename denied/);
  assert.equal(await fs.readFile(file, 'utf8'), 'original before error');
  await noTemporaryFiles(root);
});

test('external edit during temporary write is preserved and temporary file is cleaned', async (t) => {
  const { root, service } = await fixture(t);
  const file = path.join(root, 'race.md');
  await fs.writeFile(file, 'original before race');
  const opened = await service.readFile(file);
  const originalOpen = fs.open;
  let injected = false;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (String(args[0]).endsWith('.tmp')) {
      const originalSync = handle.sync.bind(handle);
      handle.sync = async () => { injected = true; await fs.writeFile(file, 'external edit during save'); return originalSync(); };
    }
    return handle;
  });
  await assert.rejects(service.saveFile({ path: file, markdown: 'uncommitted draft', expectedRevision: opened.revision }), /外部修改/);
  assert.equal(injected, true);
  assert.equal(await fs.readFile(file, 'utf8'), 'external edit during save');
  await noTemporaryFiles(root);
});

test('new Save As refuses a destination created during its temporary write', async (t) => {
  const { outside, service } = await fixture(t);
  const selected = path.join(outside, 'created-concurrently.md');
  const originalOpen = fs.open;
  let injected = false;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (String(args[0]).endsWith('.tmp')) {
      const originalSync = handle.sync.bind(handle);
      handle.sync = async () => {
        injected = true;
        await fs.writeFile(selected, 'other creator owns this file', { flag: 'wx' });
        return originalSync();
      };
    }
    return handle;
  });
  await assert.rejects(service.saveFile({ path: null, markdown: 'must not replace new external file' }, selected));
  assert.equal(injected, true);
  assert.equal(await fs.readFile(selected, 'utf8'), 'other creator owns this file');
  await noTemporaryFiles(outside);
});

test('HTML export strips active content, event attributes, dangerous URLs and remote images', () => {
  const html = exportDocument('标题 </title><script>injected()</script>', `
    <h1 onclick="evil()">保留标题</h1><script>evil()</script>
    <iframe src="https://evil.invalid"></iframe><form action="https://evil.invalid"><button>go</button></form>
    <div style="background:url(https://evil.invalid/pixel)" onmouseover="evil()">正文</div>
    <a href="javascript:evil()">危险链接</a><a href="https://example.com" title="安全链接">安全链接</a>
    <img src="https://evil.invalid/pixel.png" onerror="evil()" alt="remote">
    <img src="//evil.invalid/pixel.png"><img src="file:///C:/private.png">
    <img src="data:image/svg+xml;base64,PHN2Zz4=" alt="svg">
    <img src="data:image/png;base64,aGVsbG8=" alt="嵌入图片">
  `);
  assert.doesNotMatch(html, /<script\b|<iframe\b|<form\b|\son[a-z]+\s*=|javascript:|evil\.invalid|file:\/\//i);
  assert.doesNotMatch(html, /src="data:image\/svg/i);
  assert.match(html, /<h1>保留标题<\/h1>/);
  assert.match(html, /href="https:\/\/example\.com"/);
  assert.match(html, /src="data:image\/png;base64,aGVsbG8="/);
  assert.match(html, /<title>标题 &lt;\/title&gt;&lt;script&gt;injected\(\)&lt;\/script&gt;<\/title>/);
  assert.match(html, /http-equiv="Content-Security-Policy"/);
});

test('HTML export preserves checked and unchecked task states as disabled checkboxes', () => {
  const html = exportDocument('任务清单', `<ul data-type="taskList">
    <li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked="checked"></label><div><p>已完成</p></div></li>
    <li data-type="taskItem" data-checked="false"><label><input type="checkbox"></label><div><p>未完成</p></div></li>
  </ul>`);
  const checked = html.match(/<li[^>]*data-checked="true"[^>]*>([\s\S]*?)<\/li>/)?.[1];
  const unchecked = html.match(/<li[^>]*data-checked="false"[^>]*>([\s\S]*?)<\/li>/)?.[1];
  assert.ok(checked);
  assert.ok(unchecked);
  assert.match(checked, /<input[^>]*type="checkbox"[^>]*disabled[^>]*checked/);
  assert.match(unchecked, /<input[^>]*type="checkbox"[^>]*disabled/);
  assert.doesNotMatch(unchecked, /\schecked(?:=|\s|\/?>)/);
  assert.match(checked, /已完成/);
  assert.match(unchecked, /未完成/);
});
