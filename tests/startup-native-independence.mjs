// Windows QA only. This driver never searches the desktop. All observations
// and directed Rich Edit operations run inside the verified application image.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const protocol = 'inkstone-native-independence-v1';
const bytes = 10 * 1024 * 1024;
const hash = value => createHash('sha256').update(value).digest('hex');
const cases = [
  ['controller', ['controller']],
  ['read', ['read']],
  ['both', ['controller', 'read']],
  ['both', ['read', 'controller']],
];

// The digest for the edit comes from the independent source fixture, not a
// document, selection offset or hash returned by the app under test.
export function fixture(token) {
  assert.match(token, /^[0-9a-f]{32}$/);
  const lines = Array.from({ length: 12 }, (_, i) => `墨页${String(i).padStart(2, '0')} ${token.slice(0, 12)} 中文正文\n`);
  const prefix = lines.join('');
  const block = '前后相接的中文段落。独立验证原生视口，保留阅读位置。\n';
  const left = bytes - 3 - Buffer.byteLength(prefix);
  const size = Buffer.byteLength(block);
  const body = prefix + block.repeat(Math.floor(left / size)) + '尾'.repeat(Math.floor(left % size / 3)) + 'x'.repeat(left % size % 3);
  const original = Buffer.from('\uFEFF' + body);
  assert.equal(original.length, bytes);
  const start = lines.slice(0, 6).join('').length;
  assert.equal(body.slice(start, start + 2), '墨页');
  return {
    original,
    start,
    lines: lines.slice(0, 4).map(line => line.trimEnd()),
    editedSha256: hash(body.slice(0, start) + '测' + body.slice(start + 2)),
  };
}

const message = reason => reason instanceof Error ? reason.message : String(reason);

function validateView(view) {
  for (const key of ['parent', 'editor', 'firstLine', 'firstOffset', 'start', 'end', 'x', 'y']) {
    assert.ok(Number.isSafeInteger(view[key]) && view[key] >= 0, `原生观测 ${key} 无效`);
  }
  assert.ok(view.parent && view.editor && view.editor !== view.parent && view.x > 0 && view.y > 0);
}

// Real evidence only. A missing stamp or impossible order fails even if the
// process returned zero and all text-state assertions otherwise passed.
function validate(result, expected) {
  const { events: e, mode, releaseOrder } = result;
  const chain = (...names) => {
    for (const [i, key] of names.entries()) {
      assert.ok(e[key], `缺少 ${key}`);
      if (i) assert.ok(e[names[i - 1]].ms <= e[key].ms, `阶段顺序错误 ${names[i - 1]} -> ${key}`);
    }
  };
  chain('armed', 'parent-created', 'native-paint-checked', 'parent-revealed', 'body');
  chain('prefix', 'native-paint-checked', 'body', 'controller-begin', 'child-created', 'controller-ready', 'edit-enabled');
  chain('prefix', 'read-complete', 'model-bound', 'edit-enabled');
  chain('controller-ready', 'layout-confirmed', 'writable');
  chain('body', 'selected', 'edit-enabled', 'writable', 'first-input', 'control-echo', 'model-echo', 'undo-clean');
  if (mode !== 'controller') chain('prefix', 'read-held', 'body', 'selected', 'read-released', 'read-complete');
  if (mode !== 'read') chain('body', 'controller-held', 'selected', 'controller-released', 'controller-begin');
  if (mode === 'both') {
    const [first, last] = releaseOrder;
    chain(`${first}-released`, first === 'controller' ? 'controller-ready' : 'model-bound', 'midpoint', `${last}-released`);
    assert.deepEqual(e.midpoint.data, e.selected.data);
  } else {
    chain(mode === 'controller' ? 'model-bound' : 'controller-ready', 'selected');
  }
  const prefix = e.prefix.data;
  assert.equal(prefix.bytes, 65536);
  assert.equal(prefix.total, bytes);
  assert.equal(prefix.encoding, 'utf8');
  assert.equal(prefix.bom, true);
  assert.match(prefix.version, /^[0-9a-f]{64}$/);
  const body = e.body.data.view;
  const selected = e.selected.data;
  validateView(body);
  validateView(selected);
  assert.deepEqual(e.body.data.targetLines, expected.lines);
  assert.equal(body.firstLine, 0);
  assert.equal(body.firstOffset, 0);
  assert.equal(body.readOnly, true);
  assert.equal(selected.readOnly, true);
  assert.equal(selected.parent, body.parent);
  assert.equal(selected.editor, body.editor);
  assert.ok(selected.firstLine > 0 && selected.firstOffset > 0);
  assert.equal(selected.start, expected.start);
  assert.equal(selected.end, expected.start + 2);
  assert.deepEqual(e.writable.data, { ...selected, readOnly: false });
  assert.equal(e['model-echo'].data.sequence, 1);
  assert.equal(e['model-echo'].data.sha256, expected.editedSha256);
  assert.equal(result.exitCode, 0);
  assert.equal(result.forcedTermination, false);
  assert.equal(result.unchangedOnDisk, true);
}

