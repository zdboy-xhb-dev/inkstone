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

assert.equal(process.platform, 'win32');
assert.ok(process.argv[2], '请传入待交付的 Inkstone.exe 路径。');
const executable = await fs.realpath(process.argv[2]);
const uiScript = fileURLToPath(new URL('../src-tauri/tests/windows-ui.ps1', import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-production-'));
const profile = path.join(root, '隔离档案');
const workspace = path.join(root, '隔离文稿');
const assets = path.join(workspace, '素材');
const external = path.join(root, '外部文稿');
await Promise.all([fs.mkdir(assets, { recursive: true }), fs.mkdir(external)]);
await fs.mkdir(profile);
// UI Automation below selects controls by their Simplified Chinese names.
await fs.writeFile(path.join(profile, 'preferences.json'), JSON.stringify({
  version: 1, preferences: { uiLanguage: 'zh-CN' },
}));
const mixed = '混合 验收.md';
const mixedFile = path.join(workspace, mixed);
const other = '外部 验收.md';
const before = '初始段落';
const after = '集成验收段落';
const original = `# 混合文稿验收\n\n${before}。\n\n| 项目 | 数量 |\n| --- | --- |\n| 中文表格 | 2 |\n\n公式 $x^2+1$\n\n![本地图像](素材/图%20像.png)\n\n\`\`\`mermaid\nflowchart LR\n  A[流程起点] --> B[流程终点]\n\`\`\`\n`;
await Promise.all([
  fs.writeFile(mixedFile, original),
  fs.writeFile(path.join(external, other), '# 外部进程激活\n'),
  fs.copyFile(new URL('../assets/inkstone.png', import.meta.url), path.join(assets, '图 像.png')),
]);
const listener = createServer().listen(0, '127.0.0.1');
await once(listener, 'listening');
const { port } = listener.address();
await new Promise(resolve => listener.close(resolve));
const env = {
  ...process.env,
  INKSTONE_USER_DATA: profile,
  INKSTONE_WORKSPACE: workspace,
  INKSTONE_QA_ROOT: root,
  INKSTONE_QA_PORT: String(port),
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
};
delete env.INKSTONE_LEGACY_SNAPSHOT;
const launch = (args, cwd) => spawn(executable, args, { cwd, env, windowsHide: true, stdio: 'ignore' });
const app = launch([mixed], workspace);
const done = once(app, 'exit');
void done.catch(() => {});
const powershell = (args, extra = {}) => execFileSync('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args,
], { encoding: 'utf8', windowsHide: true, env: { ...env, ...extra }, timeout: 35000 }).trim();
const ui = (action, options = {}) => powershell(['-File', uiScript, '-AppId', String(app.pid)], {
  INKSTONE_UI_STEP: JSON.stringify({ action, ...options }),
});

async function until(predicate, message, timeout = 45000) {
  const deadline = Date.now() + timeout;
  do {
    if (app.exitCode !== null || app.signalCode || !app.pid) throw new Error(`Inkstone 提前退出：${app.exitCode ?? app.signalCode}`);
    if (await predicate()) return;
    await delay(350);
  } while (Date.now() < deadline);
  throw new Error(message);
}
const hasFile = filename => until(() => ui('window-title').includes(filename), `窗口未打开 ${filename}`);

async function activate(filename, cwd) {
  const instance = launch([filename], cwd);
  assert.deepEqual(await once(instance, 'exit'), [0, null]);
  await hasFile(filename);
}

try {
  await hasFile(mixed);
  assert.ok((await fs.stat(path.join(profile, 'webview2'))).isDirectory());
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    assert.equal(response, null, '正式版 WebView2 调试口响应了访问。');
  }
  assert.equal(ui('find', { name: '文稿编辑器' }), '文稿编辑器');
  ui('toggle', { name: '源码' });
  // The source preview has the same accessible name while the document loads.
  const sourceState = () => JSON.parse(ui('value', { name: 'Markdown 源码' }));
  await until(() => sourceState().readOnly === false, '切换源码后编辑器仍为只读', 20000);
  ui('edit', { name: 'Markdown 源码', before, after });
  ui('invoke', { name: '保存' });
  const updated = original.replace(before, after);
  await until(async () => await fs.readFile(mixedFile, 'utf8') === updated, '正式版保存未写出预期字节。');
  assert.equal(ui('find', { name: '所有更改已保存' }), '所有更改已保存');
  await activate(other, external);
  await activate(mixed, workspace);
  await until(() => sourceState().readOnly === false, '重新打开后编辑器仍为只读', 20000);
  const reopened = sourceState();
  assert.equal(reopened.text, updated);
  assert.equal(reopened.readOnly, false);
  assert.equal(await fs.readFile(mixedFile, 'utf8'), updated);
  ui('toggle', { name: '排版' });
  assert.equal(ui('find', { name: '文稿编辑器' }), '文稿编辑器');
  console.log('PASS 正式版混合文稿保存、第二实例相对路径激活、切回时保留源码模式及全文');

  for (const kind of ['HTML', 'PDF']) {
    console.log(`检查正式版 Windows ${kind} 导出对话框`);
    ui('export', { name: `导出为 ${kind}`, menu: '导出文稿', ready: '所有更改已保存' });
    ui('cancel-dialog', { name: `导出 ${kind}` });
    assert.equal(ui('find', { name: '所有更改已保存' }), '所有更改已保存');
  }
  assert.deepEqual((await fs.readdir(workspace)).sort(), [mixed, '素材'].sort());
  console.log('PASS 正式版 HTML、PDF 的实际 Windows 导出对话框弹出与取消，原稿保持已保存状态');
  if (process.env.INKSTONE_TEST_RUNNER === 'github-hosted') {
    ui('native-menu', { menuPath: ['文件(F)', '偏好设置…'] });
    ui('find', { name: '偏好设置' });
    ui('click-setting', { isolatedExecutable: executable });
    ui('click-setting', { isolatedExecutable: executable, name: 'LF · Unix' });
    const preferences = async () => JSON.parse(await fs.readFile(path.join(profile, 'preferences.json'), 'utf8')).preferences;
    await until(async () => (await preferences()).lineEnding === 'lf', '下拉选择未写入偏好文件', 5000);
    ui('invoke', { name: '关闭偏好设置' });
    console.log('PASS Windows settings picker opens on mouse click and persists the chosen line ending');
  }
  ui('close-window');
  assert.deepEqual(await Promise.race([done, delay(12000, null, { ref: false }).then(() => ['超时'])]), [0, null]);

  const startupClose = powershell(['-File', uiScript, '-StartupExecutable', executable], {
    INKSTONE_USER_DATA: path.join(root, '启动关闭档案'),
    INKSTONE_UI_STEP: JSON.stringify({ path: mixedFile }),
  });
  assert.equal(startupClose, 'Startup close exited cleanly without showing the main window');
  assert.equal(await fs.readFile(mixedFile, 'utf8'), updated);
  console.log('PASS 正式版启动反馈窗口关闭后正常退出，主窗口未显示，原稿不变');
  console.log(JSON.stringify({ executable, sha256: createHash('sha256').update(await fs.readFile(executable)).digest('hex'), root, exportDialogs: ['HTML', 'PDF'], debugPortUnavailable: true, startupClose: true }));
} catch (error) {
  throw new Error(`正式版隔离验收失败（${root}）`, { cause: error });
} finally {
  if (app.pid && app.exitCode === null && app.signalCode === null) {
    app.kill();
    await done.catch(() => {});
  }
}
