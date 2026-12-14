import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

export async function until(predicate, message, timeout = 25000) {
  const end = Date.now() + timeout;
  do {
    const result = await predicate();
    if (result) return result;
    await delay(100);
  } while (Date.now() < end);
  throw new Error(message);
}

// Cache files beside the executable must be scoped to this temporary QA run too.
// Reopening the same profile must exercise the same executable-side directory.
const isolatedBinaries = new Map();
export async function copyQaExecutable(binary, root) {
  const directory = await fs.realpath(root);
  const relative = path.relative(await fs.realpath(os.tmpdir()), directory);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  const source = await fs.realpath(binary);
  assert.equal(path.extname(source).toLowerCase(), '.exe');
  const key = JSON.stringify([directory, source]);
  const existing = isolatedBinaries.get(key);
  if (existing) {
    assert.ok((await fs.readFile(existing.source)).equals(await fs.readFile(existing.copy)), 'QA executable changed between launches');
    return existing.copy;
  }
  const dir = await fs.mkdtemp(path.join(directory, 'bin-'));
  const copy = path.join(dir, path.basename(source));
  await fs.copyFile(source, copy, fs.constants.COPYFILE_EXCL);
  assert.ok((await fs.readFile(source)).equals(await fs.readFile(copy)), 'QA executable copy changed');
  isolatedBinaries.set(key, { source, copy });
  isolatedBinaries.set(JSON.stringify([directory, copy]), { source, copy });
  return copy;
}

const canonical = input => path.resolve(input).toLowerCase();

export async function verifyQaTarget({ child, page, executable, workspace, profile, host, fixture }) {
  assert.deepEqual([child.exitCode, child.signalCode], [null, null]);
  assert.equal(new URL(page.url()).origin, 'https://tauri.localhost');
  const current = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('qa_snapshot'));
  assert.equal(current.pid, child.pid);
  assert.equal(canonical(current.executable), canonical(executable));
  assert.equal(canonical(current.workspace), canonical(workspace));
  assert.equal(canonical(current.browser.dataDirectory), canonical(path.join(profile, 'webview2')));
  assert.ok(Number.isSafeInteger(current.mainHwnd) && current.mainHwnd > 0);
  assert.ok(Number.isSafeInteger(current.browser.pid) && current.browser.pid > 0);
  assert.ok(current.windows.includes('main'));
  if (host) {
    assert.equal(current.mainHwnd, host.mainHwnd);
    assert.equal(current.browser.pid, host.browser.pid);
  }
  if (fixture) {
    assert.equal(canonical(await page.locator('.current-file-name').getAttribute('title')), canonical(fixture));
    assert.equal(await page.locator('.current-file-name').textContent(), path.basename(fixture));
  }
  assert.deepEqual([child.exitCode, child.signalCode], [null, null]);
  return current;
}

// Apply the same isolation to every QA child, including second-instance opens.
export function qaEnvironment(inherited = process.env) {
  return Object.fromEntries(Object.entries(inherited).filter(([key]) => !/^(INKSTONE_|WEBVIEW2_)/i.test(key)));
}

