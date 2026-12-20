import { selectSetting } from './settings-choice.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import iconv from 'iconv-lite';
import { openQaWindow, until } from './tauri-qa-session.mjs';
import { textLimit } from './tauri-release-fixtures.mjs';

const [binary, output, ...selected] = process.argv.slice(2);
assert.ok(binary && output, '用法：node tests/tauri-preferences-encoding.mjs <QA Inkstone.exe> <证据父目录> [preferences encodings]');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-prefs-codec-'));
const evidence = await fs.mkdtemp(path.join(path.resolve(output), 'qa-preferences-encoding-'));
const executable = await fs.realpath(binary);
const defaults = JSON.parse(await fs.readFile(new URL('../shared/preferences.json', import.meta.url), 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const reports = [];
const report = { root, evidence, executable, sha256: hash(await fs.readFile(executable)), reports };
console.log(JSON.stringify({ root, evidence, executable, sha256: report.sha256 }));

async function scenario(name, run) {
  if (selected.length && !selected.includes(name)) return;
  const profile = path.join(root, `${name}-profile`);
  const workspace = path.join(root, `${name}-workspace`);
  const processes = [];
  const start = async args => {
    const session = await openQaWindow(executable, { root, profile, workspace, args });
    processes.push(session);
    return session;
  };
  await fs.mkdir(workspace);
  try {
    const details = await run({ profile, workspace, start });
    const passed = !details.focusEscapes?.length;
    reports.push({ name, passed, details });
    console.log(`${passed ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(details)}`);
  } catch (error) {
    const diagnostic = inspect(error, { depth: 3 });
    reports.push({ name, passed: false, error: diagnostic });
    console.error(`FAIL ${name}\n${diagnostic}`);
    await processes.at(-1)?.page.screenshot({ path: path.join(evidence, `${name}-failure.png`), timeout: 3000 }).catch(() => {});
  } finally {
    for (const session of processes) await session.stop();
    await fs.writeFile(path.join(evidence, 'results.json'), JSON.stringify(report, null, 2) + '\n');
  }
}

const parts = [
  ['文件', [
    ['autoSave', '自动保存', true], ['autoSaveDelay', '自动保存等待时间', 3500, 3.5], ['saveOnSwitch', '切换文稿时保存', true],
    ['lineEnding', '保存时的换行符', 'crlf'], ['restoreLastFile', '重新打开上次的文稿', false], ['rememberRecent', '记住最近打开的文件', false], ['showHiddenFiles', '显示隐藏文件', true],
  ]],
  ['编辑器', [
    ['arrowScrollStep', '方向键滚动速度', 96], ['typewriter', '打字机模式', true], ['spellcheck', '拼写检查', true], ['markdownShortcuts', 'Markdown 输入快捷方式', false],
    ['pasteMarkdown', '粘贴时解析 Markdown', false], ['autoPairBrackets', '自动补全括号', false], ['autoPairQuotes', '自动补全引号', false], ['smartPunctuation', '智能标点', true],
    ['sourceLineNumbers', '显示源码行号', false], ['sourceWordWrap', '源码自动换行', false], ['sourceFontSize', '源码字号', 18], ['tabSize', 'Tab 缩进宽度', 4],
    ['copyMarkdownByDefault', '默认复制为 Markdown', true], ['lineWiseCopyCut', '未选中文字时复制或剪切整行', false],
  ]],
  ['图像', [
    ['imageInsertAction', '插入本地图片时', 'copy'], ['imageFolder', '素材目录', 'assets/images'], ['preferRelativeImages', '优先使用相对路径', false],
  ]],
  ['Markdown', [
    ['highlightEnabled', '高亮标记', false], ['superscriptEnabled', '上标', false], ['subscriptEnabled', '下标', false], ['markdownBullet', '无序列表标记', '+'],
  ]],
  ['导出', [
    ['exportPageSize', '纸张大小', 'Letter'], ['exportLandscape', '横向页面', true], ['exportMargin', '页边距', 25], ['exportFontSize', '正文字号', 13],
    ['exportPrintBackground', '打印背景颜色', false], ['exportIncludeTitle', '在内容前添加文稿名称', true], ['exportOpenAfter', '导出后打开文件', true],
  ]],
  ['外观', [
    ['theme', '主题', 'night'], ['fontFamily', '正文字体', 'sans'], ['fontSize', '正文字号', 21], ['lineHeight', '正文行高', 2.2], ['contentWidth', '正文最大宽度', 900],
    ['codeFontFamily', '代码字体', 'Consolas'], ['codeFontSize', '代码块字号', 17], ['underlineLinks', '显示链接下划线', false], ['headingAutoNumber', '标题自动编号', true],
    ['showToolbar', '显示格式工具栏', false], ['showOutline', '显示本页大纲', false], ['showStatusBar', '显示状态栏', false], ['showWordCount', '显示字数统计', false], ['wordsPerMinute', '每分钟阅读字数', 320],
  ]],
  ['通用', [['autoHideMenuBar', '自动隐藏菜单栏', true], ['alwaysOnTop', '窗口始终置顶', true], ['uiLanguage', '界面语言', 'zh-CN']]],
];

await scenario('preferences', async ({ profile, workspace, start }) => {
  const original = '# 设置与菜单回归\n\n原文保持一致。\n\n## 下一节\n';
  const filename = path.join(workspace, '设置与菜单.md');
  await fs.writeFile(filename, original);
  await fs.writeFile(path.join(workspace, '.仅启用后显示.md'), '# 隐藏文件\n');
  const oldKeys = Object.keys(defaults);
  const expected = Object.fromEntries(parts.flatMap(([, fields]) => fields.map(([key, , value]) => [key, value])));
  assert.deepEqual(Object.keys(expected).sort(), oldKeys.sort());
  for (const key of oldKeys) assert.notEqual(expected[key], defaults[key], key);
  let session = await start([filename]);
  let { page } = session;
  const settings = () => page.getByRole('dialog', { name: '偏好设置', exact: true });
  const stored = () => fs.readFile(path.join(profile, 'preferences.json'), 'utf8').then(JSON.parse).then(data => data.preferences);
  const prefs = () => page.evaluate(() => window.inkstone.getPreferences());
  await page.getByRole('textbox', { name: '文稿编辑器' }).waitFor();
  assert.deepEqual(await prefs(), defaults);
  assert.equal(await page.getByRole('button', { name: '.仅启用后显示', exact: true }).count(), 0);
  await page.keyboard.press('Control+,');
  await settings().waitFor();
  assert.deepEqual(await settings().locator('.pref-navigation-item').allTextContents(), parts.map(([section]) => section));
  const query = settings().getByRole('searchbox', { name: '搜索设置' });
  await query.fill('自动保存');
  await settings().getByLabel('自动保存', { exact: true }).waitFor();
  await settings().getByLabel('自动保存等待时间', { exact: true }).waitFor();
  await query.fill('Mermaid');
  await settings().getByText(/Mermaid 图表/).waitFor();
  await query.fill('fixture_no_such_preference');
  await settings().getByRole('heading', { name: '没有找到相关设置' }).waitFor();
  await settings().getByRole('button', { name: '清空搜索，查看全部分组' }).click();
  const focusEscapes = [];
  for (const key of ['Tab', 'Shift+Tab']) {
    await query.focus();
    for (let index = 1; index <= 24; index++) {
      await page.keyboard.press(key);
      const lost = await settings().evaluate(node => node.contains(document.activeElement) && document.hasFocus() ? null : {
        activeTag: document.activeElement?.tagName, hasFocus: document.hasFocus(), modalStillOpen: node.open,
      });
      if (lost) focusEscapes.push({ key, tab: index, ...lost });
    }
  }
  console.log(JSON.stringify({ focusEscapes }));
  if (focusEscapes.length) await page.screenshot({ path: path.join(evidence, 'settings-tab-focus-escape.png') });
  const measured = [];
  for (const [section, fields] of parts) {
    await settings().getByRole('button', { name: section, exact: true }).click();
    assert.equal(await settings().locator('.pref-setting-row').count(), fields.length);
    for (const [key, label, expectedValue, controlValue = expectedValue] of fields) {
      const field = settings().getByLabel(label, { exact: true });
      assert.ok(await field.evaluate(node => node.labels?.length > 0), key);
      if (typeof controlValue === 'boolean') await field.setChecked(controlValue);
      else if (await field.getAttribute('role') === 'combobox') await selectSetting(field, controlValue);
      else { await field.fill(String(controlValue)); await field.press('Tab'); }
      await until(async () => (await prefs())[key] === expectedValue, `${key} 没有从 UI 写入新值`);
      measured.push(key);
    }
  }
  assert.deepEqual(await prefs(), expected);
  assert.deepEqual(await stored(), expected);
  await settings().getByRole('button', { name: '外观', exact: true }).click();
  const font = settings().getByLabel('正文字号', { exact: true });
  await font.fill('99');
  await font.press('Tab');
  await settings().getByRole('alert').filter({ hasText: '12–32' }).waitFor();
  assert.equal(await font.getAttribute('aria-invalid'), 'true');
  assert.equal((await stored()).fontSize, 21);
  await settings().getByRole('button', { name: '图像', exact: true }).click();
  const directory = settings().getByLabel('素材目录', { exact: true });
  await directory.fill('../outside');
  await directory.press('Tab');
  await settings().getByRole('alert').filter({ hasText: '目录不能包含上级路径' }).waitFor();
  assert.equal((await stored()).imageFolder, 'assets/images');
  await page.keyboard.press('Escape');
  await settings().waitFor({ state: 'hidden' });
  const applied = await page.locator('.tiptap').evaluate(node => {
    const style = getComputedStyle(node);
    return { font: style.fontSize, lineHeight: style.lineHeight, theme: document.documentElement.dataset.theme, dpr: devicePixelRatio };
  });
  assert.deepEqual(applied, { font: '21px', lineHeight: '46.2px', theme: 'dark', dpr: session.host.scaleFactor });
  assert.equal((await session.snapshot()).menuVisible, false);
  assert.equal(await page.locator('.status-bar').isVisible(), false);
  assert.equal(await page.locator('.right-outline').isVisible(), false);
  assert.equal(await page.locator('.format-toolbar').isVisible(), false);
  assert.equal(await fs.readFile(filename, 'utf8'), original);
  await page.screenshot({ path: path.join(evidence, 'preferences-night-native-dpi.png') });
  await session.close();

  session = await start([filename]);
  page = session.page;
  await page.getByRole('textbox', { name: '文稿编辑器' }).waitFor();
  assert.deepEqual(await prefs(), expected);
  assert.deepEqual(await stored(), expected);
  assert.equal((await session.snapshot()).menuVisible, false);
  await session.menu('preferences');
  const restore = settings().getByRole('button', { name: '恢复默认', exact: true });
  await restore.click();
  const confirm = page.getByRole('dialog', { name: '恢复默认设置？' });
  await confirm.getByRole('button', { name: '取消' }).click();
  assert.deepEqual(await prefs(), expected);
  await restore.click();
  await confirm.getByRole('button', { name: '恢复默认', exact: true }).click();
  await until(async () => (await prefs()).theme === defaults.theme, '未恢复默认值');
  assert.deepEqual(await prefs(), defaults);
  assert.deepEqual(await stored(), defaults);
  await settings().getByRole('button', { name: '完成', exact: false }).click();
  assert.equal((await session.snapshot()).menuVisible, true);
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  assert.equal(await fs.readFile(filename, 'utf8'), original);
  await page.screenshot({ path: path.join(evidence, 'preferences-paper-native-dpi.png') });
  await session.close();
  return { groups: parts.map(([section, fields]) => [section, fields.length]), checkedKeys: measured, focusEscapes, webview2: session.host.browser.version, applied, persistedOnRestart: true, resetCancelledThenApplied: true, originalSha256: hash(original) };
});

const marks = { utf8: Buffer.from('efbbbf', 'hex'), utf16le: Buffer.from('fffe', 'hex'), utf16be: Buffer.from('feff', 'hex') };
const codecs = [
  ['utf8', 'UTF-8', '中文河岸，表情😀', 'utf8'], ['utf16le', 'UTF-16 LE', '中文河岸，表情😀', 'utf16le'],
  ['utf16be', 'UTF-16 BE', '中文河岸，表情😀', 'utf16be'], ['gb18030', 'GB18030', '中文简体扩展𠀀', 'gb18030'],
  ['gbk', 'GBK / Windows-936', '中文简体文稿', 'gbk'], ['big5', 'Big5', '繁體中文臺灣', 'big5'],
  ['shift_jis', 'Shift-JIS', '日本語の文字', 'shift_jis'], ['euc-kr', 'EUC-KR', '한글 글쓰기', 'euc-kr'],
  ['windows1252', 'Windows-1252', 'Café — élève €', 'windows1252'],
];

await scenario('encodings', async ({ workspace, start }) => {
  const normalise = text => text.replace(/\r\n?/g, '\n');
  const write = async (key, text, iconvName) => {
    const file = path.join(workspace, `${key} 试验.txt`);
    const bytes = Buffer.concat([marks[key] ?? Buffer.alloc(0), iconv.encode(text, iconvName)]);
    await fs.writeFile(file, bytes);
    return { file, bytes };
  };
  const first = await write('startup', '启动样本\n', 'utf8');
  const session = await start([first.file]);
  const { page } = session;
  const editor = page.getByRole('textbox', { name: '纯文本编辑器', exact: true });
  const button = name => page.getByRole('button', { name, exact: true });
  const current = name => page.waitForFunction(name => document.querySelector('.current-file-name')?.textContent?.trim() === name, name);
  const trigger = page.locator('summary.encoding-trigger');
  const choose = page.getByRole('combobox', { name: '选择文本编码', exact: true });
  const open = async file => {
    await session.answer({ kind: 'open', path: file });
    await button('打开').click();
    await current(path.basename(file));
    await editor.waitFor();
  };
  const pick = async encoding => {
    await trigger.press('Enter');
    await choose.waitFor();
    assert.equal(await choose.locator('option').count(), 9);
    await choose.selectOption(encoding);
  };
  const reopen = async (encoding, label, expected) => {
    await pick(encoding);
    await button('按此编码重新打开').click();
    await page.waitForFunction(({ label, expected }) => document.querySelector('.encoding-trigger')?.getAttribute('aria-label')?.startsWith('文本编码 ' + label) && document.querySelector('textarea.source-editor')?.value === expected, { label, expected });
  };
  const edit = async (from, to, inserted) => {
    await editor.evaluate((node, { from, to }) => { node.focus(); node.setSelectionRange(from, to); }, { from, to });
    await page.keyboard.insertText(inserted);
  };
  const results = [];
  await current(path.basename(first.file));
  for (const [key, label, example, iconvName] of codecs) {
    const text = `${example} one\r\n第二行 two\n第三行 three\rlast\n`.replace('第二行', 'B').replace('第三行', 'C');
    const { file, bytes } = await write(key, text, iconvName);
    await open(file);
    const automatic = await trigger.getAttribute('aria-label');
    await reopen(key, label, normalise(text));
    await button('保存').click();
    assert.deepEqual(await fs.readFile(file), bytes);
    const i = normalise(text).indexOf('three');
    await edit(i, i + 5, 'edited');
    const expectedText = text.replace('three', 'edited');
    const expected = Buffer.concat([marks[key] ?? Buffer.alloc(0), iconv.encode(expectedText, iconvName)]);
    await button('保存').click();
    await until(async () => (await fs.readFile(file)).equals(expected), `${key} 保存后的编码/BOM/混合换行字节不一致`);
    await reopen(key, label, normalise(expectedText));
    results.push({ key, automatic, inputSha256: hash(bytes), savedSha256: hash(expected), bytes: expected.length });
    console.log(`PASS ${key} 明确编码重开、编辑保存并核查混合换行 ${hash(expected)}`);
  }
  const gbk = await write('gbk-short', '中文\r\n', 'gbk');
  await open(gbk.file);
  const shortAuto = await trigger.getAttribute('aria-label');
  await reopen('gbk', 'GBK', '中文\n');
  const currentText = await editor.inputValue();
  await edit(0, 0, '😀');
  await pick('utf8');
  await session.answer({ kind: 'confirm', choice: 'cancel' });
  await button('按此编码重新打开').click();
  await page.waitForFunction(() => !document.querySelector('.save-button')?.disabled);
  assert.equal(await editor.inputValue(), `😀${currentText}`);
  await button('保存').click();
  await page.getByRole('alert').filter({ hasText: '无法完整表示新增字符' }).waitFor();
  assert.deepEqual(await fs.readFile(gbk.file), gbk.bytes);
  const converted = path.join(workspace, 'UTF8 转码.txt');
  await pick('utf8');
  await session.answer({ kind: 'save', path: converted });
  await button('另存为此编码…').click();
  await current(path.basename(converted));
  const utf8Bytes = Buffer.from('😀中文\r\n');
  assert.deepEqual(await fs.readFile(converted), utf8Bytes);
  assert.deepEqual(await fs.readFile(gbk.file), gbk.bytes);
  await trigger.press('Enter');
  await choose.waitFor();
  await page.keyboard.press('Escape');
  await choose.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement === document.querySelector('summary.encoding-trigger'));
  await page.screenshot({ path: path.join(evidence, 'encoding-utf8-converted.png') });

  const oversizeWrite = await page.evaluate(({ file, limit }) => window.inkstone.readFile(file).then(record => window.inkstone.saveFile({ path: file, markdown: 'x'.repeat(limit + 1), expectedRevision: record.revision })).then(() => '', String), { file: converted, limit: textLimit });
  assert.match(oversizeWrite, /50 MiB/);
  assert.deepEqual(await fs.readFile(converted), utf8Bytes);
  const blocked = [];
  for (const [name, bytes, text] of [
    ['UTF-32.txt', Buffer.from('fffe000041000000', 'hex'), /UTF-32/],
    ['二进制.txt', Buffer.from([0, 1, 3, 7, 0]), /编码|二进制/],
    ['坏 UTF-8.txt', Buffer.from('efbbbfffff', 'hex'), /编码/],
  ]) {
    const file = path.join(workspace, name);
    await fs.writeFile(file, bytes);
    const error = await page.evaluate(file => window.inkstone.readFile(file).then(() => '', String), file);
    assert.match(error, text, name);
    blocked.push({ name, error });
  }
  assert.equal((await session.snapshot()).pendingDialogs, 0);
  await session.close();
  return { codecs: results, shortAuto, cancelledReopenPreserved: true, utf8Sha256: hash(utf8Bytes), oversizedWriteRejected: oversizeWrite, invalidFiles: blocked };
});

assert.ok(reports.length);
if (reports.some(entry => !entry.passed)) process.exitCode = 1;
