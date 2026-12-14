// Repeatable Windows startup timing and first-frame capture for Inkstone.
// Usage:
//   node tests/tauri-startup-performance.mjs <Inkstone.exe> [--label baseline] [--runs 5] [--flicker-runs 2]
// The harness only starts processes it created, every scenario has its own
// profile/workspace under the system temporary directory, and it never touches
// the normal %LOCALAPPDATA% profile or the caller's workspace.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

assert.equal(process.platform, 'win32', 'Startup performance harness requires Windows.');
const executableArgument = process.argv[2];
assert.ok(executableArgument, 'Usage: node tests/tauri-startup-performance.mjs <Inkstone.exe> [--label name]');
const executable = await fs.realpath(executableArgument);
const here = path.dirname(fileURLToPath(import.meta.url));
const probeScript = path.join(here, '..', 'src-tauri', 'tests', 'startup-probe.ps1');

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
const label = option('label', path.basename(executable, '.exe'));
const runs = Number(option('runs', '5'));
const flickerRuns = Number(option('flicker-runs', '2'));
const only = new Set(option('only', '').split(',').map(name => name.trim()).filter(Boolean));
const skipWarmup = process.argv.includes('--skip-warmup');
const selected = name => !only.size || only.has(name);
assert.ok(Number.isInteger(runs) && runs > 0 && Number.isInteger(flickerRuns) && flickerRuns > 0);

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const output = path.resolve(option('output', path.join(here, '..', 'test-results', `startup-${label}-${stamp}`)));
await fs.mkdir(output, { recursive: true });
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-startup-perf-'));
const smallWorkspace = path.join(temporary, '小工作区');
const largeWorkspace = path.join(temporary, '大工作区');
await fs.mkdir(smallWorkspace, { recursive: true });
await fs.mkdir(largeWorkspace, { recursive: true });
const markdown = '# 启动性能样本\n\n' + '墨页把文字留在本地，也把等待留在启动路径上。\n\n'.repeat(24);
const plain = '启动性能样本\r\n\r\n' + '这是一段用于启动性能测试的小型纯文本文稿。\r\n'.repeat(24);
const mdPath = path.join(smallWorkspace, '小文稿.md');
const txtPath = path.join(smallWorkspace, '小文稿.txt');
await fs.writeFile(mdPath, markdown, 'utf8');
await fs.writeFile(txtPath, plain, 'utf8');
for (const name of ['第二篇.md', '第三篇.md', '第四篇.md', '第五篇.md']) {
  await fs.writeFile(path.join(smallWorkspace, name), `# ${name}\n\n小样本。\n`, 'utf8');
}

// A directory large enough to exercise the recursive tree scan (2,000+ files)
// while staying below the host's 3,000-item listing cap.
if (selected('large-warm-open') || selected('large-warm-restore')) {
console.log(`准备大目录：${largeWorkspace}`);
for (let directory = 0; directory < 40; directory++) {
  const folder = path.join(largeWorkspace, `资料 ${String(directory + 1).padStart(2, '0')}`);
  await fs.mkdir(folder, { recursive: true });
  await Promise.all(Array.from({ length: 50 }, (_, file) =>
    fs.writeFile(path.join(folder, `条目 ${String(file + 1).padStart(2, '0')}.md`), `# 条目\n\n${directory}/${file}\n`, 'utf8')));
}
await fs.writeFile(path.join(largeWorkspace, '小文稿.md'), markdown, 'utf8');
await fs.writeFile(path.join(largeWorkspace, '第二篇.md'), '# 第二篇\n\n大目录中的第二篇。\n', 'utf8');
}

const baseEnvironment = { ...process.env, INKSTONE_WORKSPACE: '' };
delete baseEnvironment.INKSTONE_LEGACY_SNAPSHOT;
delete baseEnvironment.INKSTONE_QA_ROOT;
delete baseEnvironment.INKSTONE_QA_PORT;
for (const key of ['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER', 'WEBVIEW2_USER_DATA_FOLDER', 'WEBVIEW2_BROWSER_EXECUTABLE_FOLDER', 'WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER']) {
  delete baseEnvironment[key];
}

function environmentFor(profile, workspace) {
  return { ...baseEnvironment, INKSTONE_USER_DATA: profile, INKSTONE_WORKSPACE: workspace };
}

