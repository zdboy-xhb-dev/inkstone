import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [candidate, output, baselineDirectory] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.ok(candidate && output, '用法：node tests/tauri-open-performance.mjs <正式 Inkstone.exe> <证据父目录> [基线发行目录]');
const baselineRelease = baselineDirectory
  ? pathToFileURL(path.resolve(baselineDirectory) + path.sep)
  : new URL('../release/0.3.8-2pkUQb/', import.meta.url);
const manifest = JSON.parse(await fs.readFile(new URL('verification.json', baselineRelease), 'utf8'));
const baseline = fileURLToPath(new URL(`${manifest.portable.directory}/${manifest.portable.app.file}`, baselineRelease));
const sha = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex');
assert.equal(await sha(baseline), manifest.portable.app.sha256);
const evidence = await fs.mkdtemp(path.join(path.resolve(output), 'open-performance-'));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-open-performance-'));
const psScript = fileURLToPath(new URL('../src-tauri/tests/windows-ui.ps1', import.meta.url));
const editor = '纯文本编辑器';
// Keep both full-value samples below the native accessibility value limit.
const sizes = { small: 2048, medium: 8192 };
const repetitions = 5;
const report = {
  evidence, method: 'Windows UI Automation in a native release WebView2 window. Elapsed time from invoking a real directory-sidebar row until ValuePattern is writable and the full TXT value equals the fixture.',
  clock: 'One PowerShell Stopwatch per sample; UIA polling sleeps 10 ms between misses and includes automation overhead.',
  conditions: 'Alternating files in one process per version with two discarded warm-ups per size. Separate profiles and fixture copies. Each click starts from an idle window. No artificial read delay or cache flushing.',
  interpretation: 'Samples describe this run and include OS automation. Screenshots show visible state only. No performance acceptance threshold or speedup inference is applied.',
  baseline: path.basename(fileURLToPath(baselineRelease)), sizes, repetitions, runs: [],
};
console.log(JSON.stringify({ evidence, root }));

async function measure(label, executable) {
  executable = await fs.realpath(executable);
  const workspace = path.join(root, label, 'workspace');
  const profile = path.join(root, label, 'profile');
  await fs.mkdir(workspace, { recursive: true });
  const fixtures = Object.fromEntries(await Promise.all(Object.entries(sizes).map(async ([size, characters]) => {
    const files = await Promise.all(['a', 'b'].map(async suffix => {
      const name = `${size}-${suffix}.txt`;
      const fullPath = path.join(workspace, name);
      const heading = `${name}\n`;
      const tail = `\n${name} final line\n`;
      const body = 'A controlled text fixture. A full source editor must expose all of these characters.\n';
      const remaining = characters - heading.length - tail.length;
      await fs.writeFile(fullPath, heading + body.repeat(Math.ceil(remaining / body.length)).slice(0, remaining) + tail);
      return { name, path: fullPath };
    }));
    return [size, files];
  })));
  const env = { ...process.env, INKSTONE_USER_DATA: profile, INKSTONE_WORKSPACE: workspace };
  for (const key of ['INKSTONE_QA_ROOT', 'INKSTONE_QA_PORT', 'INKSTONE_LEGACY_SNAPSHOT', 'WEBVIEW2_USER_DATA_FOLDER']) delete env[key];
  const child = spawn(executable, [fixtures.small[0].path], { cwd: workspace, env, stdio: 'ignore', windowsHide: true });
  const done = once(child, 'exit');
  void done.catch(() => {});
  const ui = (action, extra = {}) => execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psScript, '-AppId', String(child.pid),
  ], { env: { ...env, INKSTONE_UI_STEP: JSON.stringify({ action, ...extra }) }, encoding: 'utf8', timeout: 180000, windowsHide: true }).trim();
  const run = { label, executable, sha256: await sha(executable), measurements: {} };
  try {
    assert.equal(ui('find', { name: editor }), editor);
    for (const [size, files] of Object.entries(fixtures)) {
      const [first, second] = files;
      const switches = [second.name, first.name];
      const result = JSON.parse(ui('measure-open', { editor, files, ready: '打开', order: Array.from({ length: repetitions + 1 }, () => switches).flat() }));
      const samples = result.slice(switches.length);
      assert.equal(samples.length, repetitions * switches.length);
      assert.ok(samples.every(sample => sample.milliseconds > 0 && sample.characters === sizes[size]));
      const times = samples.map(sample => sample.milliseconds).sort((a, b) => a - b);
      const median = (times[times.length / 2 - 1] + times[times.length / 2]) / 2;
      const screenshot = path.join(evidence, `${label}-${size}.png`);
      const captured = JSON.parse(ui('capture', { path: screenshot }));
      run.measurements[size] = { samples, median, warmups: result.slice(0, switches.length), screenshot: { path: screenshot, ...captured } };
      console.log(`PASS ${label} ${size}: ${samples.length} editable-body samples, median ${median.toFixed(2)} ms`);
    }
    ui('close-window');
    const result = await Promise.race([done, delay(15000, null, { ref: false })]);
    assert.deepEqual(result, [0, null]);
    return run;
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        const tree = JSON.parse(ui('tree'));
        await fs.writeFile(path.join(evidence, `${label}-failure-uia.json`), JSON.stringify(tree, null, 2) + '\n');
      } catch (inspectError) {
        console.error(inspectError.message);
      }
      try {
        ui('capture', { path: path.join(evidence, `${label}-failure.png`) });
      } catch (inspectError) {
        console.error(inspectError.message);
      }
    }
    throw error;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done.catch(() => {});
  }
}

try {
  report.runs.push(await measure('baseline', baseline));
  report.runs.push(await measure('candidate', candidate));
} catch (error) {
  report.error = error.stack;
  throw error;
} finally {
  await fs.writeFile(path.join(evidence, 'results.json'), JSON.stringify(report, null, 2) + '\n');
}
