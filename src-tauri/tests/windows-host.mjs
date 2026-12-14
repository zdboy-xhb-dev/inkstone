import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const [binary, mode] = process.argv.slice(2);
assert.ok(binary, '提供 Inkstone.exe 路径。桌面用例需要 custom-protocol,qa，生产模式用例需要 custom-protocol。');
const executable = path.resolve(binary);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-host-'));
const profile = path.join(root, '隔离用户数据');
const workspace = path.join(root, '文稿');
const outside = path.join(root, '外部文稿');
await fs.mkdir(workspace);
await fs.mkdir(outside);
const mixedName = '混合 样本.md';
const mixed = path.join(workspace, mixedName);
const first = path.join(outside, '外部 一.md');
const last = path.join(outside, '外部 二.md');
const editableParagraph = '待校的独立段落。';
const editedParagraph = '校对完成的独立段落。';
const original = `# 中文表格与流程\n\n${editableParagraph}\n\n| 项目 | 数量 |\n| --- | --- |\n| 墨页 | 2 |\n\n公式 $x^2+1$\n\n![本地图像](素材/图%20像.png)\n\n\`\`\`mermaid\nflowchart LR\n  A[开始] --> B[完成]\n\`\`\`\n`;
await fs.mkdir(path.join(workspace, '素材'));
await Promise.all([
  fs.writeFile(mixed, original), fs.writeFile(first, '# 第一份外部文稿\n'), fs.writeFile(last, '# 第二份外部文稿\n'),
  fs.copyFile(new URL('../../assets/inkstone.png', import.meta.url), path.join(workspace, '素材', '图 像.png')),
]);
const portReservation = createServer().listen(0, '127.0.0.1');
await once(portReservation, 'listening');
const port = portReservation.address().port;
await new Promise(resolve => portReservation.close(resolve));
const env = { ...process.env, INKSTONE_USER_DATA: profile, INKSTONE_WORKSPACE: workspace, INKSTONE_QA_ROOT: root, INKSTONE_QA_PORT: String(port) };
delete env.INKSTONE_LEGACY_SNAPSHOT;
if (mode === '--production') {
  env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`;
}
const spawnCandidate = (args, cwd) => spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const child = spawnCandidate([mixedName], workspace);
let stderr = '';
child.stderr.setEncoding('utf8');
child.stderr.on('data', text => { stderr += text; });
child.stdout.resume();
const endpoint = `http://127.0.0.1:${port}`;
process.env.NO_PROXY = [process.env.NO_PROXY, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
process.env.no_proxy = process.env.NO_PROXY;
let browser;

async function until(predicate, message, duration = 20000) {
  const end = Date.now() + duration;
  do {
    if (await predicate()) return;
    await delay(70);
  } while (Date.now() < end);
  throw new Error(message);
}

if (mode === '--production') {
  try {
    const nativeTitle = () => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue).MainWindowTitle`], { encoding: 'buffer', windowsHide: true }).toString('utf8');
    await until(() => {
      if (child.exitCode !== null) throw new Error(`生产宿主启动退出 ${child.exitCode}\n${stderr}`);
      const title = nativeTitle();
      return title.includes('Inkstone') && title.includes('.md');
    }, 'Windows 主窗口未显示文稿标题。', 45000);
    assert.ok((await fs.stat(path.join(profile, 'webview2'))).isDirectory());
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
      assert.equal(result, null, '生产 WebView2 对本地调试端口作出响应。');
      await delay(200);
    }
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${child.pid}).CloseMainWindow()`], { windowsHide: true });
    await until(() => child.exitCode !== null, '生产主窗口关闭确认未完成。');
    assert.equal(child.exitCode, 0);
    console.log(`PASS Windows 生产宿主实际显示并关闭文稿窗口，WebView2 用户数据在 ${profile}，进程环境指定的调试口 ${port} 无监听`);
  } finally {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
  }
  process.exit(0);
}