async function runCase(executable, sha256, mode, releaseOrder) {
  const token = randomBytes(16).toString('hex');
  const root = join(await realpath(tmpdir()), `inkstone-native-${token}`);
  const profile = join(root, 'profile');
  const workspace = join(root, 'documents');
  const signalDir = join(root, 'signals');
  const imageDir = join(root, 'image');
  const image = join(imageDir, 'inkstone.exe');
  const path = join(workspace, token + '.txt');
  const expected = fixture(token);
  const result = { mode, releaseOrder, token, events: {}, signals: [], forcedTermination: false, passed: false };
  const events = result.events;
  let created = false;
  let child;
  let exited;
  let spawnError;
  let started;
  let stderr = '';

  async function collect() {
    for (const file of await readdir(signalDir)) {
      if (!/^[a-z-]+\.json$/.test(file)) continue;
      const name = basename(file, '.json');
      if (Object.hasOwn(events, name)) continue;
      const target = join(signalDir, file);
      const attr = await lstat(target);
      assert.ok(attr.isFile() && attr.size <= 32768);
      const row = JSON.parse(await readFile(target, 'utf8'));
      assert.equal(row.pid, child.pid);
      assert.equal(row.token, token);
      assert.equal(row.mode, mode);
      assert.equal(row.name, name);
      assert.ok(Number.isFinite(row.ms) && row.ms >= 0);
      events[name] = row;
    }
    if (events.failure) throw new Error(events.failure.data.reason);
  }
  async function wait(name) {
    const deadline = performance.now() + 25_000;
    while (true) {
      if (spawnError) throw spawnError;
      await collect();
      if (Object.hasOwn(events, name)) return events[name].data;
      if (child.exitCode !== null || child.signalCode !== null) {
        await collect();
        throw new Error(`等待 ${name} 时进程意外退出 ${child.exitCode ?? child.signalCode}`);
      }
      if (performance.now() >= deadline) throw new Error(`等待 ${name} 超时`);
      await delay(8);
    }
  }
  async function signal(name) {
    assert.equal(events.armed.pid, child.pid);
    assert.equal(events.armed.data.protocol, protocol);
    assert.equal(child.exitCode, null);
    const temp = join(signalDir, name + '.tmp');
    await writeFile(temp, `${token}.${child.pid}.${name}`, { flag: 'wx' });
    await rename(temp, join(signalDir, name + '.go'));
    result.signals.push({ name, sinceSpawnMs: performance.now() - started });
  }
  async function exitWithin(duration) {
    const controller = new AbortController();
    try {
      return await Promise.race([exited, delay(duration, null, { signal: controller.signal })]);
    } finally {
      controller.abort();
    }
  }
  try {
    await mkdir(root);
    created = true;
    for (const dir of [profile, workspace, imageDir, signalDir]) await mkdir(dir);
    await writeFile(path, expected.original, { flag: 'wx' });
    await copyFile(executable, image, constants.COPYFILE_EXCL);
    assert.equal(hash(await readFile(image)), sha256, '独立映像复制后散列不一致');
    result.fixtureSha256 = hash(expected.original);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(INKSTONE_|WEBVIEW2_)/i.test(key)));
    Object.assign(env, {
      INKSTONE_USER_DATA: profile, INKSTONE_WORKSPACE: workspace, INKSTONE_QA_ROOT: root,
      // Qa::discover validates a port for all QA profiles. This mode omits
      // remote-debugging arguments, opens no port and uses no browser session.
      INKSTONE_QA_PORT: '48481', INKSTONE_STARTUP_MODE: 'native',
      INKSTONE_QA_INDEPENDENCE: token, INKSTONE_QA_HOLD: mode,
    });
    started = performance.now();
    child = spawn(image, ['--', path], { env, cwd: imageDir, shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
    result.pid = child.pid;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    exited = new Promise(accept => {
      child.once('error', error => { spawnError = error; accept({ error: message(error) }); });
      child.once('exit', (code, signal) => accept({ code, signal }));
    });
    const armed = await wait('armed');
    assert.equal(armed.protocol, protocol);
    assert.equal(await realpath(armed.image), image);
    assert.equal(await realpath(armed.fixture), path);
    if (mode !== 'controller') await wait('read-held');
    await wait('body');
    if (mode !== 'read') await wait('controller-held');
    if (mode === 'read') await wait('controller-ready');
    if (mode === 'controller') await wait('model-bound');
    await signal('exercise');
    await wait('selected');
    for (const [i, gate] of releaseOrder.entries()) {
      await signal(gate);
      await wait(`${gate}-released`);
      await wait(gate === 'controller' ? 'controller-ready' : 'model-bound');
      if (mode === 'both' && i === 0) {
        await signal('midpoint');
        await wait('midpoint');
      }
    }
    await wait('edit-enabled');
    await wait('layout-confirmed');
    await signal('input');
    await wait('undo-clean');
    await signal('close');
    const exit = await exitWithin(15_000);
    if (!exit) throw new Error('正常关闭超时');
    result.exitCode = exit.code;
    await collect();
    result.unchangedOnDisk = hash(await readFile(path)) === result.fixtureSha256;
    validate(result, expected);
    result.passed = true;
  } catch (error) {
    result.failure = message(error);
  } finally {
    if (child && !spawnError) {
      if (child.exitCode === null && child.signalCode === null) {
        if (events.armed) await signal('abort').catch(() => {});
        if (!await exitWithin(3000) && child.exitCode === null && child.signalCode === null) {
          // Use the retained launch handle only. Never enumerate, match by name
          // or kill a process tree. Termination is always reported as failure.
          result.forcedTermination = true;
          result.passed = false;
          result.failure ??= '本轮子进程未能正常退出';
          child.kill();
          await exitWithin(3000);
        }
      }
      result.exitCode = child.exitCode;
      result.elapsedFromSpawnMs = performance.now() - started;
      await collect().catch(error => { result.failure ??= message(error); result.passed = false; });
    }
    if (stderr) result.stderr = stderr;
    if (created && (!child || spawnError || child.exitCode !== null || child.signalCode !== null)) {
      await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }).catch(error => {
        result.cleanupError = message(error);
        result.passed = false;
      });
    }
  }
  return result;
}

