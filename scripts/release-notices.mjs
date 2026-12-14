import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = 'src-tauri/Cargo.toml';
const output = path.join(root, 'THIRD_PARTY_NOTICES.txt');
const divider = '\n========================================================================\nTAURI 2 WINDOWS X64 DEPENDENCY NOTICES\n';
const licenseFile = /^(?:licen[cs]e|copying|notice|ofl|unlicense|copyright)(?:[_. -].*)?$/i;
const orderByName = (left, right) => left.name.localeCompare(right.name, 'en') || left.version.localeCompare(right.version, 'en');

const licenseDir = path.join(root, 'scripts', 'licenses');
const readText = async file => (await fs.readFile(file, 'utf8')).replace(/\r\n/g, '\n');
const webviewSource = revision => ['webview2-rs-MIT.txt', `https://github.com/wravery/webview2-rs/blob/${revision}/LICENSE`];
const webviewRelease = webviewSource('edc2caf886175ccaebe86078c9cfe1ae2a187328');
// These crates declare their license in Cargo.toml but omit its text from the archive.
const supplements = new Map([
  ['alloc-stdlib@0.3.0', ['alloc-stdlib-BSD-3-Clause.txt', 'https://github.com/dropbox/rust-alloc-no-stdlib/blob/0a81fd6928ea3b33c8cd484aa4575d50ffb98012/LICENSE']],
  ['clipboard-win@5.4.3', ['clipboard-win-BSL-1.0.txt', 'https://github.com/DoumanAsh/clipboard-win/blob/ed27008ae5d1f10cfbb266de039f0fb35fd05a56/LICENSE']],
  ['mac@0.1.1', ['Apache-2.0.txt', 'https://www.apache.org/licenses/LICENSE-2.0.txt', 'Apache-2.0 option from https://docs.rs/crate/mac/0.1.1/source/README.md']],
  ['selectors@0.38.0', ['MPL-2.0.txt', 'https://www.mozilla.org/MPL/2.0/', 'Source code: https://crates.io/crates/selectors/0.38.0']],
  ['webview2-com@0.39.1', webviewRelease],
  ['webview2-com-macros@0.8.1', webviewSource('dffa41a8a46d3f5565eefbff2de57d38d399f158')],
  ['webview2-com-sys@0.39.1', webviewRelease],
]);

async function supplement(id, directory, header) {
  if (id === 'fastdom@1.0.12' || id === 'strictdom@1.0.1') {
    const readme = await readText(path.join(directory, 'README.md'));
    const text = readme.split('\n## License\n')[1]?.split('\n## ')[0].trim();
    assert.ok(text?.startsWith('(The MIT License)') && text.endsWith('DEALINGS IN THE SOFTWARE.'), `${id} 的 MIT 许可段不完整`);
    header.push(`Source: https://unpkg.com/${id}/README.md`, `\n--- README.md (License) ---\n${text}`);
    return;
  }
  if (id === 'match_token@0.35.0') {
    const html = rustPackages.find(pkg => pkg.name === 'html5ever' && pkg.version === '0.35.0');
    assert.ok(html, '缺少同版本 html5ever 的项目许可证');
    const revision = '6db7bbf1c4dfaecd28731950d427e40c8b911bef';
    for (const dir of [directory, html.directory]) {
      const origin = JSON.parse(await readText(path.join(dir, '.cargo_vcs_info.json')));
      assert.equal(origin.git.sha1, revision, 'match_token 和 html5ever 必须来自已核实的同一提交');
    }
    for (const file of ['LICENSE-MIT', 'LICENSE-APACHE']) {
      header.push(`Source: https://github.com/servo/html5ever/blob/${revision}/html5ever/${file}`,
        `\n--- ${file} ---\n${(await readText(path.join(html.directory, file))).trimEnd()}`);
    }
    return;
  }
  const entry = supplements.get(id);
  assert.ok(entry, `${id} 缺少许可证原文，请核实上游许可并更新补充清单。`);
  const [file, source, note] = entry;
  const text = (await readText(path.join(licenseDir, file))).trimEnd();
  assert.ok(text.length > 0, `${file} 为空`);
  if (note) header.push(note);
  header.push(`Source: ${source}`, `\n--- ${file} ---\n${text}`);
}

async function notice({ name, version, license, directory, repository, licensePath }) {
  const header = [`${name}@${version}`, `License: ${license || 'See package license files'}`];
  if (repository) header.push(`Repository: ${repository}`);
  const sources = (await fs.readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && licenseFile.test(entry.name))
    .map(entry => entry.name);
  if (licensePath && !sources.includes(licensePath)) sources.push(licensePath);
  if (!sources.length) await supplement(`${name}@${version}`, directory, header);
  for (const filename of sources.sort()) {
    header.push(`\n--- ${filename} ---\n${(await readText(path.resolve(directory, filename))).trimEnd()}`);
  }
  return header.join('\n');
}

const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
const npmPackages = [];
for (const [location, dependency] of Object.entries(lock.packages)) {
  if (!location || dependency.dev) continue;
  const directory = path.join(root, location);
  const meta = await fs.readFile(path.join(directory, 'package.json'), 'utf8').then(JSON.parse).catch(error => {
    if (dependency.optional && error.code === 'ENOENT') return null;
    throw error;
  });
  if (!meta) continue;
  assert.equal(meta.version, dependency.version, `运行 npm ci 以安装锁文件中的 ${meta.name}`);
  npmPackages.push({ name: meta.name, version: meta.version, license: dependency.license || meta.license,
    directory, repository: typeof meta.repository === 'string' ? meta.repository : meta.repository?.url });
}

const rust = JSON.parse(execFileSync('cargo', [
  'metadata', '--manifest-path', manifest, '--locked', '--format-version', '1', '--filter-platform', 'x86_64-pc-windows-msvc',
], { cwd: root, encoding: 'utf8', maxBuffer: 24 * 1024 * 1024, windowsHide: true }));
const rustPackages = rust.packages.filter(pkg => pkg.source).map(pkg => ({
  name: pkg.name, version: pkg.version, license: pkg.license, repository: pkg.repository,
  licensePath: pkg.license_file, directory: path.dirname(pkg.manifest_path),
}));
const documents = [];
for (const [label, packages] of [['Frontend npm runtime dependency graph', npmPackages], ['Rust Windows dependency graph, including build dependencies', rustPackages]]) {
  documents.push(label);
  for (const info of packages.sort(orderByName)) documents.push(await notice(info));
}
const legacy = await readText(path.join(licenseDir, 'legacy-notices.txt'));
const generated = `${legacy}${divider}\nThe preceding Inkstone 0.3.8 notices are retained for the legacy reference sources. The Tauri release uses the Windows system WebView2 runtime.\n\n${documents.join('\n\n========================================================================\n\n')}\n`;
if (process.argv.includes('--check')) {
  assert.ok((await readText(output)) === generated, '许可证声明与当前依赖不一致。运行 node scripts/release-notices.mjs 更新。');
} else {
  await fs.writeFile(output, generated);
}
console.log(`Tauri Windows notices: ${npmPackages.length} npm runtime package entries and ${rustPackages.length} Rust package entries.`);
