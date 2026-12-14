import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const target = 'x86_64-pc-windows-msvc';
const version = '0.57.4';
const registry = 'index.crates.io-1949cf8c6b5b557f';
const registrySource = 'registry+https://github.com/rust-lang/crates.io-index';
const expectedCrateSha256 = '2c7bdc0b007462dd8a6cdb598e131e6899efa7eec16afdab4ee94b33f344c705';
const frontendMarkers = ['startup_trace_clock', '__INKSTONE_STARTUP_TRACE__'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const exists = file => fs.access(file).then(() => true, () => false);
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const within = (parent, child) => {
  const relative = path.relative(parent.toLowerCase(), child.toLowerCase());
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

function replaceOnce(text, oldText, newText, label) {
  const first = text.indexOf(oldText);
  assert.ok(first >= 0 && text.indexOf(oldText, first + 1) < 0, `Wry 补丁 ${label} 未唯一命中，拒绝替换。`);
  return text.slice(0, first) + newText + text.slice(first + oldText.length);
}

// webview2-com converts HRESULT into Result<()> before invoking the Wry closure.
// Preserve failure codes; successful HRESULTs are necessarily normalized to 0.
export function patchWry(original) {
  assert.ok(!original.includes('inkstone_startup_wry_event'), 'Wry 源码已含诊断 hook，拒绝重复补丁。');
  let patched = replaceOnce(original, 'type EventRegistrationToken = i64;', `unsafe extern "C" {
  fn inkstone_startup_wry_event(event: u32, detail: i32);
}

type EventRegistrationToken = i64;`, 'extern 声明');

  const environment = `      CreateCoreWebView2EnvironmentWithOptions(
        PCWSTR::null(),
        &data_directory.unwrap_or_default(),
        &ICoreWebView2EnvironmentOptions::from(options),
        // we don't use CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async
        // as it uses an mspc::channel under the hood, so we can avoid using two channels
        // by manually creating the callback handler and use webview2_com::with_with_bump
        &CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
          move |error_code, environment| {
            let result = (|| {
              error_code?;
              environment.ok_or_else(|| windows::core::Error::from(E_POINTER).into())
            })();
            tx.send(result)
              .map_err(|_| windows::core::Error::from(E_UNEXPECTED))
          },
        )),
      )?;`;
  const environmentPatched = `      let data_directory = data_directory.unwrap_or_default();
      let environment_options = ICoreWebView2EnvironmentOptions::from(options);
      // Keep the original callback and error handling. Prepare all arguments before
      // the request event so it is immediately adjacent to the WebView2 API call.
      let handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
        move |error_code, environment| {
          inkstone_startup_wry_event(2, error_code.as_ref().err().map_or(0, |error| error.code().0));
          let result = (|| {
            error_code?;
            environment.ok_or_else(|| windows::core::Error::from(E_POINTER).into())
          })();
          tx.send(result)
            .map_err(|_| windows::core::Error::from(E_UNEXPECTED))
        },
      ));
      inkstone_startup_wry_event(1, 0);
      let request_result = CreateCoreWebView2EnvironmentWithOptions(
        PCWSTR::null(),
        &data_directory,
        &environment_options,
        &handler,
      );
      if let Err(error) = &request_result {
        inkstone_startup_wry_event(3, error.code().0);
      }
      request_result?;`;
  patched = replaceOnce(patched, environment, environmentPatched, 'environment 请求与回调');
  patched = replaceOnce(patched,
    `      move |error_code, controller| {
        let result = (|| {`,
    `      move |error_code, controller| {
        unsafe { inkstone_startup_wry_event(5, error_code.as_ref().err().map_or(0, |error| error.code().0)) };
        let result = (|| {`, 'controller 回调');
  patched = replaceOnce(patched,
    '          env10.CreateCoreWebView2ControllerWithOptions(hwnd, &controller_opts, &handler)?;',
    `          inkstone_startup_wry_event(4, 1);
          let request_result = env10.CreateCoreWebView2ControllerWithOptions(hwnd, &controller_opts, &handler);
          if let Err(error) = &request_result {
            inkstone_startup_wry_event(6, error.code().0);
          }
          request_result?;`, 'controller options 请求');
  patched = replaceOnce(patched,
    '        _ => env.CreateCoreWebView2Controller(hwnd, &handler)?,',
    `        _ => {
          inkstone_startup_wry_event(4, 0);
          let request_result = env.CreateCoreWebView2Controller(hwnd, &handler);
          if let Err(error) = &request_result {
            inkstone_startup_wry_event(6, error.code().0);
          }
          request_result?;
        }`, 'controller legacy 请求');
  return patched;
}

function packageBlocks(lock) {
  const starts = [...lock.matchAll(/^\[\[package\]\]\r?$/gm)].map(match => match.index);
  return starts.map((start, i) => ({ start, end: starts[i + 1] ?? lock.length, text: lock.slice(start, starts[i + 1] ?? lock.length) }));
}

export function patchLock(original) {
  const matching = packageBlocks(original).filter(block => /^name = "wry"\r?$/m.test(block.text));
  assert.equal(matching.length, 1, 'Cargo.lock 中的 Wry 条目未唯一命中。');
  const block = matching[0];
  assert.match(block.text, /^version = "0\.57\.4"\r?$/m, 'Cargo.lock 未锁定 Wry 0.57.4。');
  assert.ok(block.text.includes(`source = "${registrySource}"`), 'Cargo.lock 的 Wry 不是预期的 crates.io 源。');
  assert.ok(block.text.includes(`checksum = "${expectedCrateSha256}"`), 'Cargo.lock 的 Wry 校验和不符。');
  const patched = block.text
    .replace(/^source = "registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index"\r?\n/m, '')
    .replace(/^checksum = "2c7bdc0b007462dd8a6cdb598e131e6899efa7eec16afdab4ee94b33f344c705"\r?\n/m, '');
  assert.notEqual(patched, block.text, '未能切换 Wry 锁文件来源。');
  assert.doesNotMatch(patched, /^(source|checksum) = /m, 'Wry 锁文件来源未完全切换。');
  return original.slice(0, block.start) + patched + original.slice(block.end);
}

function crateEntries(compressed) {
  assert.equal(sha256(compressed), expectedCrateSha256, '缓存的 Wry crate 与 Cargo.lock 校验和不符。');
  const tar = gunzipSync(compressed);
  const entries = [];
  const names = new Set();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const field = (start, size) => header.subarray(start, start + size).toString('utf8').replace(/\0.*$/s, '');
    const prefix = field(345, 155);
    const name = [prefix, field(0, 100)].filter(Boolean).join('/');
    const type = field(156, 1) || '0';
    const sizeText = field(124, 12).trim();
    assert.match(sizeText, /^[0-7]+$/, `Wry crate 条目大小无效：${name}`);
    const size = Number.parseInt(sizeText, 8);
    assert.ok(type === '0' && Number.isSafeInteger(size), `Wry crate 含不支持的条目：${name}`);
    const cratePrefix = `wry-${version}/`;
    assert.ok(name.startsWith(cratePrefix), `Wry crate 路径不符：${name}`);
    const relative = name.slice(cratePrefix.length);
    assert.ok(relative && !relative.includes('\\') && !relative.includes(':') && relative.split('/').every(part => part && part !== '.' && part !== '..'), `Wry crate 路径无效：${name}`);
    assert.ok(!names.has(relative), `Wry crate 有重复路径：${name}`);
    names.add(relative);
    const begin = offset + 512;
    assert.ok(begin + size <= tar.length, `Wry crate 条目不完整：${name}`);
    entries.push({ relative, bytes: tar.subarray(begin, begin + size) });
    offset = begin + Math.ceil(size / 512) * 512;
  }
  assert.ok(entries.some(entry => entry.relative === 'Cargo.toml') && entries.some(entry => entry.relative === 'src/webview2/mod.rs'), 'Wry crate 缺少所需源码。');
  return entries;
}

async function locateWry() {
  const cargoHomes = [...new Set([process.env.CARGO_HOME, path.join(os.homedir(), '.cargo')].filter(Boolean))];
  for (const home of cargoHomes) {
    const source = path.join(home, 'registry', 'src', registry, `wry-${version}`);
    const archive = path.join(home, 'registry', 'cache', registry, `wry-${version}.crate`);
    if (await exists(source) && await exists(archive)) return { source, archive };
  }
  throw new Error(`找不到缓存的 Wry ${version} 源码和 crate：${cargoHomes.join('、')}`);
}

async function verifyWryCache(location) {
  const entries = crateEntries(await fs.readFile(location.archive));
  for (const entry of entries) {
    const file = path.join(location.source, ...entry.relative.split('/'));
    const stat = await fs.lstat(file);
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), `Wry 缓存文件不是普通文件：${file}`);
    assert.equal(sha256(await fs.readFile(file)), sha256(entry.bytes), `Wry 缓存源码与锁定的 crate 不同：${file}`);
  }
  const manifest = entries.find(entry => entry.relative === 'Cargo.toml').bytes.toString('utf8');
  const packageSection = manifest.match(/^\[package\]\r?\n([\s\S]*?)(?=^\[|(?![\s\S]))/m)?.[1];
  assert.ok(packageSection && /^name = "wry"\r?$/m.test(packageSection) && /^version = "0\.57\.4"\r?$/m.test(packageSection), '缓存 crate 的名称或版本不符。');
  return entries;
}

