'use strict';
// Independent acceptance: literal fixture text / byte oracles, not codec internals.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const iconv = require('iconv-lite');
const { FileService, MAX_BYTES } = require('../electron/files.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-size-text-service-'));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('inkstone-size-text-service-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  const service = new FileService(); await service.setRoot(root);
  return { root, service };
}
const cases = [
  ['utf8', '中文 😀 café literal **not bold**', false, 'utf-8'],
  ['utf8', '中文 😀 café literal **not bold**', true, 'utf-8'],
  ['utf16le', '中文 😀 café literal **not bold**', true, 'utf-16le'],
  ['utf16be', '中文 😀 café literal **not bold**', true, 'utf-16be'],
  ['utf16le', 'ASCII Chinese 中文 literal', false, 'utf-16le'],
  ['utf16be', 'ASCII Chinese 中文 literal', false, 'utf-16be'],
  ['gb18030', '简体中文编码测试，山川与河流。𠀀', false, 'gb18030'],
  ['gbk', '简体中文编码测试，山川与河流。', false, 'gbk'],
  ['big5', '繁體中文編碼測試，山川與河流。', false, 'big5'],
  ['shift_jis', '日本語の文字コードを保存します。', false, 'shift_jis'],
  ['euc-kr', '한국어 문자 인코딩 저장 확인입니다.', false, 'euc-kr'],
  ['windows1252', 'Café déjà vu — naïve résumé €', false, 'windows-1252'],
];
const marks = { utf8: Buffer.from('efbbbf', 'hex'), utf16le: Buffer.from('fffe', 'hex'), utf16be: Buffer.from('feff', 'hex') };
for (const [encoding, literal, bom, label] of cases) {
  test(`${encoding} BOM=${bom}: open literal, edit, retain encoding/BOM/CRLF and reopen`, async t => {
    const { root, service } = await fixture(t), file = path.join(root, 'literal.txt');
    const original = Buffer.concat([bom ? marks[encoding] : Buffer.alloc(0), iconv.encode(literal + '\r\n', encoding)]);
    await fs.writeFile(file, original);
    const opened = await service.readFile(file, encoding);
    assert.equal(opened.markdown, literal + '\n'); assert.equal(opened.encoding, encoding); assert.equal(opened.bom, bom);
    await service.saveFile({ path: file, markdown: opened.markdown, expectedRevision: opened.revision });
    assert.deepEqual(await fs.readFile(file), original, 'unchanged save byte identity');
    const current = await service.readFile(file, encoding), edited = current.markdown + 'ASCII appended\n';
    await service.saveFile({ path: file, markdown: edited, expectedRevision: current.revision });
    const bytes = await fs.readFile(file), payload = bom ? bytes.subarray(marks[encoding].length) : bytes;
    if (bom) assert.deepEqual(bytes.subarray(0, marks[encoding].length), marks[encoding]);
    assert.equal(new TextDecoder(label, { fatal: true }).decode(payload), literal + '\r\nASCII appended\r\n', 'independent WHATWG decoder verifies saved payload');
    assert.equal((await service.readFile(file, encoding)).markdown, edited);
  });
}
test('automatic Unicode BOM detection and representative GB18030 detection disclose legacy guess', async t => {
  const { root, service } = await fixture(t);
  for (const [encoding, text, bom] of cases.filter(([id,,bom]) => bom)) {
    const file = path.join(root, encoding + '.txt');
    await fs.writeFile(file, Buffer.concat([marks[encoding], iconv.encode(text, encoding)]));
    const opened = await service.readFile(file); assert.equal(opened.encoding, encoding); assert.equal(opened.markdown, text);
  }
  const chinese = '这是一本简体中文小说，讲述山川与河流之间的故事。作者记录了日常生活和人物的变化。\r\n'.repeat(50);
  const file = path.join(root, 'chinese.txt'); await fs.writeFile(file, iconv.encode(chinese, 'gb18030'));
  const opened = await service.readFile(file); assert.equal(opened.markdown, chinese.replaceAll('\r\n', '\n')); assert.equal(opened.encodingGuessed, true);
});
test('default undefined/null bridge encoding reads automatically without rejecting valid text', async t => {
  const { root, service } = await fixture(t), file = path.join(root, 'bridge-default.txt');
  const literal = '默认参数中文内容\n';
  await fs.writeFile(file, literal);
  assert.equal((await service.readFile(file)).markdown, literal);
  assert.equal((await service.readFile(file, undefined)).markdown, literal);
  assert.equal((await service.readFile(file, null)).markdown, literal);
  await fs.writeFile(file, Buffer.concat([marks.utf16le, iconv.encode(literal, 'utf16le')]));
  const unicode = await service.readFile(file, null);
  assert.equal(unicode.markdown, literal); assert.equal(unicode.encoding, 'utf16le');
});
test('unrepresentable edit refuses overwrite, then explicit UTF-8 save-as recovers whole buffer', async t => {
  const { root, service } = await fixture(t), source = path.join(root, 'ansi.txt'), target = path.join(root, 'utf8.txt');
  const original = Buffer.from('436166e920726573756de90d0a', 'hex'); await fs.writeFile(source, original);
  const opened = await service.readFile(source, 'windows1252');
  const edited = opened.markdown + '新增中文 😀\n';
  await assert.rejects(service.saveFile({ path: source, markdown: edited, expectedRevision: opened.revision }), /无法完整表示/);
  assert.deepEqual(await fs.readFile(source), original);
  await service.saveFile({ path: source, markdown: edited, expectedRevision: opened.revision, encoding: 'utf8' }, target);
  assert.equal(await fs.readFile(target, 'utf8'), edited.replaceAll('\n', '\r\n'));
  assert.deepEqual(await fs.readFile(source), original);
  assert.deepEqual((await fs.readdir(root)).filter(name => name.includes('.inkstone-')), []);
});
test('save-as uses source encoding/BOM/EOL even over an existing different-encoding target', async t => {
  const { root, service } = await fixture(t), source = path.join(root, 'source.txt'), target = path.join(root, 'target.md');
  const original = Buffer.concat([marks.utf16be, iconv.encode('中文 **literal**\r\n', 'utf16be')]);
  await fs.writeFile(source, original); await fs.writeFile(target, 'UTF8 old target\n');
  const opened = await service.readFile(source); await service.readFile(target);
  await service.saveFile({ path: source, markdown: opened.markdown, expectedRevision: opened.revision }, target);
  assert.deepEqual(await fs.readFile(target), original); assert.deepEqual(await fs.readFile(source), original);
});
test('invalid explicit decoder, binary, oversize and stale revisions leave source bytes intact', async t => {
  const { root, service } = await fixture(t), file = path.join(root, 'bad.txt');
  const invalid = Buffer.from('c328', 'hex'); await fs.writeFile(file, invalid);
  await assert.rejects(service.readFile(file, 'utf8'), /不符合/); assert.deepEqual(await fs.readFile(file), invalid);
  await fs.writeFile(file, Buffer.from('text\0binary')); await assert.rejects(service.readFile(file), /二进制/);
  const big = path.join(root, 'oversize.txt'), handle = await fs.open(big, 'w'); await handle.truncate(MAX_BYTES + 1); await handle.close();
  await assert.rejects(service.readFile(big), /50 MiB/); assert.equal((await fs.stat(big)).size, MAX_BYTES + 1);
  await fs.writeFile(file, 'initial'); const opened = await service.readFile(file); await fs.writeFile(file, 'external');
  await assert.rejects(service.saveFile({ path: file, markdown: 'my edit', expectedRevision: opened.revision }), /外部修改/); assert.equal(await fs.readFile(file, 'utf8'), 'external');
});
test('near-50 MiB TXT service open edit save reopen keeps entire beginning and tail', async t => {
  const { root, service } = await fixture(t), file = path.join(root, 'long.txt');
  const literal = '# literal plain heading\n' + '0123456789 abcdefghijklmnopqrstuvwxyz\n'.repeat(Math.floor((MAX_BYTES - 2048) / 38)) + '\nTAIL-ORIGINAL\n';
  assert.ok(Buffer.byteLength(literal) > 49 * 1024 * 1024); assert.ok(Buffer.byteLength(literal) < MAX_BYTES);
  await fs.writeFile(file, literal); const opened = await service.readFile(file);
  assert.equal(opened.markdown, literal);
  const edited = opened.markdown + 'TAIL-EDIT\n'; await service.saveFile({ path: file, markdown: edited, expectedRevision: opened.revision });
  assert.equal((await service.readFile(file)).markdown, edited); assert.equal(await fs.readFile(file, 'utf8'), edited);
});