function readLines(stream, onLine) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (line) onLine(line);
    }
  });
}

function createProbe({ title, timeout = 20000, settle = 250, capture = false, logDir = '', noClose = false, closeOnly = false, noInput = false }) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', probeScript,
    '-Title', title, '-TimeoutMs', String(timeout), '-SettleMs', String(settle)];
  if (capture) args.push('-Capture');
  if (logDir) args.push('-LogDir', logDir);
  if (noClose) args.push('-NoClose');
  if (noInput) args.push('-NoInput');
  if (closeOnly) args.push('-CloseOnly');
  const child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const events = [];
  const waiters = [];
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  readLines(child.stdout, line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    events.push(event);
    for (const waiter of waiters.splice(0)) waiter();
  });
  let exited = false;
  const exitedPromise = once(child, 'exit').then(([code, signal]) => {
    exited = true;
    for (const waiter of waiters.splice(0)) waiter();
    return { code, signal, stderr };
  });
  async function waitFor(predicate, message, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    do {
      const found = events.find(predicate);
      if (found) return found;
      if (exited) break;
      await Promise.race([new Promise(resolve => waiters.push(resolve)), delay(50, null, { ref: false })]);
    } while (Date.now() < deadline);
    throw new Error(`${message}${stderr ? `：${stderr}` : ''}`);
  }
  return { child, events, waitFor, exitedPromise, get stderr() { return stderr; } };
}

async function waitExit(child, timeout) {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return Promise.race([once(child, 'exit').then(() => true), delay(timeout, false, { ref: false })]);
}

function forceKill(pid) {
  spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
}

async function startApp(profile, workspace, args) {
  const child = spawn(executable, args, {
    cwd: workspace,
    env: environmentFor(profile, workspace),
    windowsHide: true,
    stdio: 'ignore',
  });
  child.on('error', () => {});
  return child;
}

async function closeApp(pid) {
  const probe = createProbe({ closeOnly: true, title: '', timeout: 5000, settle: 0 });
  await probe.waitFor(event => event.event === 'ready', '关闭探针未就绪', 15000);
  probe.child.stdin.write(`${pid}\n`);
  await probe.exitedPromise;
  const child = { pid, exitCode: null, signalCode: null };
  // The caller owns the real ChildProcess; closeApp is only used when no handle is available.
  return child;
}

function revealedTime(title, visible) {
  const values = [title, visible].filter(value => Number.isFinite(value));
  return values.length ? Math.max(...values) : null;
}

function summarize(values) {
  const present = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  if (!present.length) return { count: 0 };
  const pick = fraction => present[Math.min(present.length - 1, Math.ceil(present.length * fraction) - 1)];
  return {
    count: present.length,
    min: present[0],
    median: pick(0.5),
    p95: pick(0.95),
    max: present[present.length - 1],
    values: present,
  };
}

async function measure({ name, profile, workspace, args, title, capture = false, logDir = '', settle = 250, timeout = 20000, noInput = false }) {
  await fs.mkdir(profile, { recursive: true });
  const probe = createProbe({ title, timeout, settle, capture, logDir, noInput });
  await probe.waitFor(event => event.event === 'ready', `${name} 探针未就绪`, 15000);
  const startedAt = Date.now();
  const child = await startApp(profile, workspace, args);
  probe.child.stdin.write(`${child.pid}\n`);
  const exitPromise = once(child, 'exit');
  void exitPromise.catch(() => {});
  const result = await probe.exitedPromise;
  let closed = await waitExit(child, 12000);
  if (!closed) {
    forceKill(child.pid);
    closed = await waitExit(child, 5000);
  }
  const byName = Object.fromEntries(probe.events.map(event => [event.event, event]));
  const delta = event => event && Number.isFinite(event.t) ? event.t - startedAt : null;
  return {
    name,
    startedAt,
    exitCode: result.code,
    timedOut: !byName.title,
    stderr: result.stderr,
    childExit: closed,
    events: probe.events,
    deltas: {
      window: delta(byName.window),
      visible: delta(byName.visible),
      title: delta(byName.title),
      revealed: revealedTime(delta(byName.title), delta(byName.visible)),
      editor: delta(byName.editor),
      status: delta(byName.status),
      focus: delta(byName.focus),
      input: byName.input?.dirty === false ? null : delta(byName.input),
    },
    title: byName.title?.title ?? null,
    bounds: byName.visible?.bounds ?? null,
    captureDir: logDir || null,
  };
}

