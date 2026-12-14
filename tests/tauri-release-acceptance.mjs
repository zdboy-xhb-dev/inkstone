import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { badDiagram, badMath, editedMixed, fixedDiagram, invalidFormats, largeChineseBytes, mixed, textLimit, txtNew, txtOld, xmindFixtures } from './tauri-release-fixtures.mjs';

const [binary, output, ...selected] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.ok(binary && output, '用法：node tests/tauri-release-acceptance.mjs <正式 Inkstone.exe> <证据父目录> [mixed errors diagram xmind txt queue print mode]');
const executable = await fs.realpath(binary);
await fs.mkdir(path.resolve(output), { recursive: true });
const evidence = await fs.mkdtemp(path.join(path.resolve(output), 'production-'));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-acceptance-'));
const psScript = fileURLToPath(new URL('../src-tauri/tests/windows-ui.ps1', import.meta.url));
const saved = '所有更改已保存';
const source = 'Markdown 源码';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const report = { executable, sha256: sha(await fs.readFile(executable)), evidence, root, checks: [] };
console.log(JSON.stringify({ executable, sha256: report.sha256, evidence, root }));
const isolated = path.join(root, path.basename(executable));
await fs.copyFile(executable, isolated, fs.constants.COPYFILE_EXCL);
assert.equal(sha(await fs.readFile(isolated)), report.sha256);
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(INKSTONE_|WEBVIEW2_)/i.test(key)));
class Unavailable extends Error {}

