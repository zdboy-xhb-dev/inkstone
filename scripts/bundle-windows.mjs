// SPDX-License-Identifier: MIT
// Windows release repack. Run from a checkout with npm ci and the Tauri NSIS cache.
// node scripts/bundle-windows.mjs --exe Inkstone.exe --notices THIRD_PARTY_NOTICES.txt --bootstrapper MicrosoftEdgeWebview2Setup.exe --out fresh-output
// Obtain the bootstrapper from https://go.microsoft.com/fwlink/p/?LinkId=2124703
// For a newer signed bootstrapper or a rebuilt app, pass the independently verified SHA-256 explicitly.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({ options: Object.fromEntries([
  'root', 'exe', 'notices', 'bootstrapper', 'out', 'exe-sha256', 'bootstrapper-sha256', 'nsis', 'sevenzip'
].map(name => [name, { type: 'string' }])) });
for (const name of ['exe', 'notices', 'bootstrapper', 'out']) assert(args[name], `Missing --${name}`);
assert.equal(process.platform, 'win32');
const overlay = dirname(dirname(fileURLToPath(import.meta.url)));
const root = resolve(args.root ?? overlay);
const out = resolve(args.out);
const config = join(overlay, 'src-tauri', 'tauri.conf.json');
const hook = join(overlay, 'src-tauri', 'windows', 'webview2.nsh');
const cli = join(root, 'node_modules', '@tauri-apps', 'cli');
const nsis = resolve(args.nsis ?? join(process.env.LOCALAPPDATA, 'tauri', 'NSIS'));
const sevenZip = resolve(args.sevenzip ?? join(process.env.ProgramFiles, '7-Zip', '7z.exe'));
const read = file => readFileSync(file, 'utf8');
const hash = (file, alg = 'sha256') => createHash(alg).update(readFileSync(file)).digest('hex');
const copy = (from, to) => {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to, constants.COPYFILE_EXCL);
  assert.equal(hash(to), hash(from));
};
const appHash = (args['exe-sha256'] ?? '53ae420194f30056989c2c3193526a56d244dcf423e12ae79eadff4f7bcbc0c1').toLowerCase();
const msHash = (args['bootstrapper-sha256'] ?? 'aa0d34bc63ae42c4f6164c2ee6ecfdf573004a2d073234ef23394a8d8ada2577').toLowerCase();
const exe = resolve(args.exe), notices = resolve(args.notices), bootstrapper = resolve(args.bootstrapper);
assert.equal(hash(exe), appHash, 'App SHA-256 mismatch');
assert.equal(hash(bootstrapper), msHash, 'Bootstrapper SHA-256 mismatch');
assert(statSync(notices).isFile() && statSync(notices).size > 0, 'Notices must be nonempty');
const image = readFileSync(exe), pe = image.readUInt32LE(60);
assert.equal(image.readUInt32LE(pe), 0x4550);
assert.equal(image.readUInt16LE(pe+4), 0x8664, 'Expected an x64 executable');
assert.equal(JSON.parse(read(join(cli, 'package.json'))).version, '2.12.6', 'Recheck the NSIS template before upgrading Tauri CLI');
assert.equal(hash(join(nsis, 'NSIS.exe'), 'sha1'), '6d45d4e8ccf18fe1fdac9164058f356102a2ecf2');
assert.equal(hash(join(nsis, 'Plugins/x86-unicode/additional/nsis_tauri_utils.dll'), 'sha1'), '75197fee3c6a814fe035788d1c34ead39349b860');
assert.equal(hash(join(nsis, 'Bin/makensis.exe')), '65343c225ec88393cc4453b0963caf63f763f42f48cb55736d51893ff2e29d4a');
assert(statSync(sevenZip).isFile());
const cfg = JSON.parse(read(config));
assert.equal(cfg.bundle.windows.webviewInstallMode.type, 'embedBootstrapper');
assert.equal(cfg.bundle.windows.nsis.installerHooks, 'windows/webview2.nsh');
assert.equal(cfg.build.beforeBundleCommand, undefined);
assert.equal(cfg.version, JSON.parse(read(join(root, 'package.json'))).version);
const project = join(out, 'project'), target = join(out, 'target'), tmp = join(out, 'tmp');
const triple = 'x86_64-pc-windows-msvc';
const release = join(target, triple, 'release'), tools = join(target, '.tauri');
const env = { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp, CARGO_TARGET_DIR: target,
  CARGO_HOME: join(out, 'cargo'), CARGO_NET_OFFLINE: 'true' };
