import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeDocument } from '../src/tauri-document-bytes.ts';

function compact(header, text) {
  const metadata = Buffer.from(JSON.stringify(header));
  const bytes = new Uint8Array(4 + metadata.length + text.length);
  new DataView(bytes.buffer).setUint32(0, metadata.length, true);
  bytes.set(metadata, 4);
  bytes.set(text, 4 + metadata.length);
  return bytes;
}

const document = { path: 'C:/稿件/墨页.txt', name: '墨页.txt', markdown: '', revision: 'abc', encoding: 'utf8', bom: true };
const native = { generation: 12, sequence: 34, dirty: true, composing: false, document,
  selection: { anchor: 507, head: 47 }, view: { anchor: 234, pageOffset: 123, pageInset: -3.5 } };

test('raw startup and native snapshots retain exact body, authority, reverse selection and scroll', () => {
  const markdown = '\ufeff' + '中𠀀 \t\n"\\'.repeat(150_000);
  for (const snapshot of [true, false]) {
    const header = snapshot ? native : document;
    const expected = snapshot ? { ...native, document: { ...document, markdown } } : { ...document, markdown };
    const bytes = compact(header, Buffer.from(markdown));
    for (const transfer of [bytes.buffer, [...bytes]]) {
      assert.deepEqual(decodeDocument(transfer, snapshot), expected);
    }
    assert.equal(decodeDocument(expected, snapshot), expected);
  }
  assert.equal(decodeDocument(null), null);
});

test('compact snapshots reject mixed headers, incomplete lengths and broken UTF-8', () => {
  for (const bytes of [[], [0, 0, 0, 0], [0, 1, 0, 0],
    compact(document, [65]).buffer, compact(native, [0xf0, 0x90]).buffer,
    compact({ ...native, document: { ...document, markdown: 'unexpected' } }, [65]).buffer]) {
    assert.throws(() => decodeDocument(bytes, true));
  }
  assert.throws(() => decodeDocument(compact(native, [65]).buffer));
});