async function until(check, description, timeout = 25000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(150);
  } while (Date.now() < end);
  throw new Error(description);
}
function execute(program, args, options = {}) {
  return execFileSync(program, args, { encoding: 'utf8', windowsHide: true, timeout: 40000, maxBuffer: 4 * 1024 * 1024, ...options }).trim();
}
async function pdfSyntaxColors(pdf) {
  const prefix = path.join(evidence, 'mixed-syntax-raster');
  execute('pdftoppm', ['-r', '144', pdf, prefix]);
  const palette = { keyword: [103, 54, 133], string: [53, 99, 71] };
  const tolerance = 4;
  const samples = [];
  const files = (await fs.readdir(evidence)).filter(file => /^mixed-syntax-raster-\d+\.ppm$/.test(file)).sort();
  assert.ok(files.length);
  for (const file of files) {
    const ppm = await fs.readFile(path.join(evidence, file));
    const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.subarray(0, 80).toString('latin1'));
    assert.ok(header, file);
    assert.equal(ppm.length - header[0].length, Number(header[1]) * Number(header[2]) * 3);
    const counts = Object.fromEntries(Object.keys(palette).map(name => [name, 0]));
    for (let index = header[0].length; index < ppm.length; index += 3) {
      for (const [name, color] of Object.entries(palette)) {
        if (color.every((channel, offset) => Math.abs(channel - ppm[index + offset]) <= tolerance)) counts[name]++;
      }
    }
    samples.push({ file, pixels: counts });
  }
  assert.ok(samples.some(item => item.pixels.keyword >= 8 && item.pixels.string >= 8), JSON.stringify(samples));
  return { rasterDpi: 144, tolerance, palette, samples };
}
async function scenario(id, title, run) {
  if (selected.length && !selected.includes(id)) return;
  const base = path.join(root, id);
  const workspace = path.join(base, '隔离 文稿');
  const profile = path.join(base, '隔离 用户');
  const env = { ...clean, INKSTONE_USER_DATA: profile, INKSTONE_WORKSPACE: workspace };
  await fs.mkdir(workspace, { recursive: true });
  const processes = [];
  let app;
  const launch = (args, cwd = workspace) => {
    const process = spawn(isolated, args, { cwd, env, stdio: 'ignore', windowsHide: true });
    const done = once(process, 'exit');
    void done.catch(() => {});
    const child = { process, done };
    processes.push(child);
    return child;
  };
  const ps = (args, extra = {}) => execute('powershell.exe', ['-NoProfile', '-NonInteractive', ...args], { env: { ...env, ...extra } });
  const pid = () => {
    assert.ok(app?.process.pid && app.process.exitCode === null && app.process.signalCode === null, '正式程序提前退出');
    return app.process.pid;
  };
  const ui = (action, options = {}) => ps(['-File', psScript, '-AppId', String(pid())], {
    INKSTONE_UI_STEP: JSON.stringify({ action, ...options, isolatedExecutable: isolated }),
  });
  const find = name => assert.equal(ui('find', { name }), name);
  const invoke = name => ui('invoke', { name });
  const value = name => JSON.parse(ui('value', { name }));
  const tree = () => JSON.parse(ui('tree'));
  const treeHas = (name, pattern) => until(() => tree().find(entry => pattern.test(entry.name)), name);
  const named = name => until(() => ui('window-title').includes(name), `未打开 ${name}`, 55000);
  const capture = (name, fullPath = path.join(evidence, `${name}.png`)) => ({ path: fullPath, ...JSON.parse(ui('capture', { path: fullPath })) });
  const save = async (filename, expected, timeout) => {
    invoke('保存');
    await until(async () => sha(await fs.readFile(filename)) === expected, `保存后字节哈希不符：${path.basename(filename)}`, timeout);
    find(saved);
  };
  const closed = async child => assert.deepEqual(await Promise.race([child.done, delay(12000, null, { ref: false }).then(() => ['超时'])]), [0, null]);
  const close = async () => { ui('close-window'); await closed(app); };
  const start = async (file, initialName = path.basename(file)) => {
    app = launch([file]);
    await named(initialName);
    assert.ok((await fs.stat(path.join(profile, 'webview2'))).isDirectory());
  };
  const activate = async (args, cwd) => closed(launch(args, cwd));
  const started = Date.now();
  try {
    if (id === 'print' && Number(os.release().split('.')[2]) >= 22000) {
      throw new Unavailable('Windows 11 系统打印代理可能位于测试进程外，未打开或操作打印窗口。');
    }
    const details = await run({ base, workspace, profile, start, activate, close, named, find, invoke, value, tree, treeHas, ui, capture, save, pid });
    report.checks.push({ id, title, passed: true, milliseconds: Date.now() - started, details });
    console.log(`PASS ${id} ${title} ${JSON.stringify(details)}`);
  } catch (error) {
    if (error instanceof Unavailable) {
      report.checks.push({ id, title, passed: false, executed: false, reason: error.message });
      console.error(`NOT RUN ${id} ${error.message}`);
      return;
    }
    report.checks.push({ id, title, passed: false, milliseconds: Date.now() - started, error: error.stack });
    console.error(`FAIL ${id} ${title}\n${error.stack}`);
    if (app?.process.exitCode === null && app.process.signalCode === null) {
      try { capture(`${id}-failure`); } catch (captureError) { console.error(captureError.message); }
      try { await fs.writeFile(path.join(evidence, `${id}-failure-uia.json`), JSON.stringify(tree(), null, 2)); } catch (treeError) { console.error(treeError.message); }
    }
  } finally {
    for (const child of processes) {
      if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill();
      await child.done.catch(() => {});
    }
    await fs.writeFile(path.join(evidence, 'results.json'), JSON.stringify(report, null, 2) + '\n');
  }
}