try {
  await until(async () => {
    if (child.exitCode !== null) throw new Error(`宿主启动退出 ${child.exitCode}\n${stderr}`);
    try { return (await fetch(`${endpoint}/json/version`)).ok; } catch { return false; }
  }, 'WebView2 隔离调试端口未就绪。', 45000);
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  let page;
  await until(() => (page = context.pages().find(candidate => candidate.url().startsWith('https://tauri.localhost/'))), '未找到真实 Tauri 主窗口。');
  page.setDefaultTimeout(25000);
  const rendererErrors = [];
  page.on('pageerror', error => rendererErrors.push(error.message));
  const call = (command, args = {}) => page.evaluate(([command, args]) => window.__TAURI_INTERNALS__.invoke(command, args), [command, args]);
  const select = answer => call('qa_enqueue', { answer });
  const native = action => call('qa_menu_action', { action });
  const currentFile = name => page.locator('.current-file-name', { hasText: name }).waitFor();
  const waitForEditorCompletion = async (message, timeout) => {
    await page.locator('.toast[role="status"]').getByText(message, { exact: true }).waitFor({ timeout });
    await page.locator('button.save-button:enabled').waitFor();
  };
  await currentFile(mixedName);
  await page.locator('button.save-button').waitFor();
  const startup = await call('qa_snapshot');
  const preferences = await page.evaluate(() => window.inkstone.getPreferences());
  const shipped = JSON.parse(await fs.readFile(new URL('../../shared/preferences.json', import.meta.url), 'utf8'));
  assert.equal(startup.pid, child.pid);
  assert.equal(startup.executable.toLowerCase(), executable.toLowerCase());
  assert.equal(startup.browser.dataDirectory.toLowerCase(), path.join(profile, 'webview2').toLowerCase());
  assert.deepEqual(Object.keys(preferences).sort(), Object.keys(shipped).sort());
  assert.ok(['system', 'zh-CN', 'en'].includes(preferences.uiLanguage));
  assert.deepEqual(startup.menus.map(item => item.id), ['file', 'edit', 'paragraph', 'format', 'view', 'theme', 'help-menu']);
  assert.ok(await page.evaluate(() => Object.isFrozen(window.inkstone) && typeof window.require === 'undefined'));
  console.log(`PASS 主窗口 React、Windows WebView2 ${startup.browser.version}、${Object.keys(preferences).length} 个偏好、7 组菜单`);

  const htmlFile = path.join(root, '导出 测试.html');
  const pdfFile = path.join(root, '导出 测试.pdf');
  for (const [format, output] of [['html', htmlFile], ['pdf', pdfFile]]) {
    await select({ kind: `export-${format}`, path: output });
    const result = await page.evaluate(format => window.inkstone.exportFile({ format, title: '墨页 本地导出', html: '<h1>中文原生导出</h1><table><tr><td>表格验证</td></tr></table><script>forbidden</script>' }), format);
    assert.equal(result.path, output);
  }
  const html = await fs.readFile(htmlFile, 'utf8');
  const pdf = await fs.readFile(pdfFile);
  assert.ok(html.includes('中文原生导出') && !html.includes('<script>'));
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.length > 1000);
  await until(async () => (await call('qa_snapshot')).windows.length === 1, '导出窗口未销毁。');
  assert.equal((await call('qa_snapshot')).outputPages, 0);
  await select({ kind: 'export-pdf', path: null });
  assert.equal(await page.evaluate(() => window.inkstone.exportFile({ format: 'pdf', title: '取消', html: '<p>取消</p>' })), null);
  await select({ kind: 'print' });
  assert.equal(await page.evaluate(() => window.inkstone.exportFile({ format: 'print', title: '取消', html: '<p>取消</p>' })), null);
  console.log(`PASS 原生 WebView2 PDF ${pdf.length} 字节，HTML 清洗、取消与导出窗口释放`);

  if (mode !== '--baseline-smoke') {
    const bodyParagraph = page.locator('.tiptap').getByText(editableParagraph, { exact: true });
    await bodyParagraph.evaluate(element => {
      element.closest('.tiptap').focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(element);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    });
    await page.keyboard.insertText(editedParagraph);
    await page.locator('.tiptap').getByText(editedParagraph, { exact: true }).waitFor();
    await native('save');
    const edited = original.replace(editableParagraph, editedParagraph);
    await until(async () => await fs.readFile(mixed, 'utf8') === edited, '混合文稿原位编辑或原字节保存失败。');
    await page.getByText('所有更改已保存', { exact: true }).last().waitFor();
    await page.locator('button.save-button:enabled').waitFor();
    await native('revert');
    await waitForEditorCompletion('已从磁盘重新加载。');
    await page.locator('.tiptap').getByText(editedParagraph, { exact: true }).waitFor();
    await page.getByText('所有更改已保存', { exact: true }).last().waitFor();
    await select({ kind: 'export-html', path: htmlFile });
    await native('export-html');
    // The host can write the file before the editor receives the export result.
    // The next menu action needs the renderer's operation to have finished.
    await waitForEditorCompletion(`已导出 HTML：${htmlFile}`);
    const mixedHtml = await fs.readFile(htmlFile, 'utf8');
    assert.match(mixedHtml, /data:image\/svg\+xml;base64,/, '实际文稿 HTML 未包含离线流程图。');
    assert.match(mixedHtml, /class="katex"/);
    assert.match(mixedHtml, /data:font\/woff2;base64,/);
    assert.match(mixedHtml, /data:image\/png;base64,/);
    assert.match(mixedHtml, /<table>/);
    assert.ok(mixedHtml.includes(editedParagraph));
    await select({ kind: 'export-pdf', path: pdfFile });
    await native('export-pdf');
    await waitForEditorCompletion(`已导出 PDF：${pdfFile}`, 90000);
    assert.ok(!(await fs.readFile(pdfFile)).equals(pdf), '实际文稿 PDF 未更新。');
    const pdfText = execFileSync('pdftotext', ['-enc', 'UTF-8', pdfFile, '-'], { encoding: 'utf8', windowsHide: true });
    for (const text of ['中文表格与流程', editedParagraph, '墨页', '公式', '开始', '完成']) assert.ok(pdfText.includes(text), `PDF 缺少「${text}」。`);
    const info = execFileSync('pdfinfo', [pdfFile], { encoding: 'utf8', windowsHide: true });
    assert.match(info, /^Page size:\s+.*\(A4\)/m);
    assert.match(info, /^JavaScript:\s+no/m);
    console.log(`PASS 混合文稿原位编辑、保存、重开，HTML ${Buffer.byteLength(mixedHtml)} 字节和 WebView2 PDF ${(await fs.stat(pdfFile)).size} 字节，A4 无脚本`);

    const dpr = await page.evaluate(() => devicePixelRatio);
    await page.keyboard.press('Control+Alt+=');
    await page.waitForFunction(previous => devicePixelRatio > previous, dpr);
    assert.ok(await page.evaluate(previous => devicePixelRatio < previous * 1.3, dpr));
    await page.keyboard.press('Control+Alt+0');
    await page.waitForFunction(previous => Math.abs(devicePixelRatio - previous) < .02, dpr);
    const originalHeight = await page.evaluate(() => innerHeight);
    await page.evaluate(() => window.inkstone.savePreferences({ autoHideMenuBar: true, theme: 'night', highlightEnabled: false }));
    await page.waitForFunction(previous => innerHeight > previous, originalHeight);
    assert.equal((await call('qa_snapshot')).menuVisible, false);
    await page.evaluate(() => window.inkstone.savePreferences({ autoHideMenuBar: false, theme: 'paper' }));
    assert.equal((await call('qa_snapshot')).menuVisible, true);
    await page.screenshot({ path: path.join(root, 'WebView2-paper.png') });
    console.log('PASS React 混合文稿 HTML 和 PDF、缩放快捷键单次派发及菜单显隐');
  }

  assert.match(await page.evaluate(file => window.inkstone.readFile(file).then(() => '', String), first), /授权/);
  await page.evaluate(() => { window.hostOpenNotifications = 0; window.inkstone.onOpenRequestsChanged(() => { window.hostOpenNotifications++; }); });
  await native('preferences');
  await page.getByRole('dialog', { name: '偏好设置' }).waitFor();
  const forwarded = spawnCandidate([path.basename(first), '不存在.md', pathToFileURL(last).href], outside);
  forwarded.stdout.resume();
  forwarded.stderr.resume();
  assert.equal((await once(forwarded, 'exit'))[0], 0);
  const pending = await page.evaluate(() => window.inkstone.getOpenRequests());
  assert.deepEqual(pending.map(item => item.name), ['外部 一.md', '不存在.md', '外部 二.md']);
  assert.equal(new Set(pending.map(item => item.id)).size, 3);
  assert.deepEqual(await page.evaluate(() => window.inkstone.getOpenRequests()), pending);
  await page.waitForFunction(() => window.hostOpenNotifications === 1);
  await page.getByRole('button', { name: '关闭偏好设置' }).click();
  await currentFile('外部 二.md');
  await until(async () => (await page.evaluate(() => window.inkstone.getOpenRequests())).length === 0, '外部请求未确认完毕。');
  assert.equal((await call('qa_snapshot')).pid, child.pid);
  console.log('PASS 第二实例的相对路径、文件 URL、有序稳定 ID、失败后继续和授权边界');

  if (mode !== '--baseline-smoke') {
    await page.keyboard.press('Control+/');
    const source = page.locator('textarea.source-editor');
    await source.waitFor();
    await source.fill('# 脏文稿验证\n');
    await select({ kind: 'confirm', choice: 'cancel' });
    await call('qa_close_window');
    await until(async () => (await call('qa_snapshot')).pendingDialogs === 0, '保存确认取消未消费。');
    assert.equal(await source.inputValue(), '# 脏文稿验证\n');
    const duplicate = spawnCandidate([last], workspace);
    duplicate.stdout.resume(); duplicate.stderr.resume();
    assert.equal((await once(duplicate, 'exit'))[0], 0);
    await waitForEmptyQueue();
    assert.equal(await source.inputValue(), '# 脏文稿验证\n');
    await page.keyboard.press('Control+s');
    await until(async () => (await fs.readFile(last, 'utf8')) === '# 脏文稿验证\n', 'Ctrl+S 没有保存外部文稿。');

    const longName = '50 MiB 中文小说.txt';
    const long = path.join(workspace, longName);
    const limit = 50 * 1024 * 1024;
    const start = Buffer.from('\ufeff第一章 开始\r\n');
    const paragraph = Buffer.from('中文小说段落，用于验证分段阅读。\r\n');
    const chunk = Buffer.from(paragraph.toString().repeat(1000));
    const tail = Buffer.from('\r\n第五十章 终章\r\n原文标记\r\n');
    const file = await fs.open(long, 'w');
    try {
      await file.writeFile(start);
      let remaining = limit - start.length - tail.length;
      while (remaining >= chunk.length) { await file.writeFile(chunk); remaining -= chunk.length; }
      await file.writeFile(Buffer.from(paragraph.toString().repeat(Math.floor(remaining / paragraph.length))));
      await file.writeFile(Buffer.alloc(remaining % paragraph.length, 0x20));
      await file.writeFile(tail);
    } finally { await file.close(); }
    assert.equal((await fs.stat(long)).size, limit);
    const digest = createHash('sha256').update(await fs.readFile(long)).digest('hex');
    await select({ kind: 'open', path: long });
    await page.keyboard.press('Control+o');
    await currentFile(longName);
    await page.getByRole('button', { name: '阅读', exact: true }).click();
    const reader = page.getByRole('textbox', { name: 'TXT 阅读区' });
    await reader.waitFor();
    assert.ok(await reader.evaluate(element => element.readOnly && element.getAttribute('wrap') === 'soft'));
    const step = await page.evaluate(() => window.inkstone.getPreferences().then(prefs => prefs.arrowScrollStep));
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(step => Math.abs(document.querySelector('textarea.source-editor').scrollTop - step) <= 5, step);
    await reader.evaluate(element => { element.scrollTop = element.scrollHeight; });
    const firstOffset = await reader.evaluate(element => Number(element.dataset.offset));
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(offset => Number(document.querySelector('textarea.source-editor').dataset.offset) > offset, firstOffset);
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    const end = await page.evaluate(file => window.inkstone.readFile(file).then(document => ({ tail: document.markdown.slice(-30), revision: document.revision })), long);
    assert.equal(end.revision, digest);
    assert.match(end.tail, /第五十章 终章\n原文标记\n$/);
    const before = await fs.readFile(long);
    assert.equal(createHash('sha256').update(before).digest('hex'), digest);
    await page.getByRole('button', { name: '末尾', exact: true }).click();
    const editable = page.getByRole('textbox', { name: '纯文本编辑器' });
    await editable.evaluate(element => {
      const start = element.value.lastIndexOf('原文标记');
      if (start < 0) throw new Error('尾章没有打开。');
      element.focus();
      element.setSelectionRange(start, start + 4);
    });
    await page.keyboard.insertText('修改标记');
    await page.keyboard.press('Control+s');
    const expected = Buffer.concat([before.subarray(0, before.length - tail.length), Buffer.from(tail.toString().replace('原文标记', '修改标记'))]);
    const expectedDigest = createHash('sha256').update(expected).digest('hex');
    await until(async () => createHash('sha256').update(await fs.readFile(long)).digest('hex') === expectedDigest, '50 MiB TXT 尾章保存或原始字节保留失败。', 90000);
    console.log(`PASS 50 MiB 中文 TXT 实际打开、方向键跨段、尾章编辑保存，BOM 和 CRLF 保留，SHA-256 ${expectedDigest}`);

    const zipSource = path.join(root, 'XMind fixture input');
    const xmindPath = path.join(outside, '双画布.xmind');
    await fs.mkdir(zipSource);
    await fs.writeFile(path.join(zipSource, 'content.json'), JSON.stringify([
      { id: 's1', title: '第一张画布', rootTopic: { id: 'r1', title: '技术方案', children: { attached: [{ id: 't1', title: '落地步骤' }] } } },
      { id: 's2', title: '第二张画布', rootTopic: { id: 'r2', title: '第二个主题' } },
    ]));
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:INKSTONE_QA_ZIP_SOURCE, $env:INKSTONE_QA_XMIND_PATH)'], {
      env: { ...env, INKSTONE_QA_ZIP_SOURCE: zipSource, INKSTONE_QA_XMIND_PATH: xmindPath }, windowsHide: true,
    });
    const xmindBefore = await fs.readFile(xmindPath);
    await select({ kind: 'open', path: xmindPath });
    await page.getByRole('button', { name: '打开', exact: true }).click();
    await currentFile('双画布.xmind');
    const preview = page.locator('.xmind-document');
    await preview.waitFor();
    assert.match(await preview.innerText(), /技术方案[\s\S]*落地步骤/);
    await page.getByLabel('画布').selectOption({ label: '第二张画布' });
    await until(async () => (await preview.innerText()).includes('第二个主题'), 'XMind 未切换到第二张画布。');
    await page.getByRole('button', { name: '导入 Markdown', exact: true }).click();
    await page.getByRole('button', { name: '导入', exact: true }).click();
    await currentFile('双画布.md');
    assert.match(await fs.readFile(path.join(workspace, '双画布.md'), 'utf8'), /落地步骤/);
    assert.ok((await fs.readFile(xmindPath)).equals(xmindBefore));
    console.log('PASS Windows 文件选择链路打开 XMind 双画布，导入为新 Markdown，源文件字节不变');
  }

  assert.deepEqual(rendererErrors, []);
  console.log(JSON.stringify({ root, port, browser: startup.browser.version, executable, menuCount: startup.menus.length, preferenceCount: Object.keys(preferences).length }));
  await call('qa_close_window').catch(() => {});
  async function waitForEmptyQueue() {
    await until(async () => (await page.evaluate(() => window.inkstone.getOpenRequests())).length === 0, '重复激活未处理。');
  }
} catch (error) {
  throw new Error(`隔离桌面验证失败（目录 ${root}）\n${stderr}`, { cause: error });
} finally {
  if (child.exitCode === null) {
    const exited = once(child, 'exit');
    await Promise.race([exited, delay(1200)]);
    if (child.exitCode === null) { child.kill(); await exited; }
  }
  await browser?.close().catch(() => {});
}