function run(file, args, options = {}) {
  console.log(`> ${[file, ...args].map(value => /\s/.test(value) ? JSON.stringify(value) : value).join(' ')}`);
  const result = spawnSync(file, args, { windowsHide: true, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `命令失败：${file}（退出码 ${result.status}，信号 ${result.signal ?? '无'}）`);
  return result;
}

function parseRust(source) {
  const result = spawnSync('rustfmt', ['--edition', '2024', '--emit', 'stdout'], {
    input: source, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 30000,
  });
  if (result.error) throw new Error(`无法静态检查 Wry Rust 语法：${result.error.message}`);
  assert.equal(result.status, 0, `Wry 补丁 Rust 语法错误：${result.stderr}`);
}

async function copyTree(source, destination) {
  const stat = await fs.lstat(source);
  assert.ok(!stat.isSymbolicLink(), `拒绝复制符号链接：${source}`);
  if (stat.isDirectory()) {
    await fs.mkdir(destination, { recursive: true });
    for (const name of await fs.readdir(source)) await copyTree(path.join(source, name), path.join(destination, name));
  } else {
    assert.ok(stat.isFile(), `拒绝复制非普通文件：${source}`);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(source, destination);
  }
}

async function treeIdentity(directory) {
  const files = [];
  async function walk(current, relative = '') {
    for (const name of (await fs.readdir(current)).sort()) {
      const file = path.join(current, name);
      const child = relative ? `${relative}/${name}` : name;
      const stat = await fs.lstat(file);
      assert.ok(!stat.isSymbolicLink(), `不支持资源符号链接：${file}`);
      if (stat.isDirectory()) await walk(file, child);
      else {
        assert.ok(stat.isFile(), `不支持资源文件类型：${file}`);
        const bytes = await fs.readFile(file);
        files.push({ file: child, bytes: bytes.length, sha256: sha256(bytes) });
      }
    }
  }
  await walk(directory);
  return { sha256: sha256(JSON.stringify(files)), files };
}

async function checkFrontend(directory) {
  assert.ok(await exists(path.join(directory, 'index.html')), `前端目录缺少 index.html：${directory}`);
  const identity = await treeIdentity(directory);
  const javascript = identity.files.filter(file => file.file.endsWith('.js'));
  const found = new Set();
  for (const file of javascript) {
    const text = await fs.readFile(path.join(directory, ...file.file.split('/')), 'utf8');
    for (const marker of frontendMarkers) if (text.includes(marker)) found.add(marker);
  }
  assert.ok(frontendMarkers.every(marker => found.has(marker)), `前端资源缺少诊断标识 ${frontendMarkers.filter(marker => !found.has(marker)).join(', ')}。--skip-frontend 需要已用 VITE_INKSTONE_STARTUP_DIAGNOSTIC=1 构建的 dist。`);
  return identity;
}

function msvcEnvironment() {
  const programFilesX86 = process.env['ProgramFiles(x86)'];
  assert.ok(programFilesX86, '找不到 ProgramFiles(x86)，需要 Visual C++ x64 工具。');
  const vswhere = path.join(programFilesX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const find = spawnSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath', '-utf8'], { encoding: 'utf8', windowsHide: true });
  if (find.error) throw find.error;
  assert.equal(find.status, 0, `vswhere 失败：${find.stderr}`);
  const installation = find.stdout.trim();
  assert.ok(installation, '未找到 Visual C++ x64 工具。');
  const batch = path.join(installation, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  const shell = spawnSync('cmd.exe', ['/d', '/u', '/s', '/c', `""${batch}" >nul && set"`], { windowsVerbatimArguments: true, encoding: 'utf16le', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  if (shell.error) throw shell.error;
  assert.equal(shell.status, 0, `加载 MSVC 环境失败：${shell.stderr}`);
  const env = Object.fromEntries(shell.stdout.split(/\r?\n/).flatMap(line => {
    const separator = line.indexOf('=');
    return separator > 0 ? [[line.slice(0, separator).toUpperCase(), line.slice(separator + 1)]] : [];
  }));
  assert.equal(env.VSCMD_ARG_TGT_ARCH, 'x64');
  assert.ok(env.WINDOWSSDKDIR, '需要 Windows SDK。');
  for (const name of ['TAURI_CONFIG', 'TAURI_DEV', 'NODE_OPTIONS', 'VITE_INKSTONE_STARTUP_DIAGNOSTIC']) delete env[name];
  return env;
}

async function npmCli() {
  const candidates = [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')].filter(Boolean);
  for (const candidate of candidates) if (await exists(candidate)) return candidate;
  throw new Error('找不到 npm-cli.js；请通过已安装 npm 的 Node.js 运行。');
}

async function verifyNpmDependencies(project, modules) {
  const pkg = JSON.parse(await fs.readFile(path.join(project, 'package.json'), 'utf8'));
  const lock = JSON.parse(await fs.readFile(path.join(project, 'package-lock.json'), 'utf8'));
  for (const [name, expected] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.equal(lock.packages?.[`node_modules/${name}`]?.version, expected, `npm 锁文件未锁定 ${name}。`);
    const installed = JSON.parse(await fs.readFile(path.join(modules, ...name.split('/'), 'package.json'), 'utf8'));
    assert.equal(installed.version, expected, `已安装的 ${name} 与锁文件不符，请先恢复锁定依赖。`);
  }
}

async function linkNpmDependencies(modules, destination) {
  // Vite places temporary config files in node_modules/.vite-temp. Keep the
  // directory itself private while reusing the installed package contents.
  await fs.mkdir(destination, { recursive: true });
  for (const entry of await fs.readdir(modules, { withFileTypes: true })) {
    if (['.vite', '.vite-temp', '.cache'].includes(entry.name)) continue;
    const source = path.join(modules, entry.name);
    const target = path.join(destination, entry.name);
    const stat = await fs.stat(source);
    if (stat.isDirectory()) await fs.symlink(await fs.realpath(source), target, 'junction');
    else if (stat.isFile()) await fs.copyFile(source, target);
    else throw new Error(`不支持 npm 依赖文件类型：${source}`);
  }
}

async function createSnapshot(project, skipFrontend) {
  await fs.mkdir(project, { recursive: true });
  for (const name of ['package.json', 'package-lock.json', 'index.html', 'tsconfig.json', 'vite.config.ts', 'LICENSE', 'THIRD_PARTY_NOTICES.txt']) {
    await copyTree(path.join(root, name), path.join(project, name));
  }
  for (const name of ['src', 'shared', 'assets', 'samples']) await copyTree(path.join(root, name), path.join(project, name));
  for (const name of ['Cargo.toml', 'Cargo.lock', 'build.rs', 'tauri.conf.json', 'shortcuts.json', 'src', 'capabilities', 'permissions', 'gen', 'examples']) {
    const from = path.join(root, 'src-tauri', name);
    if (await exists(from)) await copyTree(from, path.join(project, 'src-tauri', name));
    else if (name !== 'gen' && name !== 'permissions' && name !== 'examples') throw new Error(`缺少构建输入：${from}`);
  }
  if (skipFrontend) await copyTree(path.join(root, 'dist'), path.join(project, 'dist'));
}

function cargoMetadata(project, env) {
  const args = ['metadata', '--locked', '--format-version', '1', '--filter-platform', target, '--manifest-path', path.join(project, 'src-tauri', 'Cargo.toml')];
  console.log(`> cargo ${args.join(' ')}`);
  const result = spawnSync('cargo', args, { cwd: project, env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'Cargo 无法使用隔离项目的 patch 锁文件。');
  const metadata = JSON.parse(result.stdout);
  const selected = metadata.packages.filter(pkg => pkg.name === 'wry');
  assert.equal(selected.length, 1, 'Cargo 解析出多个或没有 Wry 版本。');
  const wry = selected[0];
  assert.equal(wry.version, version);
  assert.equal(wry.source, null, 'Cargo 未选用本地 Wry patch。');
  assert.ok(samePath(wry.manifest_path, path.join(project, 'vendor', 'wry', 'Cargo.toml')), 'Cargo 未选用隔离项目中的 Wry。');
  const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]));
  const visited = new Set();
  function walk(id) {
    if (visited.has(id)) return;
    visited.add(id);
    const node = nodes.get(id);
    assert.ok(node, `Cargo 依赖图缺少节点：${id}`);
    for (const dependency of node.dependencies) walk(dependency);
  }
  walk(metadata.resolve.root);
  assert.ok(visited.has(wry.id), '诊断程序依赖图未使用本地 Wry。');
  return { id: wry.id, name: wry.name, version: wry.version, source: wry.source, manifestPath: wry.manifest_path };
}

async function validateInputs(skipFrontend) {
  assert.equal(process.platform, 'win32', '诊断构建需要 Windows。');
  assert.equal(process.arch, 'x64', '诊断构建需要 x64 Node.js。');
  assert.ok(samePath(await fs.realpath(process.cwd()), await fs.realpath(root)), `请从项目根目录运行脚本：${root}`);
  const manifest = await fs.readFile(path.join(root, 'src-tauri', 'Cargo.toml'), 'utf8');
  assert.match(manifest, /^name = "inkstone"\r?$/m, '当前目录不是 Inkstone 项目。');
  assert.match(manifest, /^startup-diagnostic\s*=/m, '项目尚未提供 startup-diagnostic feature。');
  assert.doesNotMatch(manifest, /^\[patch(?:\.|\])/m, '项目已有 Cargo patch，拒绝自动替换。');
  const hook = await fs.readFile(path.join(root, 'src-tauri', 'src', 'startup_trace.rs'), 'utf8');
  assert.match(hook, /pub\s+extern\s+"C"\s+fn\s+inkstone_startup_wry_event\s*\(\s*event:\s*u32\s*,\s*detail:\s*i32\s*\)/, '项目尚未提供 Wry 诊断 hook。');
  const lock = await fs.readFile(path.join(root, 'src-tauri', 'Cargo.lock'), 'utf8');
  const patchedLock = patchLock(lock);
  const location = await locateWry();
  const entries = await verifyWryCache(location);
  const originalModule = entries.find(entry => entry.relative === 'src/webview2/mod.rs').bytes.toString('utf8');
  const patchedModule = patchWry(originalModule);
  parseRust(patchedModule);
  if (skipFrontend) await checkFrontend(path.join(root, 'dist'));
  return { manifest, lock, patchedLock, location, entries, originalModule, patchedModule };
}

async function main() {
  const args = process.argv.slice(2);
  assert.ok(args.every(arg => ['--check', '--skip-frontend', '--help'].includes(arg)) && new Set(args).size === args.length, '用法：node scripts/build-startup-diagnostic.mjs [--skip-frontend] [--check]');
  if (args.includes('--help')) {
    console.log('在项目根目录运行：node scripts/build-startup-diagnostic.mjs [--skip-frontend] [--check]\n默认在临时隔离项目中构建诊断前端和诊断 EXE。--skip-frontend 要求工作区 dist 已启用 VITE_INKSTONE_STARTUP_DIAGNOSTIC=1。--check 仅读取并校验，不构建。');
    return;
  }
  const skipFrontend = args.includes('--skip-frontend');
  const inputs = await validateInputs(skipFrontend);
  console.log(`Wry ${version} 源码、crate 校验和及所有补丁位置已校验：${inputs.location.source}`);
  if (args.includes('--check')) {
    console.log('静态检查通过；未创建构建目录或运行构建。成功回调 HRESULT 统一记录为 0。');
    return;
  }

  const tempRoot = await fs.realpath(os.tmpdir());
  assert.ok(!within(await fs.realpath(root), tempRoot), `临时目录位于项目内，请将 TEMP 指向项目外：${tempRoot}`);
  const scratch = await fs.mkdtemp(path.join(tempRoot, 'inkstone-startup-diagnostic-'));
  const project = path.join(scratch, 'project');
  const artifacts = path.join(scratch, 'artifacts');
  const auditFile = path.join(scratch, 'audit.json');
  const audit = {
    status: 'preparing', createdAt: new Date().toISOString(), root, scratch, target,
    features: ['custom-protocol', 'startup-diagnostic'], skipFrontend,
    wry: { version, registrySource, registryArchive: inputs.location.archive, registrySourceDirectory: inputs.location.source, crateSha256: expectedCrateSha256, moduleSha256: sha256(inputs.originalModule), patchedModuleSha256: sha256(inputs.patchedModule), callbackSuccessHresult: 'normalized to 0 by webview2-com', callbackFailureHresult: 'original error code' },
    originalLockSha256: sha256(inputs.lock), patchedLockSha256: sha256(inputs.patchedLock),
    events: { 1: 'environment.request', 2: 'environment.callback', 3: 'environment.request.failed', 4: 'controller.request (1 options, 0 legacy)', 5: 'controller.callback', 6: 'controller.request.failed' },
  };
  const saveAudit = () => fs.writeFile(auditFile, `${JSON.stringify(audit, null, 2)}\n`);
  console.log(`隔离目录：${scratch}`);
  try {
    await createSnapshot(project, skipFrontend);
    const snapshotManifest = await fs.readFile(path.join(project, 'src-tauri', 'Cargo.toml'), 'utf8');
    const snapshotLock = await fs.readFile(path.join(project, 'src-tauri', 'Cargo.lock'), 'utf8');
    assert.equal(snapshotManifest, inputs.manifest, '复制期间 Cargo.toml 发生变化，请重新运行。');
    assert.equal(snapshotLock, inputs.lock, '复制期间 Cargo.lock 发生变化，请重新运行。');
    await fs.writeFile(path.join(scratch, 'Cargo.original.lock'), inputs.lock);
    await fs.writeFile(path.join(project, 'src-tauri', 'Cargo.lock'), inputs.patchedLock);
    await fs.writeFile(path.join(project, 'src-tauri', 'Cargo.toml'), `${inputs.manifest.trimEnd()}\n\n[patch.crates-io]\nwry = { path = "../vendor/wry" }\n`);
    for (const entry of inputs.entries) {
      const destination = path.join(project, 'vendor', 'wry', ...entry.relative.split('/'));
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, entry.relative === 'src/webview2/mod.rs' ? inputs.patchedModule : entry.bytes);
    }
    audit.projectSnapshot = await treeIdentity(project);
    await saveAudit();

    const env = msvcEnvironment();
    env.CARGO_TARGET_DIR = path.join(scratch, 'target');
    if (!skipFrontend) {
      const modules = path.join(root, 'node_modules');
      assert.ok(await exists(modules), '缺少 node_modules，请先安装项目锁定的依赖。');
      await verifyNpmDependencies(project, modules);
      await linkNpmDependencies(modules, path.join(project, 'node_modules'));
      run(process.execPath, [await npmCli(), 'run', 'build'], { cwd: project, env: { ...env, VITE_INKSTONE_STARTUP_DIAGNOSTIC: '1' } });
    }
    audit.frontend = await checkFrontend(path.join(project, 'dist'));
    audit.wry.resolved = cargoMetadata(project, env);
    assert.equal(await fs.readFile(path.join(project, 'src-tauri', 'Cargo.lock'), 'utf8'), inputs.patchedLock, 'Cargo 改动了隔离锁文件。');
    audit.status = 'building';
    await saveAudit();
    const buildArgs = ['build', '--release', '--target', target, '--features', 'custom-protocol,startup-diagnostic', '--manifest-path', path.join(project, 'src-tauri', 'Cargo.toml'), '--locked', '--bin', 'inkstone'];
    audit.cargoBuildArgs = buildArgs;
    run('cargo', buildArgs, { cwd: project, env });
    assert.equal(await fs.readFile(path.join(project, 'src-tauri', 'Cargo.lock'), 'utf8'), inputs.patchedLock, '构建期间隔离锁文件发生变化。');
    const built = path.join(scratch, 'target', target, 'release', 'inkstone.exe');
    const bytes = await fs.readFile(built);
    assert.equal(bytes.subarray(0, 2).toString('ascii'), 'MZ', '构建产物不是 Windows PE。');
    const pe = bytes.readUInt32LE(0x3c);
    assert.equal(bytes.readUInt32LE(pe), 0x4550, '构建产物缺少 PE 签名。');
    assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, '构建产物不是 x64。');
    assert.equal(bytes.readUInt16LE(pe + 24 + 68), 2, '构建产物不是 Windows GUI 程序。');
    await fs.mkdir(artifacts, { recursive: true });
    const exe = path.join(artifacts, 'Inkstone-startup-diagnostic.exe');
    const digest = sha256(bytes);
    await fs.copyFile(built, exe);
    assert.equal(sha256(await fs.readFile(exe)), digest, '复制的诊断 EXE 哈希不符。');
    const shaFile = `${exe}.sha256`;
    await fs.writeFile(shaFile, `${digest}  ${path.basename(exe)}\n`);
    audit.status = 'complete';
    audit.exe = { path: exe, sha256: digest, bytes: bytes.length, sha256File: shaFile };
    await saveAudit();
    console.log(`诊断 EXE：${exe}\nSHA-256：${digest}\n哈希文件：${shaFile}\n审计文件：${auditFile}\n带 patch 的锁文件：${path.join(project, 'src-tauri', 'Cargo.lock')}`);
  } catch (error) {
    audit.status = 'failed';
    audit.error = error.message;
    await saveAudit().catch(() => {});
    throw error;
  }
}

const invoked = process.argv[1] && samePath(fileURLToPath(import.meta.url), process.argv[1]);
if (invoked) main().catch(error => {
  console.error(`诊断构建失败：${error.message}`);
  process.exitCode = 1;
});