await scenario('mixed', '混合稿保存、正式版 HTML/PDF 落盘及浅深色原生窗口', async ({ workspace, start, close, find, invoke, value, ui, capture, save }) => {
  const name = '混合 验收.markdown';
  const input = path.join(workspace, name);
  const assets = path.join(workspace, '素材');
  await fs.mkdir(assets);
  const picture = await fs.readFile(new URL('../assets/inkstone.png', import.meta.url));
  await Promise.all([fs.writeFile(input, mixed), fs.writeFile(path.join(assets, '图 像.png'), picture)]);
  await start(input);
  find('文稿编辑器');
  const nativeMenus = JSON.parse(ui('native-menu'));
  assert.equal(nativeMenus.length, 7);
  await fs.writeFile(path.join(evidence, 'native-menu.json'), JSON.stringify(nativeMenus, null, 2));
  ui('toggle', { name: '源码' });
  ui('edit', { name: source, before: '第一段待校', after: '第一段已校对' });
  await save(input, sha(editedMixed));
  await close();
  await start(input);
  assert.match(value(source).text, /第一段已校对，含纸面字体与中文标点。/);
  ui('toggle', { name: '排版' });
  find('第一段已校对，含纸面字体与中文标点。');

  const screenshots = [capture('mixed-paper')];
  invoke('切换深色主题');
  find('切换浅色主题');
  screenshots.push(capture('mixed-night'));
  invoke('切换浅色主题');
  find('切换深色主题');
  for (const screenshot of screenshots) {
    const png = await fs.readFile(screenshot.path);
    assert.equal(png.readUInt32BE(16), screenshot.width);
    assert.equal(png.readUInt32BE(20), screenshot.height);
  }
  assert.notEqual(sha(await fs.readFile(screenshots[0].path)), sha(await fs.readFile(screenshots[1].path)));

  const outputs = {};
  for (const kind of ['HTML', 'PDF']) {
    const destination = path.join(workspace, `实际 导出.${kind.toLowerCase()}`);
    ui('export', { name: `导出为 ${kind}`, menu: '导出文稿', ready: saved });
    ui('select-file', { name: `导出 ${kind}`, path: destination });
    const data = await until(() => fs.readFile(destination).catch(error => { if (error.code !== 'ENOENT') throw error; }), `${kind} 未落盘`, 100000);
    outputs[kind] = { bytes: data.length, sha256: sha(data), file: path.join(evidence, `mixed.${kind.toLowerCase()}`) };
    await fs.writeFile(outputs[kind].file, data);
  }
  const html = await fs.readFile(outputs.HTML.file, 'utf8');
  assert.equal((html.match(/class="katex"/g) || []).length, 2);
  assert.match(html, /<mtable[\s>]/);
  assert.match(html, /data:font\/woff2;base64,/);
  assert.match(html, /<table[\s>]/);
  assert.match(html, /单价 \$100，转义 \$20，代码中的 <code>\$30\$<\/code>/);
  assert.doesNotMatch(html, /<script[\s>]|inkstone-format-error-message[^{}]*role=/);
  assert.match(html, /<span class="hljs-keyword">const<\/span>/);
  assert.match(html, /<span class="hljs-string">"offline-text"<\/span>/);
  assert.match(html, /<code class="language-unknown-inkstone-language">&lt;plain-source&gt; &amp; still literal<\/code>/);
  const svg = Buffer.from(html.match(/data:image\/svg\+xml;base64,([\w+/=]+)/)[1], 'base64').toString('utf8');
  assert.match(svg, /中文流程起点/);
  assert.match(svg, /中文流程终点/);
  assert.match(svg, /<path[^>]+d="[^"]+"/);
  assert.equal(html.match(/data:image\/png;base64,([\w+/=]+)/)[1], picture.toString('base64'));
  await fs.writeFile(path.join(evidence, 'mixed-flowchart.svg'), svg);
  const pdf = outputs.PDF.file;
  const info = execute('pdfinfo', [pdf]);
  const text = execute('pdftotext', ['-layout', '-enc', 'UTF-8', pdf, '-']);
  assert.match(info, /^Page size:\s+.*\(A4\)/m);
  assert.match(info, /^JavaScript:\s+no/m);
  for (const witness of ['中文混合验收', '第一段已校对', '表格数据', '中文流程起点', '中文流程终点', '末段需要完整输出']) assert.ok(text.includes(witness), `实际 PDF 缺少「${witness}」`);
  assert.match(text.replace(/\s/g, ''), /x2\+7/);
  assert.match(text.replace(/\s/g, ''), /12\(\)34/);
  assert.match(text, /const\s+exportInkstone\s*=\s*"offline-text";/);
  assert.match(text.replace(/\s+/g, ' '), /<plain-source> & still literal/);
  const pdfColors = await pdfSyntaxColors(pdf);
  await Promise.all([
    fs.writeFile(path.join(evidence, 'mixed-pdfinfo.txt'), info + '\n'),
    fs.writeFile(path.join(evidence, 'mixed-pdftotext.txt'), text + '\n'),
    fs.writeFile(path.join(evidence, 'mixed-pdfimages.txt'), execute('pdfimages', ['-list', pdf]) + '\n'),
  ]);
  execute('pdftoppm', ['-scale-to', '1200', '-png', pdf, path.join(evidence, 'mixed-pdf')]);
  const browserPath = process.env.INKSTONE_TEST_BROWSER;
  const browser = await chromium.launch({
    ...(browserPath ? { executablePath: browserPath } : { channel: 'msedge' }),
    headless: true, args: ['--disable-background-networking', '--disable-extensions'],
  });
  try {
    const context = await browser.newContext({ offline: true, viewport: { width: 1100, height: 900 } });
    const page = await context.newPage();
    const remote = [];
    page.on('request', request => { if (/^https?:/.test(request.url())) remote.push(request.url()); });
    await page.goto(pathToFileURL(outputs.HTML.file).href);
    const images = await page.locator('article img').evaluateAll(async nodes => {
      await Promise.all(nodes.map(node => node.decode()));
      await document.fonts.ready;
      return nodes.map(node => [node.naturalWidth, node.naturalHeight]);
    });
    assert.equal(images.length, 2);
    assert.ok(images.every(([width, height]) => width > 0 && height > 0));
    const offlineCode = page.locator('pre > code.inkstone-highlight');
    assert.equal(await offlineCode.textContent(), 'const exportInkstone = "offline-text";');
    assert.equal(await offlineCode.locator('.hljs-keyword').evaluate(node => getComputedStyle(node).color), 'rgb(103, 54, 133)');
    assert.equal(await offlineCode.locator('.hljs-string').evaluate(node => getComputedStyle(node).color), 'rgb(53, 99, 71)');
    assert.deepEqual(remote, []);
    await page.screenshot({ path: path.join(evidence, 'mixed-html-offline.png'), fullPage: true });
  } finally { await browser.close(); }
  assert.equal(await fs.readFile(input, 'utf8'), editedMixed);
  await close();
  return { originalSha256: sha(mixed), savedSha256: sha(editedMixed), screenshots, outputs, pdfColors, nativeMenuCount: nativeMenus.length, pdfPageSize: info.match(/^Page size:\s+(.+)$/m)[1], pdfPages: Number(info.match(/^Pages:\s+(\d+)/m)[1]) };
});

