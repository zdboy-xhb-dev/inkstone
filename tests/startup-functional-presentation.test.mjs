import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Only adapt the bundler's TS extension resolution and import.meta.env. Run
// the actual presentation logic with a deterministic paint queue and host.
const root = new URL('../src/', import.meta.url).href;
const hooks = registerHooks({
  resolve(name, context, next) {
    return next(context.parentURL?.startsWith(root) && /^\.\/[\w-]+$/.test(name) ? `${name}.ts` : name, context);
  },
  load(url, context, next) {
    if (!url.startsWith(root) || !url.endsWith('.ts')) return next(url, context);
    return { shortCircuit: true, format: 'module-typescript', source: `import.meta.env = {};\n${readFileSync(new URL(url), 'utf8')}` };
  },
});
const { startupSurface } = await import('../src/startup-surface.ts').finally(() => hooks.deregister());

function fixture(t) {
  const frames = new Map();
  let serial = 0;
  const calls = [], failures = [];
  const html = { dataset: {}, hasAttribute: () => false };
  const overlay = { visible: true, remove() { this.visible = false; } };
  const globals = {
    document: { documentElement: html, querySelector: selector => selector === '[data-startup-timeout]' && overlay.visible ? overlay : null },
    window: Object.assign(new EventTarget(), { devicePixelRatio: 1.5 }), devicePixelRatio: 1.5,
    HTMLTextAreaElement: class extends EventTarget {}, getComputedStyle: () => ({}),
    ResizeObserver: class { observe() {} disconnect() {} }, MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: cb => { frames.set(++serial, cb); return serial; }, cancelAnimationFrame: id => frames.delete(id),
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
  }
  const target = () => Object.assign(new EventTarget(), {
    dataset: {}, isConnected: true, closest: () => null, scrollTop: 0, scrollLeft: 0,
    getBoundingClientRect: () => ({ left: 2, top: 4, right: 102, bottom: 24 }),
  });
  const send = (kind, candidate) => new Promise(resolve => {
    calls.push({ kind, candidate, reply(status, key = candidate.key) { resolve({ key, stage: candidate.stage, status }); } });
  });
  const surface = startupSurface({
    windowReady: (_name, _painted, _loading, candidate) => send('ready', candidate),
    startupCandidate: candidate => send('candidate', candidate),
  }, { generation: 5, requestId: 'synthetic', surface: 'web', layout: 2 }, e => failures.push(e.message));
  const paint = () => { for (const [id, cb] of frames) { frames.delete(id); cb(); } };
  return { calls, failures, html, overlay, paint, surface, target };
}

test('an actionable recovery receipt cannot release the pending document or reuse its failed key', async t => {
  const { calls, failures, html, overlay, paint, surface, target } = fixture(t);
  const body = target(), toast = target();
  let resolved = false;
  const ready = surface.present({ stage: 'body', target: body }).then(ok => { resolved = true; return ok; });
  assert.equal(overlay.visible, false);
  assert.deepEqual(calls[0].candidate.rect, { x: 3, y: 6, width: 150, height: 30 });
  calls[0].reply('timeout');
  await Promise.resolve();
  calls[1].reply('failed');
  await Promise.resolve();
  assert.deepEqual(failures, ['startup_candidate (failed)']);
  assert.equal(html.dataset.inkstoneReady, 'true');
  surface.recover(toast);
  assert.equal(calls[2].candidate.stage, 'recovery');
  calls[2].reply('presented');
  await Promise.resolve();
  assert.equal(resolved, false);
  assert.equal(html.dataset.inkstonePresented, undefined);
  overlay.visible = true;
  surface.retry();
  assert.equal(overlay.visible, false);
  assert.equal(toast.dataset.inkstoneFrame, undefined);
  paint();
  assert.deepEqual(calls.map(item => item.kind), ['ready', 'candidate', 'candidate', 'candidate']);
  assert.deepEqual(calls.map(item => item.candidate.key.paint), [1, 2, 3, 4]);
  calls[3].reply('presented', calls[1].candidate.key);
  await Promise.resolve();
  assert.equal(resolved, false);
  assert.equal(failures.length, 2);
  surface.retry();
  paint();
  calls[4].reply('presented');
  assert.equal(await ready, true);
  assert.equal(html.dataset.inkstonePresented, 'true');
  assert.equal(surface.isCurrent(), true);
});

for (const status of ['presented', 'failed', 'timeout']) {
  test(`scroll returning to the old geometry after ${status} needs a fresh receipt`, async t => {
    const { calls, failures, html, paint, surface, target } = fixture(t);
    const body = target();
    let settled = false;
    const ready = surface.present({ stage: 'body', target: body }).then(ok => { settled = true; return ok; });
    body.scrollTop = 10;
    body.dispatchEvent(new Event('scroll'));
    calls[0].reply(status);
    await Promise.resolve();
    body.scrollTop = 0;
    body.dispatchEvent(new Event('scroll'));
    paint();
    assert.equal(calls.length, 2);
    assert.ok(calls[1].candidate.key.paint > calls[0].candidate.key.paint);
    assert.equal(html.dataset.inkstonePresented, undefined);
    assert.equal(settled, false);
    calls[1].reply('presented');
    assert.equal(await ready, true);
    assert.equal(surface.isCurrent(), true);
    assert.deepEqual(failures, []);
  });
}

test('late loading receipt cannot remove the newer target marker or reveal a cancelled body', async t => {
  const { calls, failures, html, surface, target } = fixture(t);
  const editor = target();
  const loading = surface.present({ stage: 'loading', target: editor });
  const body = surface.present({ stage: 'body', target: editor });
  const marker = editor.dataset.inkstoneFrame;
  calls[0].reply('presented');
  assert.equal(await loading, false);
  assert.equal(editor.dataset.inkstoneFrame, marker);
  assert.equal(html.dataset.inkstonePresented, undefined);
  surface.cancel();
  calls[1].reply('presented');
  assert.equal(await body, false);
  assert.equal(html.dataset.inkstonePresented, undefined);
  assert.equal(editor.dataset.inkstoneFrame, undefined);
  assert.deepEqual(failures, []);
});
