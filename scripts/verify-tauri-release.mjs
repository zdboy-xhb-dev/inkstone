import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const target = 'x86_64-pc-windows-msvc';
const manifest = 'src-tauri/Cargo.toml';
const targetDir = path.join(root, 'src-tauri', 'target');
const sizeLimit = 100_000_000;
const read = async file => JSON.parse(await fs.readFile(path.join(root, file), 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const pathExists = file => fs.access(file).then(() => true, () => false);
const argumentsText = (file, args) => [file, ...args].map(value => /\s/.test(value) ? JSON.stringify(value) : value).join(' ');
const commands = [];
let evidence;
let env;

function command(file, args, options = {}) {
  return execFileSync(file, args, { cwd: root, env, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, ...options });
}

async function run(name, file, args, options = {}) {
  const commandLine = argumentsText(file, args);
  const filename = path.join(evidence, `${name}.log`);
  console.log(`\n[${name}] ${commandLine}`);
  const log = await fs.open(filename, 'w');
  const record = { name, command: commandLine, log: path.basename(filename), exitCode: null };
  commands.push(record);
  try {
    const child = spawn(file, args, { cwd: root, env, windowsHide: true, stdio: ['ignore', log.fd, log.fd], ...options });
    [record.exitCode, record.signal] = await once(child, 'exit');
  } finally {
    await log.close();
  }
  const text = await fs.readFile(filename, 'utf8');
  const lines = text.trimEnd().split(/\r?\n/);
  console.log(lines.slice(record.exitCode === 0 ? -10 : -28).join('\n'));
  assert.equal(record.exitCode, 0, `失败：${commandLine}（${filename}）`);
  return text;
}

async function msvcEnvironment() {
  const programFilesX86 = process.env['ProgramFiles(x86)'];
  assert.ok(programFilesX86, '找不到 Windows ProgramFiles(x86)。');
  const vswhere = path.join(programFilesX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  assert.ok(await pathExists(vswhere), '需要带 C++ x64 工具的 Visual Studio 2022 或 Build Tools。');
  const installation = command(vswhere, [
    '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath', '-utf8',
  ]).trim();
  assert.ok(installation, 'vswhere 未找到已安装的 Visual C++ x64 工具。');
  const bat = path.join(installation, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  const text = command('cmd.exe', ['/d', '/u', '/s', '/c', `""${bat}" >nul && set"`], { windowsVerbatimArguments: true, encoding: 'utf16le' });
  const vars = Object.fromEntries(text.split(/\r?\n/).flatMap(line => {
    const separator = line.indexOf('=');
    return separator > 0 ? [[line.slice(0, separator).toUpperCase(), line.slice(separator + 1)]] : [];
  }));
  assert.equal(vars.VSCMD_ARG_TGT_ARCH, 'x64');
  assert.ok(vars.WINDOWSSDKDIR, '需要 Windows SDK。');
  return vars;
}

async function identify(file) {
  const bytes = await fs.readFile(file);
  assert.equal(bytes.subarray(0, 2).toString(), 'MZ');
  const header = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.readUInt32LE(header), 0x4550);
  const machine = bytes.readUInt16LE(header + 4).toString(16);
  assert.equal(bytes.readUInt16LE(header + 24 + 68), 2, `${path.basename(file)} 必须是 Windows GUI 程序。`);
  const version = JSON.parse(command('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); (Get-Item -LiteralPath $env:INKSTONE_PE_INPUT).VersionInfo | Select-Object ProductName,ProductVersion,FileVersion | ConvertTo-Json -Compress',
  ], { env: { ...env, INKSTONE_PE_INPUT: file } }));
  return { file: path.basename(file), bytes: bytes.length, sha256: hash(bytes), machine, ...version };
}

async function sameFile(file, expected) {
  const bytes = await fs.readFile(file);
  assert.equal(bytes.length, expected.bytes, `${file} 大小不一致。`);
  assert.equal(hash(bytes), expected.sha256, `${file} SHA-256 不一致。`);
}

async function directoryFiles(directory, prefix = '') {
  const files = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (entry.isDirectory()) files.push(...await directoryFiles(path.join(directory, entry.name), name + '/'));
    else if (entry.isFile()) files.push(name);
    else throw new Error(`拒绝打包非普通文件 ${name}`);
  }
  return files.sort();
}

async function digestDirectory(directory) {
  const entries = [];
  for (const file of await directoryFiles(directory)) {
    const contents = await fs.readFile(path.join(directory, file));
    entries.push({ file, bytes: contents.length, sha256: hash(contents) });
  }
  return { files: entries, bytes: entries.reduce((size, entry) => size + entry.bytes, 0), sha256: hash(JSON.stringify(entries)) };
}

async function publish(from, destination) {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const runId = path.basename(evidence).slice('tauri-release-'.length);
  const output = await pathExists(destination) ? `${destination}-${runId}` : destination;
  await fs.rename(from, output);
  return output;
}

async function main() {
  assert.equal(process.platform, 'win32', '发行验收需要 Windows x64 与交互式桌面。');
  assert.equal(process.arch, 'x64', '请使用 Windows x64 Node.js。');
  await fs.mkdir(path.join(root, 'test-results'), { recursive: true });
  evidence = await fs.mkdtemp(path.join(root, 'test-results', 'tauri-release-'));
  console.log(`验证证据目录 ${evidence}`);
  env = await msvcEnvironment();
  env.CARGO_TARGET_DIR = targetDir;
  env.NO_PROXY = [process.env.NO_PROXY, 'localhost', '127.0.0.1', '.localhost', 'registry.npmjs.org', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'].filter(Boolean).join(',');
  for (const key of ['TAURI_CONFIG', 'TAURI_DEV', 'INKSTONE_TEST_DEPENDENCIES', 'NODE_OPTIONS', 'WEBVIEW2_BROWSER_EXECUTABLE_FOLDER', 'WEBVIEW2_USER_DATA_FOLDER', 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS']) delete env[key];
  const pkg = await read('package.json');
  const lock = await read('package-lock.json');
  const config = await read('src-tauri/tauri.conf.json');
  const version = pkg.version;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(config.version, version);
  assert.deepEqual(config.bundle.windows.webviewInstallMode, { type: 'embedBootstrapper', silent: true });
  assert.equal(config.bundle.windows.nsis.installMode, 'currentUser');
  assert.deepEqual(config.bundle.windows.nsis.languages, ['SimpChinese', 'English']);
  assert.equal(config.bundle.windows.nsis.installerHooks, 'windows/webview2.nsh');
  assert.ok(await pathExists(path.join(root, 'src-tauri', config.bundle.windows.nsis.installerHooks)));
  assert.deepEqual(config.bundle.fileAssociations.flatMap(item => item.ext).sort(), ['html', 'htm', 'mermaid', 'mmd', 'txt', 'xmind'].sort());
  const markdown = await fs.readFile(path.join(root, 'src-tauri/windows/markdown.nsh'), 'utf8');
  assert.deepEqual([...markdown.matchAll(/!insertmacro InkstoneMarkdownExtension "([^"]+)"/g)].map(m => m[1]), ['md', 'markdown', 'mdown', 'mkd']);
  const api = pkg.dependencies['@tauri-apps/api'];
  const cli = pkg.devDependencies['@tauri-apps/cli'];
  const tauri = (await fs.readFile(path.join(root, 'src-tauri/Cargo.lock'), 'utf8')).match(/name = "tauri"\r?\nversion = "([^\"]+)"/)?.[1];
  assert.equal(api, tauri);
  for (const [name, expected] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.equal(lock.packages[`node_modules/${name}`]?.version, expected, `npm 锁文件未锁定 ${name}`);
    assert.equal((await read(`node_modules/${name}/package.json`)).version, expected, `请先执行 npm ci，恢复锁定的 ${name}`);
  }
  const npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  assert.ok(await pathExists(npmCli), '当前 Node 缺少 npm。');
  const browserOverride = env.INKSTONE_TEST_BROWSER || env.INKSTONE_TEST_CHROMIUM;
  const browserCandidates = browserOverride ? [browserOverride] : [
    ...[env['PROGRAMFILES(X86)'], env.PROGRAMFILES, env.LOCALAPPDATA].filter(Boolean).flatMap(directory => [
      path.join(directory, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(directory, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]),
    chromium.executablePath(),
  ];
  let browser;
  for (const candidate of browserCandidates) {
    if (await pathExists(candidate)) { browser = candidate; break; }
  }
  assert.ok(browser, '找不到 Chromium。请安装 Edge、Chrome 或 Playwright Chromium，或设置 INKSTONE_TEST_BROWSER。');
  const zip = env.INKSTONE_7ZIP || path.join(env.PROGRAMFILES, '7-Zip', '7z.exe');
  assert.ok(await pathExists(zip), '需要 7-Zip，或用 INKSTONE_7ZIP 指定 7z.exe。');
  for (const tool of ['pdftotext', 'pdfinfo', 'pdfimages', 'pdftoppm']) {
    command(tool, ['-v'], { stdio: 'ignore' });
  }
  env.INKSTONE_TEST_BROWSER = browser;
  env.INKSTONE_TEST_CHROMIUM = browser;
  env.INKSTONE_TEST_PDF = path.join(evidence, 'formats-browser.pdf');
  env.INKSTONE_TEST_LAYOUT_DIR = path.join(evidence, 'layout');
  const node = (name, ...args) => run(name, process.execPath, args);
  const npm = (name, ...args) => node(name, npmCli, ...args);
  const cargo = (name, ...args) => run(name, 'cargo', [...args, '--manifest-path', manifest, '--locked']);
  const cliExpected = await npm('tauri-version', 'run', 'tauri', '--', '--version');
  assert.ok(cliExpected.includes(`tauri-cli ${cli}`));
  await node('third-party-notices', 'scripts/release-notices.mjs', '--check');
  await npm('production-build', 'run', 'tauri', '--', 'build', '--target', target, '--features', 'native-startup', '--bundles', 'nsis', '--ci', '--no-sign', '--no-binary-patching', '--', '--locked');
  const frontend = await digestDirectory(path.join(root, 'dist'));
  assert.ok(frontend.files.some(entry => entry.file === 'index.html'));
  const frontendTests = await npm('npm-test', 'test');
  assert.match(frontendTests, /^# fail 0$/m);
  assert.ok(Number(frontendTests.match(/^# pass (\d+)$/m)?.[1]) >= 61, '前端全量回归数量不足。');
  const rustTests = await cargo('cargo-test', 'test');
  assert.ok(Number(rustTests.match(/test result: ok\. (\d+) passed/)?.[1]) >= 19, 'Rust 全量回归数量不足。');
  await node('markdown-buffer', 'tests/markdown-buffer.mjs');
  await node('app-editor', 'tests/app-editor.mjs');
  await node('i18n-ui', 'tests/i18n-ui.mjs');
  await node('formats-browser', 'tests/formats-browser.mjs');
  await node('mermaid-workspace', 'tests/mermaid-workspace-browser.mjs');
  await run('offline-code-highlight', process.execPath, ['tests/code-highlight.mjs'], {
    env: { ...env, INKSTONE_CHECK_INTEGRATED_FENCE: '1', INKSTONE_TEST_TEMPORARY_FENCE_HOOK: '' },
  });
  await run('editor-behavior', process.execPath, ['tests/editor-behavior.mjs'], {
    env: { ...env, INKSTONE_TEST_OUTPUT: path.join(evidence, 'editor-behavior') },
  });
  await cargo('qa-build', 'build', '--target', target, '--features', 'custom-protocol,qa');
  const qa = path.join(evidence, 'qa', 'inkstone.exe');
  await fs.mkdir(path.dirname(qa));
  await fs.copyFile(path.join(targetDir, target, 'debug', 'inkstone.exe'), qa);
  await node('webview2-host', 'src-tauri/tests/windows-host.mjs', qa);
  await node('webview2-txt', 'tests/tauri-txt-reader.mjs', qa);
  await node('webview2-html', 'tests/tauri-html-document.mjs', qa);
  await node('webview2-recovery', 'tests/tauri-recovery.mjs', qa);
  await node('webview2-preferences-encoding', 'tests/tauri-preferences-encoding.mjs', qa, evidence);
  await node('webview2-directory-language', 'tests/tauri-directory-language.mjs', qa);
  const qaIntegrationLog = await node('webview2-document-integration', 'tests/tauri-document-integration.mjs', qa, evidence);
  const qaDirectory = JSON.parse(qaIntegrationLog.split(/\r?\n/, 1)[0]).evidence;
  const qaIntegrationFile = path.join(qaDirectory, 'results.json');
  const qaIntegration = JSON.parse(await fs.readFile(qaIntegrationFile, 'utf8'));
  assert.equal(qaIntegration.sha256, hash(await fs.readFile(qa)));
  assert.ok(qaIntegration.checks.length >= 8 && !qaIntegration.error);
  for (const suite of ['desktop', 'menus-settings', 'outline-long']) {
    await run(`webview2-${suite}`, process.execPath, [`tests/${suite}.mjs`], {
      env: { ...env, INKSTONE_TEST_TAURI: qa, INKSTONE_TEST_OUTPUT: path.join(evidence, suite) },
    });
  }

  const candidate = path.join(evidence, 'candidate');
  const portableName = 'Inkstone-win32-x64';
  const portable = path.join(candidate, portableName);
  const exeName = `${config.mainBinaryName}.exe`;
  const installerName = `Inkstone_${version}_x64-setup.exe`;
  const archiveName = `Inkstone_${version}_x64-portable.zip`;
  const release = path.join(targetDir, target, 'release');
  await fs.mkdir(portable, { recursive: true });
  await fs.copyFile(path.join(release, exeName), path.join(portable, exeName));
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.txt']) {
    await fs.copyFile(path.join(root, name), path.join(portable, name));
  }
  const manual = await pathExists(path.join(root, 'USAGE.md')) ? 'USAGE.md' : 'README.md';
  await fs.copyFile(path.join(root, manual), path.join(portable, 'README.md'));
  await fs.copyFile(path.join(release, 'bundle', 'nsis', installerName), path.join(candidate, installerName));
  const portableInfo = await digestDirectory(portable);
  assert.ok(portableInfo.bytes < sizeLimit, `便携目录 ${portableInfo.bytes} 字节达到大小上限 ${sizeLimit}。`);
  const app = await identify(path.join(portable, exeName));
  const installer = await identify(path.join(candidate, installerName));
  assert.ok(installer.bytes < sizeLimit, `安装包 ${installer.bytes} 字节达到大小上限 ${sizeLimit}。`);
  assert.equal(app.machine, '8664');
  assert.ok(['14c', '8664'].includes(installer.machine));
  for (const item of [app, installer]) {
    assert.equal(item.ProductName, config.productName);
    assert.ok([version, `${version}.0`].includes(item.ProductVersion), `产品版本不符：${item.ProductVersion}`);
    assert.ok([version, `${version}.0`].includes(item.FileVersion), `文件版本不符：${item.FileVersion}`);
  }

  const installed = path.join(evidence, 'nsis-contents');
  await fs.mkdir(installed);
  await run('nsis-contents', zip, ['x', '-y', `-o${installed}`, path.join(candidate, installerName), exeName, 'LICENSE', 'THIRD_PARTY_NOTICES.txt']);
  for (const file of portableInfo.files.filter(item => item.file !== 'README.md')) await sameFile(path.join(installed, file.file), file);
  assert.deepEqual(await identify(path.join(installed, exeName)), app);
  await run('portable-zip', zip, ['a', '-tzip', '-mx=5', '-mcu=on', archiveName, portableName], { cwd: candidate });
  const unpacked = path.join(evidence, 'portable-unpacked');
  await fs.mkdir(unpacked);
  await run('portable-unzip', zip, ['x', '-y', `-o${unpacked}`, path.join(candidate, archiveName)]);
  const extracted = path.join(unpacked, portableName);
  assert.deepEqual(await digestDirectory(extracted), portableInfo);
  const zipData = await fs.readFile(path.join(candidate, archiveName));
  assert.ok(zipData.length < sizeLimit, `便携 ZIP ${zipData.length} 字节达到大小上限 ${sizeLimit}。`);
  const extractedApp = path.join(extracted, exeName);
  await node('production-webview2', 'tests/tauri-production.mjs', extractedApp);
  const acceptanceLog = await node('production-acceptance', 'tests/tauri-release-acceptance.mjs', extractedApp, evidence);
  const { evidence: acceptanceDirectory } = JSON.parse(acceptanceLog.split(/\r?\n/, 1)[0]);
  const acceptanceFile = path.join(acceptanceDirectory, 'results.json');
  const acceptance = JSON.parse(await fs.readFile(acceptanceFile, 'utf8'));
  assert.equal(acceptance.sha256, app.sha256);
  assert.deepEqual(acceptance.checks.map(check => check.id), ['mixed', 'errors', 'diagram', 'xmind', 'txt', 'queue', 'print', 'mode']);
  assert.ok(acceptance.checks.every(check => check.passed));

  const performanceLog = await node('open-performance', 'tests/tauri-open-performance.mjs', extractedApp, evidence);
  const performanceDirectory = JSON.parse(performanceLog.split(/\r?\n/, 1)[0]).evidence;
  const performanceFile = path.join(performanceDirectory, 'results.json');
  const performanceReport = JSON.parse(await fs.readFile(performanceFile, 'utf8'));
  assert.equal(performanceReport.runs.find(item => item.label === 'candidate').sha256, app.sha256);

  const destination = path.join(root, 'release', version);
  const report = {
    result: '通过', version, target, tools: { node: process.version, tauri, api, cli }, evidence,
    locks: { npm: hash(await fs.readFile(path.join(root, 'package-lock.json'))), cargo: hash(await fs.readFile(path.join(root, 'src-tauri', 'Cargo.lock'))) },
    frontend: { files: frontend.files.length, bytes: frontend.bytes, sha256: frontend.sha256 },
    sizeLimit, portable: { directory: portableName, ...portableInfo, app },
    zip: { file: archiveName, bytes: zipData.length, sha256: hash(zipData) },
    installer: { ...installer, extractedAppSha256: app.sha256 },
    productionAcceptance: { results: path.relative(evidence, acceptanceFile), sha256: acceptance.sha256, passed: acceptance.checks.length },
    webview2Integration: { results: path.relative(evidence, qaIntegrationFile), sha256: qaIntegration.sha256, passed: qaIntegration.checks.length },
    openPerformance: { results: path.relative(evidence, performanceFile), baseline: performanceReport.baseline, sha256: app.sha256 },
    commands,
  };
  await fs.writeFile(path.join(candidate, 'verification.json'), JSON.stringify(report, null, 2) + '\n');
  const output = await publish(candidate, destination);
  console.log(`\n发行验收通过。便携展开 ${portableInfo.bytes}/${sizeLimit} 字节，产物 ${output}`);
  console.log(`生产 exe SHA-256 ${app.sha256} · NSIS SHA-256 ${installer.sha256}`);
}

try { await main(); }
catch (error) {
  if (evidence) await fs.writeFile(path.join(evidence, 'failure.json'), JSON.stringify({ error: error.stack, commands }, null, 2) + '\n');
  console.error(error.stack);
  process.exitCode = 1;
}