await scenario('errors', '公式和 Mermaid 局部报错、源码修复及后续段落', async ({ workspace, start, close, find, treeHas, ui, capture, save }) => {
  const input = path.join(workspace, '无效 语法.md');
  await fs.writeFile(input, invalidFormats);
  await start(input);
  await treeHas('公式错误提示未出现', /公式无法渲染/);
  await treeHas('Mermaid 错误提示未出现', /图表无法渲染/);
  find('格式错误之外的段落可以继续编辑。');
  const before = capture('format-errors');
  ui('toggle', { name: '源码' });
  const expected = invalidFormats.replace(badMath, 'x^2+7').replace(badDiagram, fixedDiagram).replace('继续编辑', '继续保存');
  const patch = path.join(workspace, '格式修复输入.txt');
  await fs.writeFile(patch, expected);
  ui('set-value', { name: source, path: patch });
  await save(input, sha(expected));
  ui('toggle', { name: '排版' });
  await treeHas('修复后的 Mermaid 图形未出现', /^Mermaid 图表/);
  find('格式错误之外的段落可以继续保存。');
  const after = capture('format-repaired');
  await close();
  return { before, after, savedSha256: sha(expected) };
});

await scenario('diagram', '独立 .mmd 与 .mermaid 的打开、保存和离线 ELK 导出', async ({ workspace, start, activate, close, named, find, treeHas, invoke, ui, capture, save }) => {
  const startFile = path.join(workspace, '入口.md');
  const broken = path.join(workspace, '独立 流程.mmd');
  const sequence = path.join(workspace, '独立 时序.mermaid');
  const elk = path.join(workspace, '独立 ELK.mermaid');
  const expected = fixedDiagram + '\n';
  const sequencedText = 'sequenceDiagram\n  读者->>编辑器: 打开文稿\n';
  const chain = Array.from({ length: 18 }, (_, index) => `  N${index} --> N${index + 1}`).join('\n');
  const elkText = `flowchart-elk TD\n  N0[离线起点]\n  N18[离线终点]\n${chain}\n`;
  await Promise.all([fs.writeFile(startFile, '# 独立图表文件入口\n'), fs.writeFile(broken, badDiagram + '\n'), fs.writeFile(sequence, sequencedText), fs.writeFile(elk, elkText)]);
  await start(startFile);
  invoke('打开');
  ui('select-file', { name: '打开文稿', path: broken });
  await named(path.basename(broken));
  await treeHas('独立图表错误提示未找到', /图表无法渲染/);
  ui('edit', { name: '纯文本编辑器', before: badDiagram, after: fixedDiagram });
  await save(broken, sha(expected));
  await treeHas('独立流程图预览未修复', /^Mermaid 图表/);
  const flow = capture('standalone-flowchart');
  await activate([path.basename(sequence)]);
  await named(path.basename(sequence));
  find('纯文本编辑器');
  await treeHas('独立时序图预览未出现', /^Mermaid 图表/);
  assert.equal(await fs.readFile(sequence, 'utf8'), sequencedText);
  const timing = capture('standalone-sequence');
  await activate([path.basename(elk)]);
  await named(path.basename(elk));
  await treeHas('独立 ELK 图未出现', /^Mermaid 图表/);
  const elkPreview = capture('standalone-elk');
  const exports = {};
  for (const kind of ['HTML', 'PDF']) {
    const destination = path.join(workspace, `独立 ELK.${kind.toLowerCase()}`);
    ui('export', { name: `导出为 ${kind}`, menu: '导出文稿', ready: saved });
    ui('select-file', { name: `导出 ${kind}`, path: destination });
    const data = await until(() => fs.readFile(destination).catch(error => { if (error.code !== 'ENOENT') throw error; }), `独立 ELK ${kind} 未落盘`, 100000);
    const file = path.join(evidence, `standalone-elk.${kind.toLowerCase()}`);
    await fs.writeFile(file, data);
    exports[kind] = { file, bytes: data.length, sha256: sha(data) };
  }
  const html = await fs.readFile(exports.HTML.file, 'utf8');
  const svgData = html.match(/data:image\/svg\+xml;base64,([\w+/=]+)/)?.[1];
  assert.ok(svgData, '独立 ELK HTML 缺少嵌入的 SVG');
  const svg = Buffer.from(svgData, 'base64').toString('utf8');
  const pdfText = execute('pdftotext', ['-layout', '-enc', 'UTF-8', exports.PDF.file, '-']);
  for (const label of ['离线起点', '离线终点']) {
    assert.ok(svg.includes(label), `独立 ELK SVG 缺少「${label}」`);
    assert.ok(pdfText.includes(label), `独立 ELK PDF 缺少「${label}」`);
  }
  assert.ok(Number(svg.match(/viewBox="[\d. -]+ ([\d.]+)"/)?.[1]) > 980, 'ELK 验收图应超过 A4 可打印高度');
  assert.ok(pdfText.split('\f').some(page => page.includes('离线起点') && page.includes('离线终点')), '高图两端标签应在同一打印页');
  assert.equal(await fs.readFile(elk, 'utf8'), elkText);
  await close();
  return { flow, timing, elk: elkPreview, exports, savedSha256: sha(expected) };
});

