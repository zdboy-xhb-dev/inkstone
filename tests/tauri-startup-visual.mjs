// High-precision startup measurement for official Inkstone packages.
//
// This harness intentionally does NOT use HWND visibility, window titles, UI
// Automation names or the Windows busy cursor as "visible feedback". The probe
// starts the official executable, waits for the test window to own the
// foreground, and then samples real desktop pixels only inside that window's
// rectangle. The first changed frame is reported as firstFeedback; the first
// stable, non-empty frame is reported as mainPicture.
//
// Usage:
//   node tests/tauri-startup-visual.mjs <Inkstone.exe> [<Inkstone.exe> ...] \
//     [--runs 5] [--scenarios cold,warm,typing] [--mode launch|shell] \
//     [--window-class "Tauri Window"] [--output test-results/startup-visual-gate] \
//     [--typing|--no-typing] [--evidence|--no-evidence] [--keep-temp] [--strict]
//
// A single executable and --output are enough for a release gate. When two or
// more executables are supplied, run order alternates between them and the JSON
// includes a pairwise median comparison. Cold runs always get a fresh profile;
// warm and typing runs reuse an initialized, isolated profile per executable.
//
// Limitations are written into results.json. In particular, mode=launch starts
// with a Process.Start call and mode=shell starts with ShellExecuteEx on the
// official EXE. Neither measures a physical mouse
// double-click in Explorer; that remains an explicit, separate QA scenario.

import assert from 'node:assert/strict';
import { classifyProbe } from './startup-functional-visual-result.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

assert.equal(process.platform, 'win32', '启动可视测速需要 Windows。');

const here = path.dirname(fileURLToPath(import.meta.url));
const probeScript = path.join(here, '..', 'src-tauri', 'tests', 'startup-visual-probe.ps1');
const sampleNameMd = '启动测速样本.md';
const sampleNameTxt = '启动测速样本.txt';
const sampleMarkdown = '# 启动测速样本\n\n' + '墨页把文字留在本地，也把等待留在启动路径上。\n\n'.repeat(24);
const samplePlainText = '启动测速样本\r\n\r\n' + '这是一段用于启动性能测试的小型纯文本文稿。\r\n'.repeat(24);

function usage() {
  return [
    '用法：node tests/tauri-startup-visual.mjs <Inkstone.exe> [<Inkstone.exe> ...] [选项]',
    '',
    '选项：',
    '  --runs N                 每个场景每个 EXE 的测量次数（默认 5）',
    '  --typing-runs N          真实键入场景的测量次数（默认 min(runs, 3)）',
    '  --scenarios LIST         cold,cold-md,cold-txt,warm,typing 的逗号列表（默认 cold,warm；cold 按 --format 解析）',
    '  --format md|txt          cold 场景打开的文稿格式（默认 md）',
    '  --txt-size-mib N         生成指定 MiB 的 UTF-8 TXT 样本（1–50；用于 cold-txt，可与 --mode shell 组合）',
    '  --theme light|dark       写入隔离 profile 的启动主题（light=paper，dark=night；默认不写，沿用应用默认）',
    '  --mode launch|shell      launch=Process.Start；shell=ShellExecuteEx 官方 EXE（不创建快捷方式，默认 launch）',
    '  --window-class NAME      主窗口优先匹配的原生窗口类（默认 "Tauri Window"；none 表示只按 PID/面积回退）',
    '  --early-window-class NAME 原生早显窗口类（默认 "InkstoneStartupFrame"；none 表示跳过早显阶段）',
    '  --early-wait-ms N        等待早显窗口的上限（默认 5000）',
    '  --output DIR             结果目录（默认 test-results/startup-visual-<时间戳>）',
    '  --settle-ms N            主画面稳定后持续采样的时间（默认 400）',
    '  --timeout-ms N           单次启动总超时（默认 45000）',
    '  --visible-timeout-ms N   等待窗口/首帧的超时（默认 30000）',
    '  --typing / --no-typing   只在自然获焦后实测键入，默认关闭，需 --exclusive-desktop',
    '  --cold-typing            在 cold-md 和 cold-txt 的同次启动里实测键入',
    '  --exclusive-desktop      确认正在独占测试桌面，允许显式启用的全局键入',
    '  --no-assist-foreground   始终只观察自然焦点',
    '  --evidence / --no-evidence 保存已核验区域的 BMP，默认关闭，需 --exclusive-desktop',
    '  --keep-temp              保留临时 profile/workspace',
    '  --strict                 主画面、夹具、自然可写、正常退出或请求的键入与撤销缺证时返回非零',
    '  --dry-run                只校验参数并打印计划，不启动任何 EXE',
    '  --help                   显示本帮助',
    '',
    '发版门禁单 EXE 示例：',
    '  node tests/tauri-startup-visual.mjs release/0.38.2/Inkstone-win32-x64/Inkstone.exe \\',
    '    --output test-results/startup-visual-gate --runs 3 --scenarios cold-md,warm --no-typing',
    '',
    '冷启动 Markdown / TXT / 真实键入分开跑：',
    '  node tests/tauri-startup-visual.mjs <Inkstone.exe> --output test-results/startup-cold-md --runs 3 --scenarios cold --format md --no-typing',
    '  node tests/tauri-startup-visual.mjs <Inkstone.exe> --output test-results/startup-cold-txt --runs 3 --scenarios cold --format txt --no-typing',
    '  node tests/tauri-startup-visual.mjs <Inkstone.exe> --output test-results/startup-typing --runs 2 --scenarios typing --typing --exclusive-desktop',
  ].join('\n');
}