async function measureSecondOpen({ name, profile, workspace, firstFile, firstTitle, secondFile, secondTitle }) {
  await fs.mkdir(profile, { recursive: true });
  const firstProbe = createProbe({ title: firstTitle, timeout: 25000, settle: 100, noClose: true, noInput: true });
  await firstProbe.waitFor(event => event.event === 'ready', '首实例探针未就绪', 15000);
  const app = await startApp(profile, workspace, [firstFile]);
  firstProbe.child.stdin.write(`${app.pid}
`);
  await firstProbe.waitFor(event => event.event === 'status' || event.event === 'visible', '首实例未就绪', 25000);
  await firstProbe.exitedPromise;
  const secondProbe = createProbe({ title: secondTitle, timeout: 20000, settle: 50, noClose: true, noInput: true });
  await secondProbe.waitFor(event => event.event === 'ready', '第二实例探针未就绪', 15000);
  const startedAt = Date.now();
  const second = spawn(executable, [secondFile], {
    cwd: workspace,
    env: environmentFor(profile, workspace),
    windowsHide: true,
    stdio: 'ignore',
  });
  second.on('error', () => {});
  const secondExit = once(second, 'exit');
  void secondExit.catch(() => {});
  secondProbe.child.stdin.write(`${app.pid}
`);
  const titleEvent = await secondProbe.waitFor(event => event.event === 'title', '运行中二次打开未切换文稿', 20000);
  const delta = titleEvent.t - startedAt;
  await secondProbe.exitedPromise;
  await Promise.race([secondExit, delay(10000, null, { ref: false })]);
  if (second.exitCode === null && second.signalCode === null) forceKill(second.pid);
  const closeProbe = createProbe({ closeOnly: true, title: '', timeout: 5000, settle: 0 });
  await closeProbe.waitFor(event => event.event === 'ready', '关闭探针未就绪', 15000);
  closeProbe.child.stdin.write(`${app.pid}
`);
  await closeProbe.exitedPromise;
  if (!await waitExit(app, 12000)) {
    forceKill(app.pid);
    await waitExit(app, 5000);
  }
  return {
    name,
    events: [{ event: 'title', t: titleEvent.t, title: titleEvent.title }],
    deltas: {
      window: null,
      visible: null,
      title: delta,
      revealed: delta,
      editor: null,
      status: null,
      focus: null,
      input: null,
    },
    title: titleEvent.title,
    bounds: null,
    captureDir: null,
    exitCode: second.exitCode,
    childExit: app.exitCode === 0,
    timedOut: false,
    stderr: '',
  };
}

async function ensureWarmProfile(profile, workspace, file, title) {
  await fs.mkdir(profile, { recursive: true });
  const probe = createProbe({ title, timeout: 20000, settle: 250 });
  await probe.waitFor(event => event.event === 'ready', '预热探针未就绪', 15000);
  const child = await startApp(profile, workspace, [file]);
  probe.child.stdin.write(`${child.pid}\n`);
  await probe.exitedPromise;
  if (!await waitExit(child, 12000)) {
    forceKill(child.pid);
    await waitExit(child, 5000);
  }
  assert.equal(child.exitCode, 0, '预热启动未正常退出');
}

function writePreferences(profile, preferences) {
  return fs.mkdir(profile, { recursive: true }).then(() => fs.writeFile(
    path.join(profile, 'preferences.json'),
    JSON.stringify({ version: 1, preferences, recent: [], lastDocumentPath: null }),
    'utf8',
  ));
}