for (const key of ['TAURI_CONFIG', 'TAURI_DEV', 'TAURI_APP_PATH', 'TAURI_FRONTEND_PATH', 'NODE_OPTIONS']) delete env[key];
function run(command, argv, extra = {}) {
  const result = spawnSync(command, argv, { cwd: project, env: { ...env, ...extra }, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `Failed: ${command}`);
}
function verifyMicrosoft(file) {
  assert.equal(hash(file), msHash);
  run(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $sig = Get-AuthenticodeSignature -LiteralPath $env:INKSTONE_MS_BOOTSTRAPPER
    if ($sig.Status -ne 'Valid' -or $sig.SignatureType -ne 'Authenticode' -or $sig.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') { throw 'Invalid Microsoft signature' }
    Write-Output ($sig.Status.ToString() + ' ' + $sig.SignerCertificate.Subject + ' ' + $sig.SignerCertificate.Thumbprint)
  `], { INKSTONE_MS_BOOTSTRAPPER: file });
}

// Repack a verified EXE using a disposable copy of the Cargo metadata and resources.
mkdirSync(out); // No reuse of a prior target, output, or unpacked directory.
for (const dir of [project, tmp, env.CARGO_HOME]) mkdirSync(dir);
for (const file of ['package.json', 'assets/inkstone.ico', 'assets/inkstone.png',
  'assets/inkstone-about.ico', 'assets/inkstone-document.ico', 'LICENSE',
  'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/build.rs', 'src-tauri/src/main.rs']) {
  copy(join(root, file), join(project, file));
}
cpSync(join(root, 'src-tauri/examples'), join(project, 'src-tauri/examples'), { recursive: true });
copy(config, join(project, 'src-tauri/tauri.conf.json'));
copy(hook, join(project, 'src-tauri/windows/webview2.nsh'));
copy(join(overlay, 'src-tauri/windows/markdown.nsh'), join(project, 'src-tauri/windows/markdown.nsh'));
copy(notices, join(project, 'THIRD_PARTY_NOTICES.txt'));
copy(exe, join(release, 'Inkstone.exe'));
const msName = 'MicrosoftEdgeWebview2Setup.exe';
copy(bootstrapper, join(tools, msName));
verifyMicrosoft(join(tools, msName));
cpSync(nsis, join(tools, 'NSIS'), { recursive: true });
run(process.execPath, [join(cli, 'tauri.js'), 'bundle', '--target', triple, '--bundles', 'nsis', '--ci',
  '--no-sign', '--no-binary-patching', '--features', 'custom-protocol,native-startup',
  '--config', config, '--config', JSON.stringify({ bundle: { useLocalToolsDir: true } }), '-v']);

const script = read(join(release, 'nsis/x64/installer.nsi'));
const webview = script.slice(script.indexOf('Section WebView2'), script.indexOf('!insertmacro NSIS_HOOK_PREINSTALL'));
assert.match(webview, /ReadRegStr \$4 HKLM "SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate/);
assert.match(webview, /ReadRegStr \$4 HKCU .*"pv"/);
assert(webview.includes('${If} $UpdateMode <> 1') && webview.includes('Section Install'));
assert(!/\b(StrCpy|Pop|IntOp) \$4\b/.test(webview), 'Recheck the hook input register');
const name = `Inkstone_${cfg.version}_x64-setup.exe`;
const installer = join(release, 'bundle/nsis', name);
const unpacked = join(out, 'unpacked');
mkdirSync(unpacked);
run(sevenZip, ['t', '-bd', installer]);
run(sevenZip, ['x', '-bd', '-aos', `-o${unpacked}`, installer]);
for (const [file, expected] of [['Inkstone.exe', appHash], ['LICENSE', hash(join(root, 'LICENSE'))], ['THIRD_PARTY_NOTICES.txt', hash(notices)]]) {
  assert.equal(hash(join(unpacked, file)), expected, `Mismatch: ${file}`);
}
const embedded = readdirSync(unpacked, { recursive: true }).filter(file => file.toLowerCase().endsWith(msName.toLowerCase()));
assert(embedded.length > 0, 'No embedded WebView2 bootstrapper');
for (const file of embedded) verifyMicrosoft(join(unpacked, file));
copy(installer, join(out, name));
console.log(JSON.stringify({ name, bytes: statSync(installer).size, sha256: hash(installer), appHash,
  bootstrapper: msHash, notices: hash(notices) }, null, 2));