await scenario('xmind', '现代双画布、备注与省略项、导入和异常容器', async ({ workspace, start, activate, close, named, find, treeHas, invoke, capture }) => {
  const files = await xmindFixtures(workspace);
  const hashes = async () => Object.fromEntries(await Promise.all(Object.entries(files).map(async ([kind, file]) => [kind, sha(await fs.readFile(file))])));
  const original = await hashes();
  await start(files.modern);
  for (const name of ['产品画布', '纯文本备注', '附属议题']) find(name);
  await treeHas('图片、附件、关系线省略提示未找到', /1 个资源文件.*1 张图片.*1 条关系线.*1 项富文本备注/);
  const preview = capture('xmind-preview');
  invoke('导入 Markdown');
  invoke('导入');
  const markdown = path.basename(files.modern, '.xmind') + '.md';
  await named(markdown);
  const imported = await fs.readFile(path.join(workspace, markdown), 'utf8');
  for (const text of ['# 产品画布', '## 中文主题（验收标签）', '纯文本备注', '附属议题', '**浮动主题** 自由议题', '# 第二画布', '第二个主题']) assert.ok(imported.includes(text), text);
  assert.doesNotMatch(imported, /xap:|富文本备注/);
  await fs.writeFile(path.join(evidence, 'xmind-imported.md'), imported);
  const errors = [];
  for (const [file, expected] of [[files.legacy, /旧版 content\.xml/], [files.jsonError, /content\.json 损坏/], [files.broken, /容器.*损坏/]]) {
    await activate([path.basename(file)]);
    await named(path.basename(file));
    errors.push((await treeHas('XMind 错误提示未找到', expected)).name);
  }
  assert.deepEqual(await hashes(), original);
  await close();
  return { sourceSha256: original, importedSha256: sha(imported), errors, preview };
});