async function analyzeFrames(directory) {
  const files = (await fs.readdir(directory)).filter(name => name.endsWith('.png')).sort((a, b) => {
    const time = name => Number((name.match(/(\d+)/) || [])[1] || 0);
    return time(a) - time(b);
  });
  if (!files.length) return null;
  const script = `
import json, os, re, sys
from PIL import Image
directory = sys.argv[1]
rows = []
pattern = re.compile(r'^(print|screen)-(visible|document)(?:-([0-9]+))?[.]png$')
for name in os.listdir(directory):
    match = pattern.match(name)
    if not match:
        continue
    with Image.open(os.path.join(directory, name)).convert('RGB') as image:
        image.thumbnail((400, 300))
        pixels = list(image.getdata())
        total = len(pixels)
        mean = tuple(round(sum(pixel[i] for pixel in pixels) / total, 1) for i in range(3))
        white = sum(1 for p in pixels if p[0] > 235 and p[1] > 232 and p[2] > 225) / total
        dark = sum(1 for p in pixels if p[0] < 70 and p[1] < 75 and p[2] < 72) / total
        rows.append({
            'file': name,
            'mechanism': match.group(1),
            'kind': match.group(2),
            'atMs': int(match.group(3)) if match.group(3) else None,
            'mean': mean,
            'nearWhite': round(white, 3),
            'nearDark': round(dark, 3),
        })
rows.sort(key=lambda row: (row['mechanism'], row['kind'] != 'visible', row['atMs'] or 0))
print(json.dumps(rows, ensure_ascii=False))
`;
  const result = spawnSync('python.exe', ['-I', '-c', script, directory], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) return { error: result.stderr || result.stdout };
  return JSON.parse(result.stdout);
}

console.log(`可执行文件：${executable}`);
console.log(`输出目录：${output}`);
console.log(`隔离根目录：${temporary}`);
const scenarios = [];

// Cold starts use a fresh Windows profile and a fresh app profile for each run.
for (const [name, file, title] of [
  ['cold-md', mdPath, '小文稿.md'],
  ['cold-txt', txtPath, '小文稿.txt'],
]) {
  if (!selected(name)) continue;
  const runsForScenario = [];
  for (let run = 1; run <= runs; run++) {
    const profile = path.join(temporary, `${name}-profile-${run}`);
    const result = await measure({ name: `${name}-${run}`, profile, workspace: smallWorkspace, args: [file], title });
    runsForScenario.push(result);
    console.log(`${name} #${run}: window=${result.deltas.window ?? '-'}ms visible=${result.deltas.visible ?? '-'}ms title=${result.deltas.title ?? '-'}ms revealed=${result.deltas.revealed ?? '-'}ms editor=${result.deltas.editor ?? '-'}ms status=${result.deltas.status ?? '-'}ms focus=${result.deltas.focus ?? '-'}ms input=${result.deltas.input ?? '-'}ms`);
  }
  scenarios.push({ name, kind: 'cold', runs: runsForScenario });
}

// A warm profile and a 2,000-file workspace. The first launch only initializes
// the profile; the measured launches restore/open a small file while the large
// tree is scanned.
const warmProfile = path.join(temporary, 'large-warm-profile');
if (!skipWarmup && (selected('large-warm-open') || selected('large-warm-restore'))) await ensureWarmProfile(warmProfile, largeWorkspace, path.join(largeWorkspace, '小文稿.md'), '小文稿.md');
for (const [name, args] of [
  ['large-warm-open', [path.join(largeWorkspace, '小文稿.md')]],
  ['large-warm-restore', []],
]) {
    if (!selected(name)) continue;
  const runsForScenario = [];
  for (let run = 1; run <= runs; run++) {
    const result = await measure({ name: `${name}-${run}`, profile: warmProfile, workspace: largeWorkspace, args, title: '小文稿.md' });
    runsForScenario.push(result);
    console.log(`${name} #${run}: window=${result.deltas.window ?? '-'}ms visible=${result.deltas.visible ?? '-'}ms title=${result.deltas.title ?? '-'}ms revealed=${result.deltas.revealed ?? '-'}ms editor=${result.deltas.editor ?? '-'}ms status=${result.deltas.status ?? '-'}ms focus=${result.deltas.focus ?? '-'}ms input=${result.deltas.input ?? '-'}ms`);
  }
  scenarios.push({ name, kind: 'warm-large', runs: runsForScenario });
}

