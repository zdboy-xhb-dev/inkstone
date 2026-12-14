// Opt-in real native-startup QA build only. The caller selects its native mode.
// A Web fallback is a failure here. This is directed WM_CHAR / WM_UNDO coverage,
// separate from any exclusive-desktop system-key or pixel-continuity measurement.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { copyQaExecutable, openQaWindow, until } from './tauri-qa-session.mjs';

assert.equal(process.platform, 'win32');
assert.ok(process.argv[2], 'Pass the project native-startup QA executable');
const project = fileURLToPath(new URL('..', import.meta.url));
const source = await fs.realpath(process.argv[2]);
assert.ok(source.toLowerCase().startsWith(project.toLowerCase()));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-native-functional-'));
const binary = await copyQaExecutable(source, root);
const workspace = path.join(root, 'workspace');
const profile = path.join(root, 'profile');
const fixture = path.join(workspace, 'native-body.txt');
const marker = 'InkstoneTarget' + randomBytes(12).toString('hex');
const original = `${marker}\n${'独立原生夹具 𠀀 abcdefghijklmnop\n'.repeat(48_000)}OLD-END\n`;
const bytes = text => Buffer.from('\ufeff' + text.replaceAll('\n', '\r\n'));
const digest = data => createHash('sha256').update(data).digest('hex');
assert.ok(original.length > 1024 * 1024);
await fs.mkdir(workspace);
await fs.writeFile(fixture, bytes(original), { flag: 'wx' });
const startupMode = process.env.INKSTONE_STARTUP_MODE ?? 'native';
assert.ok(['native', 'text', 'layout'].includes(startupMode));
const app = await openQaWindow(binary, { root, workspace, profile, args: [fixture], startupMode });
const { page } = app;
let editor = 0;
async function directed(action, prefix = '') {
  const target = await app.verify(fixture);
  assert.equal(await page.locator('.native-source-slot').count(), 1);
  const script = path.join(project, 'src-tauri/tests/startup-functional-native.ps1');
  const { stdout } = await promisify(execFile)('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', script, '-Action', action, '-Prefix', prefix + marker,
  ], { windowsHide: true, timeout: 15000, env: { ...process.env,
    INKSTONE_QA_APP_PID: String(target.pid), INKSTONE_QA_APP_EXE: binary,
    INKSTONE_QA_MAIN_HWND: String(target.mainHwnd), INKSTONE_QA_EDITOR_HWND: String(editor),
  } });
  const handle = Number(stdout.trim());
  assert.ok(Number.isSafeInteger(handle) && handle > 0);
  if (editor) assert.equal(handle, editor);
  editor = handle;
}

// Tauri's event dispatcher looks up listeners in this map. Preserve IPC replies
// and unrelated events. Count the exact delta actually withheld from the app.
async function interceptEvents() {
  await page.evaluate(() => {
    const callbacks = window.__TAURI_INTERNALS__.callbacks;
    if (!(callbacks instanceof Map) || !callbacks.size) throw new Error('Missing Tauri callback table');
    const saved = [];
    const events = window.testNativeEvents = { changes: [], held: [], block: false };
    for (const [id, fn] of callbacks) {
      const intercept = data => {
        if (data?.event === 'native:change') {
          (events.block ? events.held : events.changes).push(data.payload);
          if (events.block) return;
        }
        // A view carrying a newer sequence would itself trigger a resync.
        if (events.block && data?.event === 'native:view') return;
        return fn(data);
      };
      saved.push([id, fn, intercept]);
      callbacks.set(id, intercept);
    }
    events.restore = () => {
      for (const [id, fn, wrapped] of saved) if (callbacks.get(id) === wrapped) callbacks.set(id, fn);
    };
  });
}