await scenario('txt', '52,428,800 字节中文 TXT 分段打开、尾章保存与重开', async ({ workspace, start, activate, close, named, ui, find, invoke, value, treeHas, capture, save }) => {
  const short = path.join(workspace, '短文本.txt');
  const file = path.join(workspace, '50 MiB 中文 小说.txt');
  const tooLarge = path.join(workspace, '超限 中文.txt');
  const bytes = largeChineseBytes();
  const expected = largeChineseBytes(txtNew);
  assert.equal(bytes.length, textLimit);
  assert.equal(expected.length, textLimit);
  assert.ok(bytes.toString('utf8').length > 1048576);
  await Promise.all([fs.writeFile(short, '短文\n'), fs.writeFile(file, bytes), fs.writeFile(tooLarge, '超限\n')]);
  await fs.truncate(tooLarge, textLimit + 1);
  await start(file);
  const initial = value('纯文本编辑器');
  assert.match(initial.text, /^第1章 河岸\r?\n/);
  assert.equal(initial.readOnly, false);
  await treeHas('未显示首段 60,000 个 UTF-16 码元', /^1–60,000 \/ \d[\d,]* 字符$/);
  ui('toggle', { name: '阅读' });
  find('TXT 阅读区');
  assert.equal(value('TXT 阅读区').readOnly, true);
  const reader = capture('txt-50mib-reader');
  ui('toggle', { name: '编辑' });
  invoke('末尾');
  const patch = path.join(workspace, '长稿末句输入.txt');
  const search = async text => {
    await fs.writeFile(patch, text);
    ui('toggle', { name: '查找与替换 · Ctrl+F' });
    ui('set-value', { name: '查找内容', path: patch });
    await treeHas(`长 TXT 没有唯一匹配：${text}`, /^1 \/ 1$/);
  };
  await search(txtOld);
  invoke('展开替换');
  await fs.writeFile(patch, txtNew);
  ui('set-value', { name: '替换为', path: patch });
  invoke('替换');
  invoke('关闭查找 · Esc');
  await save(file, sha(expected), 120000);
  await activate([path.basename(short)]);
  await named(path.basename(short));
  await activate([path.basename(file)]);
  await named(path.basename(file));
  await search(txtNew);
  invoke('关闭查找 · Esc');
  await activate([path.basename(tooLarge)]);
  const rejected = await treeHas('超过 50 MiB 的 TXT 未显示拒绝提示', /支持 50 MiB 以内的文本文件/);
  assert.equal((await fs.stat(tooLarge)).size, textLimit + 1);
  assert.equal((await fs.stat(file)).size, textLimit);
  assert.equal(sha(await fs.readFile(file)), sha(expected));
  await close();
  return { bytes: expected.length, visibleSegmentUnits: 60000, accessiblePrefixUnits: initial.text.length, inputSha256: sha(bytes), savedSha256: sha(expected), reader, rejected: rejected.name };
});

