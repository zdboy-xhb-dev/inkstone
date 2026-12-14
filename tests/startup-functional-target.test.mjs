import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { copyQaExecutable, qaEnvironment, verifyQaTarget } from './tauri-qa-session.mjs';

test('QA drops inherited diagnostic paths, profiles and startup modes even with mixed case', () => {
  const inherited = { Path: 'runtime', InKStoNe_Startup_Mode: 'layout', INKSTONE_STARTUP_TRACE: 'trace',
    INKSTONE_USER_DATA: 'unrelated', WebView2_User_Data_Folder: 'unrelated', INKSTONE_LEGACY_SNAPSHOT: 'unrelated' };
  assert.deepEqual(qaEnvironment(inherited), { Path: 'runtime' });
  assert.equal(inherited.INKSTONE_STARTUP_TRACE, 'trace');
});

test('QA copies stay under one temporary root across restarts and reject tampering', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-copy-test-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const source = path.join(temp, 'fixture.exe');
  await fs.writeFile(source, 'inert test data');
  const first = await fs.mkdtemp(path.join(temp, 'qa-'));
  const second = await fs.mkdtemp(path.join(temp, 'qa-'));
  const copy = await copyQaExecutable(source, first);
  assert.equal(path.dirname(path.dirname(copy)), await fs.realpath(first));
  assert.equal(await copyQaExecutable(source, first), copy);
  assert.equal(await copyQaExecutable(copy, first), copy);
  assert.notEqual(await copyQaExecutable(source, second), copy);
  await assert.rejects(copyQaExecutable(source, os.tmpdir()), assert.AssertionError);
  await fs.writeFile(copy, 'changed');
  await assert.rejects(copyQaExecutable(copy, first), /changed between launches/);
  assert.equal(await fs.readFile(source, 'utf8'), 'inert test data');
});

// Only exercise the ownership guard. No executable, CDP endpoint, or input is
// involved. An unrelated page must fail before its renderer can receive input.
function fixture() {
  const profile = path.resolve('test-profile');
  const workspace = path.resolve('test-workspace');
  const executable = path.resolve('test-bin', 'Inkstone.exe');
  const file = path.join(workspace, 'marker.txt');
  const child = { pid: 7, exitCode: null, signalCode: null };
  const host = { pid: 7, mainHwnd: 51, windows: ['main'], executable, workspace,
    browser: { pid: 9, dataDirectory: path.join(profile, 'webview2') } };
  const current = structuredClone(host);
  const title = { getAttribute: async key => key === 'title' ? file : null, textContent: async () => path.basename(file) };
  const page = { url: () => 'https://tauri.localhost/', evaluate: async () => current,
    locator: selector => { assert.equal(selector, '.current-file-name'); return title; } };
  return { profile, workspace, executable, fixture: file, child, host, current, page, title };
}

test('QA target guard accepts only the expected live process, main window, profile and exact fixture', async () => {
  const match = fixture();
  assert.equal(await verifyQaTarget(match), match.current);
  for (const invalidate of [
    f => { f.child.exitCode = 0; }, f => { f.child.signalCode = 'SIGTERM'; },
    f => { f.current.pid++; }, f => { f.current.executable = path.resolve('other.exe'); },
    f => { f.current.mainHwnd++; }, f => { f.current.windows = ['export']; },
    f => { f.current.browser.pid++; }, f => { f.current.browser.dataDirectory = path.resolve('other', 'webview2'); },
    f => { f.current.workspace = path.resolve('other'); },
    f => { f.page.url = () => 'https://tauri.localhost.example.invalid/'; },
    f => { f.title.getAttribute = async () => path.resolve('other', 'marker.txt'); },
    f => { f.title.textContent = async () => 'another.txt'; },
    f => { f.title.textContent = async () => { f.child.exitCode = 0; return 'marker.txt'; }; },
  ]) {
    const invalid = fixture();
    invalidate(invalid);
    await assert.rejects(verifyQaTarget(invalid), assert.AssertionError, String(invalidate));
  }
});