const executableArguments = [];
const options = {
  runs: 5,
  typingRuns: 3,
  scenarios: 'cold,warm',
  format: 'md',
  txtSizeMib: 0,
  theme: '',
  mode: 'launch',
  windowClass: 'Tauri Window',
  earlyWindowClass: 'InkstoneStartupFrame',
  earlyWaitMs: 5000,
  output: '',
  settleMs: 400,
  timeoutMs: 45000,
  visibleTimeoutMs: 30000,
  typing: false,
  exclusiveDesktop: false,
  coldTyping: false,
  assistForeground: false,
  evidence: false,
  keepTemp: false,
  strict: false,
  dryRun: false,
};

const rawArguments = process.argv.slice(2);
for (let index = 0; index < rawArguments.length; index++) {
  const argument = rawArguments[index];
  const value = () => {
    const next = rawArguments[++index];
    if (next === undefined) throw new Error(`${argument} 缺少参数值`);
    return next;
  };
  switch (argument) {
    case '--runs': options.runs = Number(value()); break;
    case '--typing-runs': options.typingRuns = Number(value()); break;
    case '--scenarios': options.scenarios = value(); break;
    case '--format': options.format = value(); break;
    case '--txt-size-mib': {
      options.txtSizeMib = Number(value());
      assert.ok(Number.isInteger(options.txtSizeMib) && options.txtSizeMib >= 1 && options.txtSizeMib <= 50, '--txt-size-mib 必须是 1–50 的整数');
      break;
    }
    case '--theme': options.theme = value(); break;
    case '--mode': options.mode = value(); break;
    case '--window-class': {
      const provided = value();
      options.windowClass = provided === 'none' ? '' : provided;
      break;
    }
    case '--early-window-class': {
      const provided = value();
      options.earlyWindowClass = provided === 'none' ? '' : provided;
      break;
    }
    case '--early-wait-ms': options.earlyWaitMs = Number(value()); break;
    case '--output': options.output = value(); break;
    case '--settle-ms': options.settleMs = Number(value()); break;
    case '--timeout-ms': options.timeoutMs = Number(value()); break;
    case '--visible-timeout-ms': options.visibleTimeoutMs = Number(value()); break;
    case '--typing': options.typing = true; break;
    case '--no-typing': options.typing = false; break;
    case '--cold-typing': options.coldTyping = true; break;
    case '--assist-foreground': throw new Error('前台辅助已移除。');
    case '--exclusive-desktop': options.exclusiveDesktop = true; break;
    case '--no-assist-foreground': options.assistForeground = false; break;
    case '--evidence': options.evidence = true; break;
    case '--no-evidence': options.evidence = false; break;
    case '--keep-temp': options.keepTemp = true; break;
    case '--strict': options.strict = true; break;
    case '--dry-run': options.dryRun = true; break;
    case '--help': case '-h': console.log(usage()); process.exit(0); break;
    default:
      if (argument.startsWith('--')) throw new Error(`未知参数：${argument}\n\n${usage()}`);
      executableArguments.push(argument);
      break;
  }
}

if (!executableArguments.length) {
  console.error(usage());
  process.exit(2);
}
assert.ok(Number.isInteger(options.runs) && options.runs > 0, '--runs 必须是正整数');
assert.ok(Number.isInteger(options.typingRuns) && options.typingRuns > 0, '--typing-runs 必须是正整数');
assert.ok(Number.isInteger(options.settleMs) && options.settleMs >= 0, '--settle-ms 必须是非负整数');
assert.ok(Number.isInteger(options.timeoutMs) && options.timeoutMs > 0, '--timeout-ms 必须是正整数');
assert.ok(Number.isInteger(options.visibleTimeoutMs) && options.visibleTimeoutMs > 0, '--visible-timeout-ms 必须是正整数');
assert.ok(Number.isInteger(options.earlyWaitMs) && options.earlyWaitMs >= 0, '--early-wait-ms 必须是非负整数');
assert.ok(options.mode === 'launch' || options.mode === 'shell', '--mode 只能是 launch 或 shell');
assert.ok(options.format === 'md' || options.format === 'txt', '--format 只能是 md 或 txt');
assert.ok(Number.isInteger(options.txtSizeMib) && options.txtSizeMib >= 0 && options.txtSizeMib <= 50, '--txt-size-mib 必须是 1–50 的整数');
assert.ok(options.theme === '' || options.theme === 'light' || options.theme === 'dark', '--theme 只能是 light 或 dark');

