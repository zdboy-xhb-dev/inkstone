import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { copyQaExecutable, qaEnvironment, verifyQaTarget } from './tauri-qa-session.mjs';

assert.ok(process.argv[2], '请传入工作区中的 Tauri QA exe。');
const project = fileURLToPath(new URL('..', import.meta.url));
const executable = await fs.realpath(process.argv[2]);
assert.ok(executable.toLowerCase().startsWith(project.toLowerCase()));
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-recovery-'));
const profile = path.join(temporary, 'user-data');
const workspace = path.join(temporary, '文稿');
const backup = path.join(temporary, '旧档案副本');
const snapshot = path.join(temporary, '快照');
const backupLeveldb = path.join(backup, 'webview2', 'EBWebView', 'Default', 'Local Storage', 'leveldb');
const storageProfile = path.join(temporary, 'legacy-leveldb-fixture');
const source = path.join(workspace, '待恢复.md');
const alternative = path.join(workspace, '编辑恢复副本.md');
const defaults = JSON.parse(await fs.readFile(path.join(project, 'shared', 'preferences.json'), 'utf8'));
const { uiLanguage: _language, ...legacyDefaults } = defaults;
const preferences = { ...legacyDefaults, uiLanguage: 'zh-CN', theme: 'night', arrowScrollStep: 120 };
const base = '# 旧版原文\r\n';
const disk = '# 磁盘新版\r\n';
const markdown = '# 草稿中文修改\n';
const hash = text => createHash('sha256').update(text).digest('hex');
const draftKey = `inkstone:draft:v1:${source}`;
await Promise.all([fs.mkdir(workspace), fs.mkdir(backup)]);
await Promise.all([
  fs.writeFile(source, disk),
  fs.writeFile(path.join(backup, 'preferences.json'), JSON.stringify({ version: 1, preferences, recent: [], lastDocumentPath: null })),
  fs.writeFile(path.join(backup, 'workspace.json'), JSON.stringify({ root: workspace })),
]);
const edge = process.env.INKSTONE_TEST_BROWSER;
const oldOrigin = 'https://inkstone.local/index.html';
const storage = await chromium.launchPersistentContext(storageProfile, {
  ...(edge ? { executablePath: edge } : { channel: 'msedge' }), headless: true, offline: true,
  args: ['--disable-background-networking', '--disable-extensions'],
});
try {
  await storage.route('**/*', route => route.request().url() === oldOrigin ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>离线夹具</title>' }) : route.abort());
  const page = storage.pages()[0] || await storage.newPage();
  await page.goto(oldOrigin);
  await page.evaluate(({ draftKey, draft }) => localStorage.setItem(draftKey, JSON.stringify(draft)), {
    draftKey, draft: { baseRevision: hash(base), baseMarkdown: base.replaceAll('\r\n', '\n'), markdown },
  });
} finally { await storage.close(); }
await fs.mkdir(path.dirname(backupLeveldb), { recursive: true });
await fs.cp(path.join(storageProfile, 'Default', 'Local Storage', 'leveldb'), backupLeveldb, { recursive: true, errorOnExist: true });
const oldLocations = [path.join(backup, 'preferences.json'), path.join(backup, 'workspace.json'),
  ...(await fs.readdir(backupLeveldb)).map(name => path.join(backupLeveldb, name))];
const backupHashes = () => Promise.all(oldLocations.map(file => fs.readFile(file).then(hash)));
const oldHashes = await backupHashes();
const extraction = execFileSync(process.execPath, [path.join(project, 'scripts', 'capture-legacy-snapshot.mjs'), backup, snapshot], { encoding: 'utf8' });
console.log(extraction.trim());
const snapshotFile = path.join(snapshot, 'snapshot.json');
const parsed = JSON.parse(await fs.readFile(snapshotFile, 'utf8'));
assert.equal(JSON.parse(parsed.webStorage[draftKey]).markdown, markdown);
assert.deepEqual(await backupHashes(), oldHashes);
const snapshotDigest = hash(await fs.readFile(snapshotFile));

function forceCleanup(child) {
  if (child.exitCode === null && child.signalCode === null) {
    console.error(`FAIL forced cleanup of QA process ${child.pid}`);
    child.kill();
  }
}

async function openWindow() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const env = { ...qaEnvironment(), INKSTONE_USER_DATA: profile, INKSTONE_WORKSPACE: workspace,
    INKSTONE_QA_ROOT: temporary, INKSTONE_QA_PORT: String(port), INKSTONE_LEGACY_SNAPSHOT: snapshotFile };
  const isolatedExe = await copyQaExecutable(executable, temporary);
  const child = spawn(isolatedExe, [source], { cwd: workspace, env, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
  const exited = once(child, 'exit');
  void exited.catch(() => {});
  let browser;
  const endpoint = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline && child.exitCode === null) {
      const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (response?.ok) break;
      await delay(120);
    }
    browser = await chromium.connectOverCDP(endpoint, { timeout: 10000 });
    const context = browser.contexts()[0];
    const page = context.pages()[0] || await context.waitForEvent('page');
    await page.waitForURL('https://tauri.localhost/**');
    const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const host = await command('qa_snapshot');
    assert.equal(host.pid, child.pid);
    assert.equal(host.browser.dataDirectory, path.join(profile, 'webview2'));
    const verify = fixture => verifyQaTarget({ page, child, executable: isolatedExe, workspace, profile, host, fixture });
    await verify();
    return { page, command, browser, child, exited, verify };
  } catch (error) {
    forceCleanup(child);
    await exited.catch(() => {});
    await browser?.close().catch(() => {});
    throw error;
  }
}