export async function openQaWindow(binary, { root, profile, workspace, args = [], startupMode = 'web', startupSegment = false }) {
  assert.ok(['web', 'native', 'text', 'layout'].includes(startupMode), 'Unknown isolated startup mode');
  const executable = await copyQaExecutable(binary, root);
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  const env = { ...qaEnvironment(), INKSTONE_QA_ROOT: root, INKSTONE_QA_PORT: String(port), INKSTONE_USER_DATA: profile, INKSTONE_WORKSPACE: workspace };
  if (startupSegment) {
    assert.equal(startupMode, 'web');
    assert.equal(args.length, 1);
    assert.equal(canonical(path.dirname(args[0])), canonical(workspace));
    env.INKSTONE_QA_STARTUP_SEGMENT = path.resolve(args[0]);
  }
  if (startupMode !== 'web') env.INKSTONE_STARTUP_MODE = startupMode;
  for (const key of ['NO_PROXY', 'no_proxy']) process.env[key] = [process.env[key], '127.0.0.1', 'localhost'].filter(Boolean).join(',');
  const child = spawn(executable, args, { cwd: workspace, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const exited = once(child, 'exit');
  void exited.catch(() => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const endpoint = `http://127.0.0.1:${port}`;
  let browser;
  let page;
  let host;
  const invoke = (command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
  const snapshot = () => invoke('qa_snapshot');
  const verify = fixture => verifyQaTarget({ child, page, executable, workspace, profile, host, fixture });
  const menu = action => invoke('qa_menu_action', { action });
  const answer = data => invoke('qa_enqueue', { answer: data });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      console.error(`FAIL forced cleanup of QA process ${child.pid}`);
      child.kill();
    }
    await exited.catch(() => {});
    await browser?.close().catch(() => {});
  };
  const close = async () => {
    await verify();
    // Detach the test inspector before closing, as in a normal desktop session.
    await browser.close();
    const closeScript = `
      $ErrorActionPreference = 'Stop'
      Add-Type -Namespace InkstoneQa -Name NativeClose -MemberDefinition @'
      [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
      [DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wparam, IntPtr lparam);
'@
      $hwnd = [IntPtr]::new([long]$env:INKSTONE_QA_MAIN_HWND)
      [uint32]$owner = 0
      $thread = [InkstoneQa.NativeClose]::GetWindowThreadProcessId($hwnd, [ref]$owner)
      if (!$thread -or $owner -ne [uint32]$env:INKSTONE_QA_APP_PID) { throw 'The QA process no longer owns its main window' }
      if (![InkstoneQa.NativeClose]::PostMessage($hwnd, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'Unable to post WM_CLOSE to the QA main window' }
    `;
    const encodedClose = Buffer.from(closeScript, 'utf16le').toString('base64');
    await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedClose], {
      windowsHide: true,
      env: { ...process.env, INKSTONE_QA_APP_PID: String(child.pid), INKSTONE_QA_MAIN_HWND: String(host.mainHwnd) },
    });
    const result = await Promise.race([exited, delay(10000, null, { ref: false }).then(() => ['超时'])]);
    await stop();
    assert.deepEqual(result, [0, null], `Native close of HWND ${host.mainHwnd}: ${stderr.trim()}`);
    // Wait on the Windows process handle if WebView2 is still releasing resources.
    // An already exited PID sets PowerShell's status to failure, so return zero explicitly.
    await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$p = Get-Process -Id ([int]$env:INKSTONE_QA_BROWSER_PID) -ErrorAction SilentlyContinue; ' +
      'if ($p -and !$p.WaitForExit(60000)) { throw "WebView2 did not exit: $($p.Id)" }; exit 0',
    ], { windowsHide: true, env: { ...process.env, INKSTONE_QA_BROWSER_PID: String(host.browser.pid) } });
  };
  try {
    await until(async () => {
      if (child.exitCode !== null || !child.pid) throw new Error('WebView2 启动前宿主已退出');
      const targets = await fetch(`${endpoint}/json/list`, { signal: AbortSignal.timeout(1000) }).then(response => response.json()).catch(() => []);
      return Array.isArray(targets) && targets.some(target => target.type === 'page' && target.url.startsWith('https://tauri.localhost/'));
    }, '隔离 QA 的 WebView2 主页面未就绪', 60000);
    browser = await chromium.connectOverCDP(endpoint, { timeout: 25000 });
    page = await until(() => browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().startsWith('https://tauri.localhost/')), '未找到隔离 QA 主窗口');
    page.setDefaultTimeout(12000);
    host = await verify();
    assert.equal(host.pid, child.pid);
    assert.equal(host.executable.toLowerCase(), executable.toLowerCase());
    assert.equal(host.browser.dataDirectory.toLowerCase(), path.join(profile, 'webview2').toLowerCase());
    return { child, page, browser, host, menu, answer, invoke, snapshot, verify, close, stop };
  } catch (error) {
    await stop();
    throw new Error(`隔离 QA 启动失败（${root}）。${stderr}`, { cause: error });
  }
}