await scenario('queue', '正式实例队列、真实确认框与草稿外部冲突', async ({ base, workspace, profile, start, activate, close, named, find, invoke, value, treeHas, ui, capture, save }) => {
  const external = path.join(base, '外部 文稿');
  await fs.mkdir(external);
  const first = path.join(workspace, '起始 文稿.md');
  const next = path.join(external, '第二 文稿.mdown');
  const last = path.join(external, '第三 文稿.mkd');
  const before = '# 起始文稿\n\n先前内容。\n';
  const local = before.replace('先前', '本地草稿');
  const rewritten = before.replace('先前', '外部改写');
  await Promise.all([fs.writeFile(first, before), fs.writeFile(next, '# 第二文稿\n'), fs.writeFile(last, '# 第三文稿\n')]);
  await start(first);
  ui('native-menu', { menuPath: ['文件(F)', '偏好设置…'] });
  find('偏好设置');
  await activate([path.basename(next), '没有 此稿.md', pathToFileURL(last).href], external);
  find('偏好设置');
  invoke('关闭偏好设置');
  await named(path.basename(last));
  await activate([path.basename(first)], workspace);
  await named(path.basename(first));
  ui('toggle', { name: '源码' });
  ui('edit', { name: source, before: '先前', after: '本地草稿' });
  await activate([path.basename(first).toUpperCase()]);
  assert.match(value(source).text, /本地草稿内容/);
  await activate([path.basename(next)], external);
  ui('cancel-dialog', { name: '保存修改' });
  assert.match(value(source).text, /本地草稿内容/);
  assert.equal(await fs.readFile(first, 'utf8'), before);
  const draft = await until(async () => {
    const directory = path.join(profile, 'drafts');
    const entries = await fs.readdir(directory).catch(() => []);
    if (entries.length !== 1) return;
    const record = await fs.readFile(path.join(directory, entries[0]), 'utf8').then(JSON.parse);
    if (record.markdown === local && record.baseRevision === sha(before)) return record;
  }, '未保存文稿没有记录原始草稿基线');
  await fs.writeFile(first, rewritten);
  invoke('保存');
  const conflict = (await treeHas('外部改写后保存未报告冲突', /外部修改/)).name;
  assert.equal(await fs.readFile(first, 'utf8'), rewritten);
  assert.match(value(source).text, /本地草稿内容/);
  const screenshot = capture('draft-conflict');
  return { baseRevision: draft.baseRevision, diskSha256: sha(rewritten), localSha256: sha(local), conflict, screenshot };
});

await scenario('print', '正式 Windows 打印对话框打开后取消', async ({ workspace, start, close, find, ui, pid }) => {
  const filename = path.join(workspace, '打印取消.md');
  const text = '# 打印取消验收\n\n中文公式 $x^2+1$。\n';
  await fs.writeFile(filename, text);
  await start(filename);
  find('文稿编辑器');
  find(saved);
  ui('native-menu', { menuPath: ['文件(F)', '打印…'] });
  const dialog = JSON.parse(ui('cancel-dialog', { name: '打印', alternateName: 'Print', requireOwner: true }));
  if (dialog.executed === false) throw new Unavailable(dialog.reason);
  assert.equal(dialog.processId, pid());
  assert.equal(dialog.cancelled, true);
  assert.ok(dialog.owner > 0);
  find(saved);
  assert.equal(await fs.readFile(filename, 'utf8'), text);
  await close();
  return { dialog, originalSha256: sha(text) };
});

await scenario('mode', '写入 Markdown 源码并在原窗口切回排版', async ({ workspace, start, close, find, ui, treeHas, capture, save }) => {
  const file = path.join(workspace, '排版切换复现.md');
  const patch = path.join(workspace, '排版切换输入.txt');
  const original = '\ufeff# 桌面切换\r\n';
  const additions = '\n## 第一节\n\nalpha **needle** alpha needle\n\n- [ ] 待完成\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n~~~  JavaScript title="桌面"  \nconst count = 1;\n~~~\n\n```unknown-inkstone-language\n<different> & raw\n```\n';
  const edited = original + additions.replaceAll('\n', '\r\n');
  await Promise.all([fs.writeFile(file, original), fs.writeFile(patch, edited)]);
  await start(file);
  find('文稿编辑器');
  ui('toggle', { name: '源码' });
  ui('set-value', { name: source, path: patch });
  await save(file, sha(edited));
  ui('select-end', { name: source });
  await fs.copyFile(file, path.join(evidence, 'mode-saved.md'));
  ui('toggle', { name: '排版' });
  await treeHas('源码切回排版后没有文稿编辑器或任务列表', /^文稿编辑器$/);
  find('待完成');
  const screenshot = capture('mode-after-edit');
  assert.equal(await fs.readFile(file, 'utf8'), edited);
  await close();
  return { screenshot, savedSha256: sha(edited) };
});

assert.ok(report.checks.length);
if (report.checks.some(check => !check.passed)) process.exitCode = 1;