async function closeWindow(window) {
  try {
    await window.verify();
    await window.command('qa_close_window');
    assert.deepEqual(await Promise.race([window.exited, delay(10000, null, { ref: false }).then(() => ['超时'])]), [0, null]);
  } finally {
    forceCleanup(window.child);
    await window.exited.catch(() => {});
    await window.browser.close().catch(() => {});
  }
}

let window;
try {
  window = await openWindow();
  const { page, command } = window;
  const filename = name => page.locator('.current-file-name', { hasText: name }).waitFor();
  await filename('待恢复.md');
  await window.verify(source);
  const recover = page.getByRole('button', { name: '恢复草稿', exact: true });
  await recover.waitFor();
  assert.equal(await fs.readFile(source, 'utf8'), disk);
  assert.equal(await page.locator('.document-preview-text, .document-transition__badge').count(), 0);
  assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"],dialog'))), true);
  await recover.click();
  await page.getByText('草稿与磁盘版本需要比较').waitFor();
  assert.deepEqual(await page.evaluate(() => window.inkstone.getPreferences()), { ...preferences, uiLanguage: 'zh-CN' });
  const error = await page.evaluate(async file => {
    const current = await window.inkstone.readFile(file);
    return window.inkstone.saveFile({ path: file, markdown: '# 不可覆盖\n', expectedRevision: current.revision }).then(() => '', String);
  }, source);
  assert.match(error, /外部修改/);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('请比较草稿与磁盘版本，然后另存为新文件或重新加载。').waitFor();
  assert.equal(await fs.readFile(source, 'utf8'), disk);
  await page.getByRole('button', { name: '比较', exact: true }).click();
  const compared = page.getByRole('dialog', { name: '比较草稿与磁盘版本' });
  for (const [label, text] of [['当前编辑内容', markdown], ['磁盘版本', disk], ['草稿基线', base]]) {
    assert.equal(await compared.getByRole('textbox', { name: label }).inputValue(), text.replaceAll('\r\n', '\n'));
  }
  await compared.getByRole('button', { name: '关闭', exact: true }).click();
  await command('qa_enqueue', { answer: { kind: 'save', path: alternative } });
  await page.locator('.syntax-notice').getByRole('button', { name: '另存为…', exact: true }).click();
  await filename('编辑恢复副本.md');
  await window.verify(alternative);
  assert.equal(await fs.readFile(alternative, 'utf8'), markdown.replaceAll('\n', '\r\n'));
  assert.equal(await fs.readFile(source, 'utf8'), disk);
  const receipt = path.join(profile, 'legacy-migration-v1.json');
  assert.equal(JSON.parse(await fs.readFile(receipt, 'utf8')).processed.length, 3);
  await closeWindow(window);
  window = await openWindow();
  await window.page.locator('.current-file-name', { hasText: '待恢复.md' }).waitFor();
  await window.page.getByText('所有更改已保存', { exact: true }).last().waitFor();
  assert.equal(await window.page.getByRole('button', { name: '恢复草稿', exact: true }).count(), 0);
  await window.verify(source);
  assert.equal(hash(await fs.readFile(snapshotFile)), snapshotDigest);
  assert.deepEqual(await backupHashes(), oldHashes);
  await closeWindow(window);
  assert.equal(await fs.readFile(source, 'utf8'), disk);
  assert.equal(await fs.readFile(alternative, 'utf8'), markdown.replaceAll('\n', '\r\n'));
  console.log(`PASS 旧版来源格式 LevelDB 副本及 51 项偏好，WebView2 恢复草稿、外部冲突拦截、三方对照、另存、重启不重复导入；证据 ${temporary}`);
} finally {
  if (window && window.child.exitCode === null) {
    forceCleanup(window.child);
    await window.exited.catch(() => {});
    await window.browser.close().catch(() => {});
  }
}