// A second Explorer activation while the first instance is fully running.
if (selected('second-open')) {
const secondRuns = [];
for (let run = 1; run <= Math.min(runs, 3); run++) {
  const profile = path.join(temporary, `second-open-profile-${run}`);
  const result = await measureSecondOpen({
    name: `second-open-${run}`,
    profile,
    workspace: smallWorkspace,
    firstFile: mdPath,
    firstTitle: '小文稿.md',
    secondFile: path.join(smallWorkspace, '第二篇.md'),
    secondTitle: '第二篇.md',
  });
  secondRuns.push(result);
  console.log(`second-open #${run}: title=${result.deltas.title ?? '-'}ms`);
}
scenarios.push({ name: 'second-open', kind: 'second-instance', runs: secondRuns });
}

// Flicker evidence: capture the first visible window, the next 400ms, and the
// settled document. A light frame before a dark document frame is the flash.
const flicker = [];
const flickerScenarios = [
  ['flicker-light', { theme: 'paper' }],
  ['flicker-dark', { theme: 'night' }],
  ...(process.argv.includes('--flicker-system') ? [['flicker-system', { theme: 'system' }]] : []),
];
for (const [name, preferences] of flickerScenarios) {
  if (!selected(name)) continue;
  for (let run = 1; run <= flickerRuns; run++) {
    const profile = path.join(temporary, `${name}-profile-${run}`);
    await writePreferences(profile, preferences);
    const logDir = path.join(output, `${name}-${run}`);
    const result = await measure({
      name: `${name}-${run}`, profile, workspace: smallWorkspace, args: [mdPath], title: '小文稿.md',
      capture: true, logDir, settle: 700,
    });
    const frames = await analyzeFrames(logDir);
    flicker.push({ name, run, logDir, deltas: result.deltas, frames });
    console.log(`${name} #${run}: window=${result.deltas.window ?? '-'}ms visible=${result.deltas.visible ?? '-'}ms title=${result.deltas.title ?? '-'}ms revealed=${result.deltas.revealed ?? '-'}ms frames=${Array.isArray(frames) ? frames.length : 0}`);
  }
}

const summary = {
  executable,
  sha256: createHash('sha256').update(await fs.readFile(executable)).digest('hex'),
  label,
  startedAt: new Date().toISOString(),
  temporary,
  scenarios: scenarios.map(scenario => ({
    name: scenario.name,
    kind: scenario.kind,
    runs: scenario.runs.map(run => ({
      name: run.name,
      deltas: run.deltas,
      title: run.title,
      bounds: run.bounds,
      exitCode: run.exitCode,
      childExit: run.childExit,
      timedOut: run.timedOut,
      events: run.events,
      stderr: run.stderr ? run.stderr.slice(0, 2000) : '',
    })),
    summary: Object.fromEntries(
      ['window', 'visible', 'title', 'revealed', 'editor', 'status', 'focus', 'input'].map(metric => [metric, summarize(scenario.runs.map(run => run.deltas[metric]))]),
    ),
  })),
  flicker,
  notes: [
    'window = the hidden Tauri Window handle exists for the process.',
    'visible = first visible Tauri Window (Win32 EnumWindows + IsWindowVisible).',
    'title = window title contains the requested document name (set after the document is applied).',
    'editor = UI Automation exposes the editor element.',
    'status = the saved-status element is exposed after the blocking open operation finishes.',
    'revealed = max(title, visible): the first moment the window is visible with the requested document title.',
    'focus = the editor accepted keyboard focus (the editor element was focused).',
    'input = simulated keystroke produced the dirty title marker; null means it was not observed.',
    'Cold scenarios use a fresh profile for every run; large-warm reuses an initialized profile and a 2,000-file workspace.',
    'Flicker captures are saved twice per moment: PrintWindow (print-*) and real desktop CopyFromScreen (screen-*).',
    '`--only name[,name]` filters scenarios; `--skip-warmup` skips the large-profile warmup; `--flicker-system` adds a system-theme capture run.',
  ],
};
await fs.writeFile(path.join(output, 'results.json'), JSON.stringify(summary, null, 2) + '\n');
console.log('\n汇总：');
for (const scenario of summary.scenarios) {
  const row = metric => {
    const value = scenario.summary[metric];
    return value.count ? `${value.median}/${value.p95}` : '-';
  };
  console.log(`${scenario.name}: visible median/p95=${row('visible')}ms, title=${row('title')}ms, editor=${row('editor')}ms, input=${row('input')}ms`);
}
console.log(`结果：${path.join(output, 'results.json')}`);