async function main([input, directory]) {
  if (!input || !directory) throw new Error('用法 node tests/startup-native-independence.mjs <nativeQA.exe> <本轮证据目录>');
  const dest = resolve(directory);
  await mkdir(dest, { recursive: true });
  const output = join(dest, 'native-independence.json');
  assert.ok(!(await readdir(dest)).includes('native-independence.json'), '本轮结果已存在，不覆盖');
  const report = {
    protocol, passed: false, cases: [],
    timing: 'events.ms 自 windows_host::run_host 开始，单调时钟。signals.sinceSpawnMs 来自驱动，暂停计入耗时。均非桌面像素时点。',
    stages: {
      'parent-created': 'Tauri 主窗已创建，仍受遮蔽',
      'native-paint-checked': '原生编辑器已核验排版和绘制',
      body: '解除遮蔽与双 DwmFlush 后，实际 Rich Edit 回读多行并核验屏内坐标，此时尚未发起 add_child',
      'child-created': 'Tauri add_child 返回，WebView2 控制器已创建',
      'controller-ready': '控制器完成隐藏裁剪和安全配置',
      'model-bound': '原始会话全文与只读页核对并绑定',
      'edit-enabled': '保存与编辑通道已接好，控件原位可写',
      writable: '外围布局交接后再次核验选区、首行和非只读状态',
      'control-echo': '定向首个 WM_CHAR 后从同一 Rich Edit 回读替换内容',
      'model-echo': '宿主权威模型已取回并计算全文 SHA-256',
    },
    evidence: '真实 Win32 Rich Edit 目标多行、外框相对首行和权威文本。定向 WM_CHAR 不等于系统首键。没有桌面采样或性能达标判定。',
  };
  try {
    assert.equal(process.platform, 'win32');
    const executable = await realpath(input);
    const binary = await readFile(executable);
    assert.ok(binary.includes(Buffer.from(protocol)), '映像缺少本轮 QA 原生验证协议，未启动');
    report.imageSha256 = hash(binary);
    for (const [mode, order] of cases) {
      const row = await runCase(executable, report.imageSha256, mode, order);
      report.cases.push(row);
      console.log(`${mode} ${order.join('→')} ${row.passed ? '完成' : `失败 ${row.failure ?? row.cleanupError}`}`);
      if (row.forcedTermination || row.cleanupError) break;
    }
    report.passed = report.cases.length === cases.length && report.cases.every(row => row.passed);
  } catch (error) {
    report.failure = message(error);
    console.error(report.failure);
  } finally {
    await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
  if (!report.passed) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main(process.argv.slice(2));
}
