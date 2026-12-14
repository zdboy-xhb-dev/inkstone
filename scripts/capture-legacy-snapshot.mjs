import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const [backupArgument, outputArgument] = process.argv.slice(2);
assert.ok(backupArgument && outputArgument, '用法：node scripts/capture-legacy-snapshot.mjs <旧用户目录副本> <新的快照目录>');
const backup = await fs.realpath(backupArgument);
const outputPath = path.resolve(outputArgument);
const output = path.join(await fs.realpath(path.dirname(outputPath)), path.basename(outputPath));
const relative = path.relative(backup, output);
assert.ok(relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative), '快照目录应位于旧版备份之外。');

async function input(relativePath) {
  const requested = path.join(backup, relativePath);
  const resolved = await fs.realpath(requested).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (resolved === null) return null;
  assert.equal(resolved.toLowerCase(), requested.toLowerCase(), `备份中存在重定向路径：${relativePath}`);
  return resolved;
}

async function copyDatabase(directory, target) {
  const names = (await fs.readdir(directory, { withFileTypes: true })).filter(entry =>
    entry.isFile() && /^(?:CURRENT|MANIFEST-\d+|\d+\.(?:ldb|sst|log))$/i.test(entry.name));
  assert.ok(names.some(entry => entry.name === 'CURRENT'), `备份中缺少 LevelDB CURRENT：${directory}`);
  await fs.mkdir(target, { recursive: true });
  for (const entry of names) await fs.copyFile(path.join(directory, entry.name), path.join(target, entry.name), fs.constants.COPYFILE_EXCL);
}

async function readStorage(directory, origin) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-legacy-copy-'));
  const browserProfile = path.join(temporary, 'browser-profile');
  const database = path.join(browserProfile, 'Default', 'Local Storage', 'leveldb');
  let context;
  try {
    await copyDatabase(directory, database);
    const executablePath = process.env.INKSTONE_TEST_BROWSER;
    context = await chromium.launchPersistentContext(browserProfile, {
      ...(executablePath ? { executablePath } : { channel: 'msedge' }),
      headless: true, offline: true, args: ['--disable-background-networking', '--disable-extensions'],
    });
    const blank = path.join(temporary, 'blank.html');
    await fs.writeFile(blank, '<!doctype html><meta charset="utf-8"><title>Inkstone backup</title>');
    const target = origin || pathToFileURL(blank).href;
    await context.route('**/*', async route => {
      if (route.request().url() !== target) await route.abort();
      else if (origin) await route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Inkstone backup</title>' });
      else await route.continue();
    });
    const page = context.pages()[0] || await context.newPage();
    await page.goto(target);
    return await page.evaluate(() => Object.fromEntries(Object.keys(localStorage)
      .filter(key => key.startsWith('inkstone:draft:v1:')).map(key => [key, localStorage.getItem(key)])));
  } finally {
    await context?.close();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
  }
}

const [electronDatabase, webViewDatabase, preferences, workspace] = await Promise.all([
  input(path.join('Local Storage', 'leveldb')),
  input(path.join('webview2', 'EBWebView', 'Default', 'Local Storage', 'leveldb')),
  input('preferences.json'), input('workspace.json'),
]);
assert.ok(electronDatabase || webViewDatabase || preferences || workspace, '备份内未找到旧版设置、工作区或草稿存储。');
const webStorage = {};
if (electronDatabase) Object.assign(webStorage, await readStorage(electronDatabase));
if (webViewDatabase) Object.assign(webStorage, await readStorage(webViewDatabase, 'https://inkstone.local/index.html'));
const snapshot = { webStorage };
const staged = await fs.mkdtemp(path.join(path.dirname(output), '.inkstone-snapshot-'));
try {
  for (const [source, key, name] of [[preferences, 'preferencesFile', 'preferences.json'], [workspace, 'workspaceFile', 'workspace.json']]) {
    if (source) {
      await fs.copyFile(source, path.join(staged, name), fs.constants.COPYFILE_EXCL);
      snapshot[key] = name;
    }
  }
  await fs.writeFile(path.join(staged, 'snapshot.json'), JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx' });
  await fs.rename(staged, output);
} finally {
  await fs.rm(staged, { recursive: true, force: true });
}
console.log(`快照 ${path.join(output, 'snapshot.json')} 已生成，草稿 ${Object.keys(webStorage).length} 项。`);