const requestedScenarios = options.scenarios.split(',').map(name => name.trim()).filter(Boolean);
assert.ok(!options.evidence || options.exclusiveDesktop, '保存截图需要 --evidence --exclusive-desktop 及独占测试桌面。');
if (options.typing || options.coldTyping || requestedScenarios.includes('typing')) {
  assert.ok(options.exclusiveDesktop && options.typing, '实测全局键入需要 --typing --exclusive-desktop 及独占测试桌面。');
  if (!rawArguments.includes('--scenarios') && !options.coldTyping) requestedScenarios.push('typing');
}
const knownScenarios = new Set(['cold', 'cold-md', 'cold-txt', 'warm', 'typing']);
for (const name of requestedScenarios) assert.ok(knownScenarios.has(name), `未知场景：${name}`);
const expandedScenarios = new Set();
for (const name of requestedScenarios) {
  expandedScenarios.add(name === 'cold' ? `cold-${options.format}` : name);
}
const scenarioOrder = ['cold-md', 'cold-txt', 'warm', 'typing'].filter(name => expandedScenarios.has(name));
assert.ok(scenarioOrder.length, '至少需要一个有效场景');

await fs.access(probeScript).catch(() => {
  throw new Error(`找不到探针脚本：${probeScript}`);
});

const executables = [];
for (const argument of executableArguments) {
  const resolved = await fs.realpath(argument);
  const stat = await fs.stat(resolved);
  assert.ok(stat.isFile(), `不是文件：${resolved}`);
  assert.equal(path.extname(resolved).toLowerCase(), '.exe', `需要 .exe：${resolved}`);
  const sha256 = createHash('sha256').update(await fs.readFile(resolved)).digest('hex');
  executables.push({
    path: resolved,
    sha256,
    image: path.basename(resolved),
    label: path.basename(resolved, path.extname(resolved)),
  });
}
const usedLabels = new Map();
for (const [index, executable] of executables.entries()) {
  let label = `${executable.label}-${executable.sha256.slice(0, 6)}`;
  if (usedLabels.has(label)) label = `${label}-${index + 1}`;
  usedLabels.set(label, true);
  executable.label = label;
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-');

if (options.dryRun) {
  console.log('校验通过；未启动任何进程。');
  for (const executable of executables) console.log(`EXE ${executable.label}: ${executable.path}`);
  console.log(`模式：${options.mode}；场景：${scenarioOrder.join(',')}；TXT：${options.txtSizeMib ? `${options.txtSizeMib} MiB` : '小样本'}`);
  let total = 0;
  const plannedWarmups = new Set();
  for (const scenario of scenarioOrder) {
    const count = scenario === 'typing' ? Math.min(options.runs, options.typingRuns) : options.runs;
    let warmups = 0;
    if (scenario === 'warm' || scenario === 'typing') {
      for (const executable of executables) {
        if (plannedWarmups.has(executable.label)) continue;
        plannedWarmups.add(executable.label);
        warmups++;
      }
    }
    total += executables.length * count + warmups;
    console.log(`  ${scenario}: ${executables.length} EXE x ${count} 次 + ${warmups} 次预热`);
  }
  console.log(`预计启动 ${total} 次（含预热）。输出目录：${path.resolve(options.output || path.join(here, '..', 'test-results', `startup-visual-${stamp}`))}`);
  process.exit(0);
}

// The legacy baseline reads the desktop before a target HWND exists. Neither
// --no-evidence nor exclusive access can attribute those pixels to Inkstone.
// Keep argument validation and offline analysis, never create a live run.
if (!options.dryRun) {
  console.error(JSON.stringify({ event: 'not-run', ok: false, probe: 'startup-visual/1',
    reason: 'unattributed-desktop-reference', launched: false }));
  process.exit(2);
}

const output = path.resolve(options.output || path.join(here, '..', 'test-results', `startup-visual-${stamp}`));
await fs.mkdir(output, { recursive: true });
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-startup-visual-'));
const profilesRoot = path.join(temporary, 'profiles');
const workspacesRoot = path.join(temporary, 'workspaces');
const runsRoot = path.join(temporary, 'runs');
await Promise.all([profilesRoot, workspacesRoot, runsRoot].map(directory => fs.mkdir(directory, { recursive: true })));

const workspaceByLabel = new Map();
for (const executable of executables) {
  executable.testPath = path.join(temporary, executable.label, executable.image);
  await fs.mkdir(path.dirname(executable.testPath));
  await fs.copyFile(executable.path, executable.testPath, fs.constants.COPYFILE_EXCL);
  assert.equal(createHash('sha256').update(await fs.readFile(executable.testPath)).digest('hex'), executable.sha256);
  const workspace = path.join(workspacesRoot, executable.label);
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(workspace, sampleNameMd), sampleMarkdown, 'utf8');
  const txtPath = path.join(workspace, sampleNameTxt);
  if (options.txtSizeMib) {
    const size = options.txtSizeMib * 1024 * 1024;
    const line = Buffer.from('Startup benchmark line: readable text for the large document fixture.\r\n', 'utf8');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (let offset = 0; offset < chunk.length; offset += line.length) line.copy(chunk, offset, 0, Math.min(line.length, chunk.length - offset));
    const handle = await fs.open(txtPath, 'w');
    try {
      for (let written = 0; written < size; written += chunk.length) await handle.writeFile(chunk.subarray(0, Math.min(chunk.length, size - written)));
    } finally { await handle.close(); }
  } else await fs.writeFile(txtPath, samplePlainText, 'utf8');
  await fs.writeFile(path.join(workspace, '第二篇.md'), '# 第二篇\n\n启动测速的第二篇样本。\n', 'utf8');
  workspaceByLabel.set(executable.label, workspace);
}

const baseEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(INKSTONE_|WEBVIEW2_)/i.test(key)));

function quoteWindowsArgument(value) {
  if (value == null || value === '') return '""';
  if (!/[\s"]/.test(value)) return value;
  let result = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character === '\\') {
      backslashes++;
    } else if (character === '"') {
      result += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      result += '\\'.repeat(backslashes) + character;
      backslashes = 0;
    }
  }
  return result + '\\'.repeat(backslashes * 2) + '"';
}

function jsonLines(text) {
  const values = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try { values.push(JSON.parse(trimmed)); } catch { /* PowerShell may print a non-JSON diagnostic. */ }
  }
  return values;
}

function runProbe(configPath, environment, timeoutMs) {
  return new Promise(resolve => {
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive',
      '-File', probeScript, '-ConfigPath', configPath,
    ], {
      env: environment,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on('error', error => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr: `${stderr}\n${error.message}`, timedOut });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

function summarize(values) {
  const present = values.filter(value => Number.isFinite(value)).sort((left, right) => left - right);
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

function alternate(executablesForRun, run) {
  return run % 2 === 1 ? executablesForRun : [...executablesForRun].reverse();
}

const runs = [];
const warmedProfiles = new Set();

function sampleForScenario(scenario) {
  return scenario === 'cold-txt' ? sampleNameTxt : sampleNameMd;
}

async function prepareProfile(profile) {
  await fs.mkdir(profile, { recursive: true });
  if (!options.theme) return;
  const preferencesPath = path.join(profile, 'preferences.json');
  try {
    await fs.access(preferencesPath);
    return;
  } catch {
    const theme = options.theme === 'dark' ? 'night' : 'paper';
    await fs.writeFile(preferencesPath, JSON.stringify({
      version: 1,
      preferences: { theme },
      recent: [],
      lastDocumentPath: null,
    }), 'utf8');
  }
}

function warmProfileFor(executable) {
  return path.join(profilesRoot, executable.label, 'warm');
}

function coldProfileFor(executable, scenario, run) {
  return path.join(profilesRoot, executable.label, 'cold', `${scenario}-${run}`);
}

async function writeDiagnostics(record, payload) {
  try {
    const directory = path.join(output, 'diagnostics');
    await fs.mkdir(directory, { recursive: true });
    const name = `${record.label}-${record.scenario}-${record.run}${record.warmup ? '-warmup' : ''}-${Date.now()}.json`;
    await fs.writeFile(path.join(directory, name), JSON.stringify(payload, null, 2) + '\n', 'utf8');
    return path.relative(output, path.join(directory, name));
  } catch (error) {
    console.error(`诊断文件写入失败：${error.message}`);
    return null;
  }
}

async function performRun(executable, scenario, run, profile, { warmup = false, typing = false } = {}) {
  await prepareProfile(profile);
  const workspace = workspaceByLabel.get(executable.label);
  const runLabel = `${executable.label}-${scenario}-${run}${warmup ? '-warmup' : ''}`;
  const runDirectory = path.join(runsRoot, `${runLabel}-${Date.now()}`);
  await fs.mkdir(runDirectory, { recursive: true });
  const evidenceDirectory = options.evidence && !warmup
    ? path.join(output, 'evidence', executable.label, `${scenario}-${run}`)
    : '';
  const linkPath = '';
  let samplePath = path.join(workspace, sampleForScenario(scenario));
  if (typing) {
    // These runs share a warmed profile. Each typed edit needs its own path
    // so an unsaved test draft cannot trigger recovery on the next launch.
    const typingPath = path.join(workspace, `typing-${run}-${path.basename(samplePath)}`);
    await fs.copyFile(samplePath, typingPath);
    samplePath = typingPath;
  }
  const appArgs = [samplePath];
  const linkArguments = appArgs.map(quoteWindowsArgument).join(' ');
  const statusPath = path.join(runDirectory, 'status.json');
  const resultPath = path.join(runDirectory, 'result.json');
  const config = {
    exe: executable.testPath,
    appArgs,
    cwd: workspace,
    envKeys: ['INKSTONE_USER_DATA', 'INKSTONE_WORKSPACE'],
    envValues: [profile, workspace],
    mode: options.mode,
    evidenceDir: evidenceDirectory,
    runLabel,
    windowClass: options.windowClass,
    earlyWindowClass: options.earlyWindowClass,
    earlyWaitMs: options.earlyWaitMs,
    expectedTheme: options.theme === 'dark' ? 'night' : options.theme === 'light' ? 'paper' : '',
    timeoutMs: options.timeoutMs,
    visibleTimeoutMs: options.visibleTimeoutMs,
    settleMs: options.settleMs,
    typing: Boolean(typing),
    exclusiveDesktop: options.exclusiveDesktop,
    captureEvidence: Boolean(evidenceDirectory),
    assistForeground: options.assistForeground,
    linkPath,
    linkArguments,
    statusPath,
    resultPath,
  };
  const configPath = path.join(runDirectory, 'config.json');
  await fs.writeFile(configPath, JSON.stringify(config, null, 2), 'utf8');
  const environment = {
    ...baseEnvironment,
    INKSTONE_USER_DATA: profile,
    INKSTONE_WORKSPACE: workspace,
  };
  const startedAt = Date.now();
  const processResult = await runProbe(configPath, environment, options.timeoutMs + 20000);
  let result = null;
  const parsed = jsonLines(processResult.stdout);
  for (const value of parsed) {
    if (value && (value.probe || value.events || value.status)) result = value;
  }
  if (!result) {
    try { result = JSON.parse(await fs.readFile(resultPath, 'utf8')); } catch { /* No final result. */ }
  }
  let statusFile = null;
  try { statusFile = JSON.parse(await fs.readFile(statusPath, 'utf8')); } catch { /* No status. */ }
  // Only the probe owns the original process handle. A PID from its log
  // may already name a different process when a timed-out probe returns.
  const cleanup = Number.isInteger(result?.metrics?.exitCode) && result.metrics.exitCode !== -1
    ? 'exit-confirmed-by-handle' : 'unconfirmed-no-handle';
  if (cleanup === 'unconfirmed-no-handle') options.keepTemp = true;
  const finishedAt = Date.now();
  const metrics = result?.metrics ?? {};
  const probeStatus = result?.status ?? (processResult.timedOut ? 'timeout' : 'probe-error');
  const stages = classifyProbe(metrics, {
    status: probeStatus, timedOut: processResult.timedOut, code: processResult.code,
    events: result?.events ?? [], evidence: result?.evidence ?? [], typing, capture: config.captureEvidence,
    expectEarly: !!options.earlyWindowClass,
  });
  const visibleFeedbackMs = stages.upper;
  const visibleFeedbackSource = stages.early && stages.early.upper === visibleFeedbackMs ? 'startup-frame'
    : stages.first ? 'main-window' : null;
  const screenEvidence = visibleFeedbackMs !== null;
  const outcome = stages.usable ? 'measured' : !stages.closed || probeStatus === 'probe-error' || processResult.timedOut
    ? 'probe-error' : screenEvidence ? 'incomplete' : 'no-screen-evidence';
  const evidence = Array.isArray(result?.evidence)
    ? result.evidence.map(item => ({
      ...item,
      file: typeof item.file === 'string' ? path.relative(output, item.file) : item.file,
    }))
    : [];
  const runRecord = {
    executable: executable.path,
    label: executable.label,
    sha256: executable.sha256,
    scenario,
    run,
    warmup,
    typing,
    probeStatus,
    outcome,
    screenEvidence,
    stages,
    pass50: stages.usable ? stages.pass50 : null,
    visibleFeedbackMs,
    cleanup,
    visibleFeedbackSource,
    pid: Number(result?.pid ?? 0),
    durationMs: finishedAt - startedAt,
    window: result?.window ?? null,
    earlyWindow: result?.earlyWindow ?? null,
    windowCandidates: result?.windowCandidates ?? [],
    launchPath: result?.launchPath ?? null,
    physicalClick: false,
    metrics,
    deltas: {
      processStarted: metrics.processStartedMs ?? null,
      processSpawnReturned: metrics.processSpawnReturnedMs ?? null,
      processPathVerified: metrics.processPathVerifiedMs ?? null,
      windowFound: metrics.windowFoundMs ?? null,
      nativeVisibleCrossCheck: metrics.windowVisibleMs ?? null,
      foreground: metrics.foregroundMs ?? null,
      earlyFirstFeedback: metrics.earlyFirstFeedbackMs ?? null,
      earlyFirstFeedbackLower: metrics.earlyFirstFeedbackLowerMs ?? null,
      earlyFirstFeedbackUpper: metrics.earlyFirstFeedbackUpperMs ?? null,
      earlyPainted: metrics.earlyPaintedMs ?? null,
      mainFirstFeedback: metrics.firstFeedbackMs ?? null,
      mainFirstFeedbackLower: metrics.firstFeedbackLowerMs ?? null,
      mainFirstFeedbackUpper: metrics.firstFeedbackUpperMs ?? null,
      firstFeedback: visibleFeedbackMs,
      firstFeedbackSource: visibleFeedbackSource,
      mainPicture: metrics.mainPictureMs ?? null,
      uiaEditor: metrics.uiaEditorMs ?? null,
      uiaStatus: metrics.uiaStatusMs ?? null,
      typingVisible: metrics.typingVisibleMs ?? null,
    },
    evidence,
    events: Array.isArray(result?.events) ? result.events : [],
    limitations: Array.isArray(result?.limitations) ? result.limitations : [],
    error: result?.error ?? (processResult.timedOut ? `probe timed out after ${options.timeoutMs + 20000} ms` : null),
    probeStdoutTail: processResult.stdout ? processResult.stdout.slice(-2000) : '',
    probeStderrTail: processResult.stderr ? processResult.stderr.slice(-4000) : '',
    statusFile,
  };
  runs.push(runRecord);
  const diagnosticPath = await writeDiagnostics(runRecord, {
    run: runRecord,
    config,
    processResult: {
      code: processResult.code,
      signal: processResult.signal,
      timedOut: processResult.timedOut,
      stdoutTail: processResult.stdout.slice(-4000),
      stderrTail: processResult.stderr.slice(-4000),
    },
    statusFile,
  });
  if (diagnosticPath) runRecord.diagnostic = diagnosticPath;
  if (!stages.usable) {
    console.error(`${runLabel}: ${probeStatus}; error=${runRecord.error ?? '-'}; stderr=${processResult.stderr.slice(-2000) || '-'}`);
  }
  const summary = screenEvidence
    ? `visible=${visibleFeedbackMs}ms(${visibleFeedbackSource}) early=${metrics.earlyFirstFeedbackMs ?? '-'}ms main=${metrics.firstFeedbackMs ?? '-'}ms mainPicture=${metrics.mainPictureMs ?? '-'}ms uia=${metrics.uiaEditorMs ?? '-'}ms typing=${metrics.typingVisibleMs ?? '-'}ms`
    : `no screen evidence (${probeStatus}${metrics.typingSkipped ? `, typing=${metrics.typingSkipped}` : ''})`;
  console.log(`${warmup ? '预热 ' : ''}${runLabel}: ${summary}`);
  return runRecord;
}

async function safeRun(executable, scenario, run, profile, optionsForRun = {}) {
  try {
    const record = await performRun(executable, scenario, run, profile, optionsForRun);
    if (record.cleanup === 'unconfirmed-no-handle') {
      throw new Error(`启动探针未确认退出，保留隔离目录并停止后续启动 ${temporary}`);
    }
    return record;
  } catch (error) {
    if (options.keepTemp && runs.at(-1)?.cleanup === 'unconfirmed-no-handle') throw error;
    const record = {
      executable: executable.path,
      label: executable.label,
      sha256: executable.sha256,
      scenario,
      run,
      warmup: Boolean(optionsForRun.warmup),
      typing: Boolean(optionsForRun.typing),
      probeStatus: 'probe-error',
      outcome: 'probe-error',
      screenEvidence: false,
      pass50: null,
      visibleFeedbackMs: null,
      visibleFeedbackSource: null,
      pid: 0,
      error: error.stack || error.message,
      metrics: {},
      events: [],
      evidence: [],
      diag: 'performRun threw before a probe record was produced',
    };
    runs.push(record);
    const diagnosticPath = await writeDiagnostics(record, { run: record });
    if (diagnosticPath) record.diagnostic = diagnosticPath;
    console.error(`${executable.label}-${scenario}-${run}: performRun threw: ${error.stack || error.message}`);
    return record;
  }
}

async function ensureWarm(executable, scenario) {
  const profile = warmProfileFor(executable);
  const key = `${executable.label}:${profile}`;
  if (warmedProfiles.has(key)) return;
  const result = await safeRun(executable, scenario, 0, profile, { warmup: true, typing: false });
  const hasWindow = Number.isFinite(result.metrics.windowFoundMs);
  if (!hasWindow || !result.stages?.usable) {
    throw new Error(`预热失败：${executable.label}（${scenario}）；${result.error ?? result.probeStatus}`);
  }
  warmedProfiles.add(key);
}

function summaryFor(executable, scenario) {
  const selected = runs.filter(run => run.label === executable.label && run.scenario === scenario && !run.warmup);
  const measured = selected.filter(run => run.stages?.usable);
  const metricSummary = (name, source = selected) => summarize(source.map(run => run.metrics[name]));
  const visibleFeedback = summarize(measured.map(run => run.visibleFeedbackMs));
  const earlySource = selected.filter(run => run.stages?.early);
  const mainSource = selected.filter(run => run.stages?.first);
  const stable = selected.filter(run => run.stages?.stable);
  const body = selected.filter(run => run.stages?.body);
  const writable = selected.filter(run => run.stages?.writable);
  const target = {
    milliseconds: 50,
    measuredRuns: measured.length,
    screenEvidenceRuns: selected.filter(run => run.screenEvidence).length,
    earlyRuns: earlySource.length, mainFirstRuns: mainSource.length, mainPictureRuns: stable.length,
    handoffRuns: options.earlyWindowClass ? selected.filter(run => run.stages?.handoff).length : null,
    targetBodyRuns: body.length, naturalWritableRuns: writable.length,
    passRuns: measured.filter(run => run.pass50 === true).length,
    missRuns: measured.filter(run => run.pass50 === false).length,
    unknownRuns: selected.filter(run => run.pass50 == null).length,
    allMeasuredPass: measured.length > 0 && measured.every(run => run.pass50 === true),
    medianPass: measured.length && measured.every(run => run.pass50 != null) ? visibleFeedback.median <= 50 : null,
    note: '50 ms 跨界或缺证记未知。各阶段有效数分别统计，整次测量须确认夹具、自然可写和正常退出。',
  };
  return {
    executable: executable.label,
    scenario,
    runs: selected.length,
    outcomes: {
      measured: measured.length,
      incomplete: selected.filter(run => run.outcome === 'incomplete').length,
      noScreenEvidence: selected.filter(run => run.outcome === 'no-screen-evidence').length,
      probeError: selected.filter(run => run.outcome === 'probe-error').length,
    },
    target,
    metrics: {
      visibleFeedbackMs: visibleFeedback,
      processSpawnReturnedMs: metricSummary('processSpawnReturnedMs'),
      processPathVerifiedMs: metricSummary('processPathVerifiedMs'),
      earlyFirstFeedbackMs: metricSummary('earlyFirstFeedbackMs', earlySource),
      earlyPaintedMs: metricSummary('earlyPaintedMs', earlySource),
      mainFirstFeedbackMs: metricSummary('firstFeedbackMs', mainSource),
      windowFoundMs: metricSummary('windowFoundMs'),
      nativeVisibleCrossCheckMs: metricSummary('windowVisibleMs'),
      foregroundMs: metricSummary('foregroundMs'),
      mainPictureMs: metricSummary('mainPictureMs', stable),
      targetBodyObservedMs: metricSummary('targetBodyObservedMs', body),
      naturalWritableObservedMs: metricSummary('naturalWritableObservedMs', writable),
      uiaEditorMs: metricSummary('uiaEditorMs'),
      uiaStatusMs: metricSummary('uiaStatusMs'),
      typingVisibleMs: metricSummary('typingVisibleMs', measured.filter(run => run.metrics.typingValid && run.metrics.undoRestored)),
    },
  };
}

for (const executable of executables) {
  console.log(`\n${executable.label}`);
  console.log(`  ${executable.path}`);
  console.log(`  sha256 ${executable.sha256}`);
}
console.log(`\n模式：${options.mode}${options.mode === 'shell' ? '（ShellExecuteEx 官方 EXE，不是物理点击）' : '（Process.Start，不是物理点击）'}`);
console.log(`隔离根目录：${temporary}`);
console.log(`输出目录：${output}`);

const startedAt = new Date().toISOString();
let runError = null;

try {
  for (const scenario of scenarioOrder) {
    if (scenario === 'cold-md' || scenario === 'cold-txt') {
      for (let run = 1; run <= options.runs; run++) {
        for (const executable of alternate(executables, run)) {
          const profile = coldProfileFor(executable, scenario, run);
          await safeRun(executable, scenario, run, profile, { typing: options.coldTyping && options.typing });
        }
      }
      continue;
    }

    for (const executable of alternate(executables, 1)) await ensureWarm(executable, scenario);
    const count = scenario === 'typing' ? Math.min(options.runs, options.typingRuns) : options.runs;
    for (let run = 1; run <= count; run++) {
      for (const executable of alternate(executables, run)) {
        await safeRun(executable, scenario, run, warmProfileFor(executable), {
          typing: scenario === 'typing' && options.typing,
        });
      }
    }
  }
} catch (error) {
  runError = error.stack || error.message;
  console.error(`运行中止：${runError}`);
} finally {
  if (!options.keepTemp) await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
}

const summaries = {};
for (const executable of executables) {
  summaries[executable.label] = {};
  for (const scenario of scenarioOrder) summaries[executable.label][scenario] = summaryFor(executable, scenario);
}

const comparisons = [];
if (executables.length >= 2) {
  const baseline = executables[0];
  for (const candidate of executables.slice(1)) {
    for (const scenario of scenarioOrder) {
      for (const metric of ['visibleFeedbackMs', 'earlyFirstFeedbackMs', 'mainFirstFeedbackMs', 'mainPictureMs', 'windowFoundMs', 'foregroundMs', 'uiaEditorMs', 'typingVisibleMs']) {
        const left = summaries[baseline.label][scenario].metrics[metric];
        const right = summaries[candidate.label][scenario].metrics[metric];
        if (!left.count || !right.count) continue;
        comparisons.push({
          scenario,
          metric,
          baseline: baseline.label,
          candidate: candidate.label,
          baselineMedianMs: left.median,
          candidateMedianMs: right.median,
          deltaMedianMs: Math.round((right.median - left.median) * 1000) / 1000,
          ratio: left.median > 0 ? Math.round((right.median / left.median) * 1000) / 1000 : null,
        });
      }
    }
  }
}

const result = {
  schema: 'inkstone-startup-visual/1',
  probe: 'startup-visual/1',
  startedAt,
  finishedAt: new Date().toISOString(),
  runError,
  host: {
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    node: process.version,
    cpus: os.cpus().length,
  },
  options: {
    runs: options.runs,
    typingRuns: options.typingRuns,
    scenarios: scenarioOrder,
    format: options.format,
    txtSizeMib: options.txtSizeMib || null,
    theme: options.theme || null,
    mode: options.mode,
    windowClass: options.windowClass,
    earlyWindowClass: options.earlyWindowClass,
    earlyWaitMs: options.earlyWaitMs,
    settleMs: options.settleMs,
    timeoutMs: options.timeoutMs,
    visibleTimeoutMs: options.visibleTimeoutMs,
    typing: options.typing,
    coldTyping: options.coldTyping,
    assistForeground: options.assistForeground,
    evidence: options.evidence,
    strict: options.strict,
  },
  executables: executables.map(executable => ({
    path: executable.path,
    sha256: executable.sha256,
    label: executable.label,
    image: executable.image,
  })),
  temporary,
  runs,
  summaries,
  comparison: comparisons,
  target: {
    milliseconds: 50,
    definition: 'visibleFeedbackMs：早显窗口（不要求前台，中心 ROI 须出现墨页背景+文字+居中强调条）与主窗口（PID 拥有前台，中心 ROI 出现墨页主题背景+文字）两者中最早的有效真实屏幕像素变化。',
    physicalClickMeasured: false,
  },
  limitations: [
    'mode=launch 的计时起点是 Process.Start 调用；mode=shell 的计时起点是对官方 EXE 的 ShellExecuteEx 调用。两者都不是资源管理器里的物理鼠标双击。',
    '物理点击（桌面/任务栏/资源管理器图标命中、Explorer 启动、快捷方式解析、外壳激活）未在本脚本中测量；需要交互式桌面和单独的 QA 场景。',
    '早显窗口（默认类 InkstoneStartupFrame）按中央 640x360 ROI 的真实屏幕像素采样；不要求它获得前台，但每个采样时刻采样前后全部 5 个 ROI 内 WindowFromPoint 点必须解析到它的根窗口和 PID。若它被其他窗口遮挡，则该段像素不计为可见反馈。',
    '主窗口（默认类 Tauri Window）仍只统计应用 PID 拥有前台窗口时、中央 ROI 内的真实屏幕像素；窗口可见性、标题、UIA 名称和系统忙光标只作交叉检查，不作为可见反馈。',
    '按窗口中心裁取至多 640×360 物理像素。小于采样缓冲的区域与启动前对应基准使用相同的像素中心缩放。要求出现与实际主题匹配的背景和文字，单纯边界变化不计。',
    '可见反馈区间取前一有效样本开始至当前样本结束。没有前一有效样本时从启动计，跨 50 ms 为未知。',
    '小窗初次反馈要求主题背景、居中强调色横条和横条上下的文字。转圈期间继续检查上下文字及强调色。没采到初始横条时，单独的转圈不能证明小窗首显时间。',
    '默认无截图、无键入。只有显式独占桌面才可请求保存已核验区域。UIA 夹具和可写结果是稳定后的观察上界，无法精确测量首字或首键。',
    'mainPicture 是主窗口中央 ROI 首个稳定 >=120 ms、具有墨页主题背景和文字的非空画面，是屏幕像素代理，不是 Tauri/DOM 的 paint 事件。',
    '键入限独占测试桌面，须自然获焦并核实正文夹具。每组输入前后复核焦点与进程，撤销恢复失败的样本无效。',
    '每份程序均在隔离目录复制后核对 SHA-256，使用独立档案和工作区。只用启动时的进程句柄清理。',
    '--format 决定 cold 场景打开 .md 还是 .txt 样本；--theme 只向隔离 profile 写入 paper/night，用于分开浅色/深色冷启样本。',
    '超过 50 ms 仍保留实测结果。严格模式要求主窗稳定、目标夹具和自然可写已核实、按需键入并撤销、正常退出。',
    '启用小窗观察时还须看到初始文字、横条和向主窗交接。提前消失与遮挡记缺证。handoffGapMs 记录末次小窗采样结束至首次主窗采样开始的间隔，不代表桌面实际空白时长。',
    '原生窗口类可能随原生实现变化；JSON 记录 window.class、window.selection、earlyWindow.class 和 windowCandidates，可用 --window-class / --early-window-class 指定，或按 PID+面积回退。',
  ],
  notes: [
    '冷启动每次使用全新 profile；warm/typing 每个 EXE 先预热一次，再复用隔离 profile。',
    '多个 EXE 时按交替顺序运行（run 1 正序、run 2 倒序），便于做同机可比样本。',
    'typingVisibleMs 从进程启动调用计到首个通过键入检查的画面。该场景在主窗口显示并确认编辑器焦点后才发键，不估计编辑器最早可接收输入的时刻。',
  ],
};

await fs.writeFile(path.join(output, 'results.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');

console.log('\n汇总：');
for (const executable of executables) {
  for (const scenario of scenarioOrder) {
    const summary = summaries[executable.label][scenario];
    const visible = summary.metrics.visibleFeedbackMs;
    const early = summary.metrics.earlyFirstFeedbackMs;
    const mainFirst = summary.metrics.mainFirstFeedbackMs;
    const main = summary.metrics.mainPictureMs;
    const typing = summary.metrics.typingVisibleMs;
    const metric = value => value.count ? `${value.median}/${value.p95}` : '-';
    console.log(`${executable.label} ${scenario}: visible=${metric(visible)}ms early=${metric(early)}ms mainFirst=${metric(mainFirst)}ms mainPicture=${metric(main)}ms typing=${metric(typing)}ms measured=${summary.target.measuredRuns}/${summary.runs} pass50=${summary.target.passRuns}`);
  }
}
console.log(`结果：${path.join(output, 'results.json')}`);

const measuredRuns = runs.filter(run => !run.warmup && run.stages?.usable);
const strictFailure = options.strict && runs.some(run => !run.warmup && !run.stages?.usable);
if (!measuredRuns.length) {
  console.error('没有完整有效的测量。请查看各阶段观察和退出记录。');
  process.exit(1);
}
if (runError) {
  console.error('运行中存在未捕获的测试工具错误；results.json 已保留已完成运行的诊断。');
  process.exit(1);
}
if (strictFailure) process.exit(1);
