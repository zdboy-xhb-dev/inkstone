import assert from 'node:assert/strict';
import test from 'node:test';
import { DraftSlot, draftKey } from '../src/drafts.ts';

// Exercise the actual browser storage path in its own Node test process.
// The native IPC and filesystem cases have separate QA and Rust coverage.
function temporaryStore(t) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const records = new Map();
  const storage = {
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, String(value)),
    removeItem: key => records.delete(key),
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete globalThis.localStorage;
  });
  return storage;
}

test('an edit queued before the recovery callback keeps both drafts and retires only its own', async t => {
  const storage = temporaryStore(t);
  const path = 'synthetic/late.md';
  const old = { markdown: 'previous draft', baseRevision: 'a'.repeat(64), baseMarkdown: 'disk' };
  const next = { ...old, markdown: 'disk Q' };
  storage.setItem(draftKey(path), JSON.stringify(old));
  const slot = new DraftSlot(path);
  const pending = slot.load();
  const edited = slot.save(next);
  assert.deepEqual(await pending, old);
  await Promise.all([edited, slot.preserve()]);
  assert.deepEqual(await new DraftSlot(path).load(), next);
  await slot.remove();
  const reopened = new DraftSlot(path);
  assert.deepEqual(await reopened.load(), old);
  await reopened.remove(); // Observation alone does not authorize deletion.
  assert.deepEqual(await new DraftSlot(path).load(), old);
  reopened.claim();
  await reopened.save({ ...old, markdown: 'recovered previous draft' });
  assert.equal((await new DraftSlot(path).load()).markdown, 'recovered previous draft');
  await reopened.remove();
  assert.equal(await new DraftSlot(path).load(), null);
});

test('stale ownership cannot remove or overwrite the next generation, including untitled documents', async t => {
  const storage = temporaryStore(t);
  for (const path of ['synthetic/other.txt', null]) {
    const stale = new DraftSlot(path);
    await stale.save({ markdown: 'old' });
    storage.setItem(draftKey(path), JSON.stringify({ markdown: 'recent' }));
    await assert.rejects(stale.save({ markdown: 'stale edit' }), /Recovery draft changed/);
    await assert.rejects(stale.remove(), /Recovery draft changed/);
    assert.equal((await new DraftSlot(path).load()).markdown, 'recent');
  }
});