try {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('.native-source-slot').waitFor({ timeout: 45000 });
  await page.locator('.current-file-name', { hasText: path.basename(fixture) }).waitFor();
  await page.locator('.document-scroll-rail').waitFor();
  // Layout exists before the document and painted toolbar have been verified.
  // Check actual HWND focus, selection and writability in directed('first').
  await page.waitForFunction(() => document.documentElement.dataset.inkstonePresented === 'true');
  assert.equal(await page.locator('textarea.source-editor, .document-preview-text').count(), 0);
  await app.verify(fixture);
  await interceptEvents();
  await directed('first');
  await page.waitForFunction(() => window.testNativeEvents.changes.length);
  const first = await page.evaluate(() => window.testNativeEvents.changes[0]);
  assert.deepEqual([first.from, first.to, first.text, first.pageStart], [0, 0, 'x', 0]);
  assert.equal(first.revision, digest(bytes(original)));
  const { generation } = first;
  let sequence = first.sequence;
  const command = async (action, fields = {}) => {
    const result = await page.evaluate(input => window.inkstone.nativeCommand(input), { action, generation, sequence, ...fields });
    assert.equal(result.generation, generation);
    assert.ok(result.sequence >= sequence);
    assert.equal(result.composing, false);
    sequence = result.sequence;
    return result;
  };
  async function snapshot(expected, dirty) {
    const state = await command('snapshot');
    assert.equal(path.resolve(state.document.path).toLowerCase(), fixture.toLowerCase());
    assert.equal(digest(state.document.markdown), digest(expected));
    assert.equal(state.dirty, dirty);
    return state;
  }
  await snapshot('x' + original, true);
  await directed('undo', 'x');
  await page.waitForFunction(() => window.testNativeEvents.changes.length >= 2);
  await snapshot(original, false);
  await directed('focus');
  await page.locator('.app.focus-mode').waitFor();
  await directed('focus');
  await page.locator('.app:not(.focus-mode) .document-scroll-rail').waitFor();
  await directed('edit');
  await page.waitForFunction(() => window.testNativeEvents.changes.length >= 3);
  await snapshot('y' + original, true);
  await page.evaluate(() => { window.testNativeEvents.block = true; });
  await directed('last', 'y');
  // No snapshot or view replay before save. The displayed mirror can still
  // contain only y. Persisting it would lose z despite passing dirty checks.
  await app.menu('save');
  const saved = 'yz' + original;
  const expected = bytes(saved);
  await until(async () => (await fs.readFile(fixture)).equals(expected), 'Dropped final delta lost, duplicated, or damaged on disk');
  const held = await page.evaluate(() => { window.testNativeEvents.restore(); return window.testNativeEvents.held; });
  assert.deepEqual(held.map(({ from, to, text }) => [from, to, text]), [[1, 1, 'z']]);
  const clean = await snapshot(saved, false);
  assert.equal(clean.document.revision, digest(expected));
  await directed('check', 'yz');

  // Independent edits on distant pages must traverse one undo history.
  const revision = clean.document.revision;
  const near = await command('replace', { revision, from: 0, to: 0, text: 'A' });
  assert.ok(near.sequence > clean.sequence);
  const far = saved.indexOf('OLD-END') + 1;
  const reversed = { anchor: far + 7, head: far };
  await command('navigate', { view: { ...near.view, anchor: far, pageInset: 0 }, selection: reversed, enabled: true });
  assert.deepEqual((await snapshot('A' + saved, true)).selection, reversed);
  await command('replace', { revision, from: far, to: far + 7, text: 'B𠀀' });
  await snapshot('A' + saved.replace('OLD-END', 'B𠀀'), true);
  await command('undo');
  await snapshot('A' + saved, true);
  await command('undo');
  await snapshot(saved, false);
  await directed('check', 'yz');
  const beforeTheme = await snapshot(saved, false);
  for (const [setting, theme] of [['night', 'dark'], ['paper', 'light']]) {
    // Separate loss of the test desktop before a theme change from loss
    // during the operation. Neither permits driving or refocusing the editor.
    await directed('check', 'yz');
    await app.menu(`theme:${setting}`);
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
    await directed(theme, 'yz');
    const current = await snapshot(saved, false);
    assert.deepEqual(current.selection, beforeTheme.selection);
    assert.equal(current.sequence, beforeTheme.sequence);
  }

  // A nonempty target used to leave its loading badge over the staged Web
  // surface until after the very composition check that rejects that badge.
  const next = path.join(workspace, 'native-switch.txt');
  const nextText = `Nonempty target ${marker}\n第二份文稿\n`;
  await fs.writeFile(next, bytes(nextText), { flag: 'wx' });
  await app.answer({ kind: 'open', path: next });
  await app.menu('open');
  await page.waitForFunction(({ name, text }) => {
    const area = document.querySelector('textarea.source-editor:not([readonly])');
    return area?.value === text && document.querySelector('.current-file-name')?.textContent === name &&
      !document.querySelector('.native-source-slot,.document-transition__badge,.startup-recovery');
  }, { name: path.basename(next), text: nextText });
  await app.verify(next);
  assert.deepEqual(errors, []);
  await app.close();
  assert.ok((await fs.readFile(next)).equals(bytes(nextText)));
  assert.ok((await fs.readFile(fixture)).equals(expected));
  console.log(JSON.stringify({ fixture, editor, generation, sequence, input: 'targeted WM_CHAR/WM_UNDO', dropped: held.length, sha256: digest(expected) }));
} finally { await app.stop(); }
