'use strict';
// Node test/fs/assert API references were independently checked in the preceding
// native review. These tests use only node:test and real disposable directories.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { PreferencesStore, validatePatch, defaults } = require('../electron/preferences.cjs');
const { menuTemplate } = require('../electron/menus.cjs');

async function fixture(t) {
  const parent = path.resolve(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(parent, 'inkstone-preferences-test-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(directory)), parent);
    assert.ok(path.basename(directory).startsWith('inkstone-preferences-test-'));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const store = new PreferencesStore(directory);
  await store.load();
  return { store, directory, file: path.join(directory, 'preferences.json') };
}

const profile = {
  autoSave: true, autoSaveDelay: 3500, restoreLastFile: false, saveOnSwitch: true,
  showHiddenFiles: true, rememberRecent: false, autoHideMenuBar: true, alwaysOnTop: true, uiLanguage: 'en',
  theme: 'night', fontFamily: 'sans', fontSize: 21, lineHeight: 2.2, contentWidth: 900,
  codeFontFamily: 'Consolas', codeFontSize: 17, sourceFontSize: 18,
  showStatusBar: false, showWordCount: false, wordsPerMinute: 320,
  showToolbar: false, showOutline: false, underlineLinks: false, headingAutoNumber: true,
  typewriter: true, arrowScrollStep: 96, sourceLineNumbers: false, sourceWordWrap: false, tabSize: 4,
  spellcheck: true, copyMarkdownByDefault: true, lineWiseCopyCut: false, lineEnding: 'crlf',
  markdownShortcuts: false, pasteMarkdown: false, autoPairBrackets: false,
  autoPairQuotes: false, smartPunctuation: true, highlightEnabled: false,
  superscriptEnabled: false, subscriptEnabled: false, markdownBullet: '+',
  imageInsertAction: 'copy', imageFolder: 'assets/images', preferRelativeImages: false,
  exportPageSize: 'Letter', exportLandscape: true, exportMargin: 25,
  exportPrintBackground: false, exportIncludeTitle: true, exportFontSize: 13, exportOpenAfter: true,
};

test('schema rejects invalid containers, unknown keys, types, enums and prototype keys', () => {
  for (const patch of [null, undefined, [], 'theme=night', 1, { missingSetting: true },
    { autoSave: 'true' }, { fontSize: '16' }, { theme: 3 }, { imageFolder: null },
    { theme: 'missing-theme' }, { fontFamily: 'Comic Sans' }, { codeFontFamily: 'unknown' },
    { tabSize: 3 }, { lineEnding: 'native' }, { markdownBullet: '•' },
    { imageInsertAction: 'upload-and-execute' }, { exportPageSize: 'infinite' },
    JSON.parse('{"__proto__":{"polluted":true}}'), { constructor: {} }]) {
    assert.throws(() => validatePatch(patch));
  }
  assert.equal({}.polluted, undefined);
});

test('schema refuses escaping, absolute, reserved and ambiguous image directories', () => {
  for (const folder of ['', ' ', '.', '..', '../outside', 'assets/../outside', './assets',
    '/absolute', 'C:\\outside', 'C:relative', '\\\\server\\share',
    'assets//images', 'assets\\\\images', 'assets/', 'assets/con.txt', 'NUL',
    'assets/bad?', 'assets/trailing.', 'assets/trailing ', 'assets/with\0nul']) {
    assert.throws(() => validatePatch({ imageFolder: folder }), undefined, folder);
  }
  assert.equal(validatePatch({ imageFolder: 'assets/中文 images' }).imageFolder, 'assets/中文 images');
  assert.equal(validatePatch({ imageFolder: 'assets\\images' }).imageFolder, 'assets\\images');
});

test('numeric settings refuse nonfinite values and both sides of supported ranges', () => {
  for (const [key, invalid] of [
    ['autoSaveDelay', [999, 60001]], ['fontSize', [11, 33]], ['lineHeight', [1.1, 2.7]],
    ['contentWidth', [479, 1201]], ['codeFontSize', [9, 25]], ['sourceFontSize', [9, 25]],
    ['exportMargin', [-1, 51]], ['exportFontSize', [7, 25]], ['wordsPerMinute', [99, 1501]], ['arrowScrollStep', [15, 241]],
  ]) {
    for (const value of [...invalid, NaN, Infinity, -Infinity]) assert.throws(() => validatePatch({ [key]: value }));
  }
});

test('an invalid patch is atomic and cannot overwrite previously persisted settings', async (t) => {
  const { store, file } = await fixture(t);
  await store.update({ theme: 'github', fontSize: 20 });
  const before = await fs.readFile(file);
  await assert.rejects(async () => store.update({ fontSize: 25, theme: 'invalid' }));
  assert.equal(store.get().fontSize, 20);
  assert.equal(store.get().theme, 'github');
  assert.deepEqual(await fs.readFile(file), before);
});

test('a nondefault profile across the full preference schema survives disk reload', async (t) => {
  const { store, directory, file } = await fixture(t);
  assert.deepEqual(Object.keys(profile).sort(), Object.keys(defaults).sort(), 'the scenario must cover every shipped preference');
  await store.update(profile);
  const disk = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(disk.preferences, profile);
  const reloaded = new PreferencesStore(directory);
  assert.deepEqual(await reloaded.load(), profile);
  const publicSnapshot = reloaded.get();
  publicSnapshot.theme = 'paper';
  assert.equal(reloaded.get().theme, 'night', 'caller must not mutate internal settings by editing a get() snapshot');
});

test('concurrent patches preserve unrelated fields and last queued value', async (t) => {
  const { store, directory } = await fixture(t);
  await Promise.all([
    store.update({ theme: 'github', fontSize: 19 }),
    store.update({ imageFolder: 'media/图像', lineEnding: 'lf' }),
    store.update({ exportPageSize: 'A5', exportMargin: 12 }),
    store.update({ fontSize: 23, sourceWordWrap: false }),
  ]);
  const reloaded = new PreferencesStore(directory);
  const value = await reloaded.load();
  assert.equal(value.theme, 'github');
  assert.equal(value.fontSize, 23);
  assert.equal(value.imageFolder, 'media/图像');
  assert.equal(value.lineEnding, 'lf');
  assert.equal(value.exportPageSize, 'A5');
  assert.equal(value.exportMargin, 12);
  assert.equal(value.sourceWordWrap, false);
  assert.deepEqual((await fs.readdir(directory)).filter(name => name.endsWith('.tmp')), []);
});

test('recent documents are deduplicated, ordered, capped, persisted and independently clearable', async (t) => {
  const { store, directory } = await fixture(t);
  const files = Array.from({ length: 23 }, (_, i) => path.join(directory, `文稿-${i}.md`));
  await Promise.all(files.map(file => store.remember(file)));
  await store.remember(files[10]);
  assert.equal(store.recent.length, 20);
  assert.equal(store.recent[0], files[10]);
  assert.equal(new Set(store.recent).size, 20);
  assert.equal(store.lastDocumentPath, files[10]);
  const reloaded = new PreferencesStore(directory);
  await reloaded.load();
  assert.deepEqual(reloaded.recent, store.recent);
  assert.equal(reloaded.lastDocumentPath, files[10]);
  await reloaded.clearRecent();
  const cleared = new PreferencesStore(directory);
  await cleared.load();
  assert.deepEqual(cleared.recent, []);
  assert.equal(cleared.lastDocumentPath, files[10], 'restore-last-file is a separate preference from the recent list');
});

test('disabling recent/restore memory erases it on disk and prevents later remembering', async (t) => {
  const { store, directory, file } = await fixture(t);
  const first = path.join(directory, 'first.md');
  await store.remember(first);
  await store.update({ rememberRecent: false, restoreLastFile: false });
  await store.remember(path.join(directory, 'second.md'));
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(saved.recent, []);
  assert.equal(saved.lastDocumentPath, null);
  const reloaded = new PreferencesStore(directory);
  await reloaded.load();
  assert.deepEqual(reloaded.recent, []);
  assert.equal(reloaded.lastDocumentPath, null);
});

test('reset restores defaults and persists them through a new store', async (t) => {
  const { store, directory } = await fixture(t);
  await store.update(profile);
  const reset = await store.reset();
  assert.deepEqual(reset, defaults);
  const reloaded = new PreferencesStore(directory);
  assert.deepEqual(await reloaded.load(), defaults);
});

test('damaged JSON and invalid saved fields recover defaults without importing bad keys', async (t) => {
  const { directory, file } = await fixture(t);
  await fs.writeFile(file, '{ not finished');
  assert.deepEqual(await new PreferencesStore(directory).load(), defaults);
  await fs.writeFile(file, JSON.stringify({ preferences: { theme: 'github', fontSize: 'huge', imageFolder: '../escape', invented: true }, recent: ['relative.md', 3, path.join(directory, 'valid.md')] }));
  const reloaded = new PreferencesStore(directory);
  const loaded = await reloaded.load();
  assert.equal(loaded.theme, 'github');
  assert.equal(loaded.fontSize, defaults.fontSize);
  assert.equal(loaded.imageFolder, defaults.imageFolder);
  assert.equal(Object.hasOwn(loaded, 'invented'), false);
  assert.deepEqual(reloaded.recent, [path.join(directory, 'valid.md')]);
});

test('valid JSON null is treated as damaged settings rather than preventing app startup', async (t) => {
  const { directory, file } = await fixture(t);
  await fs.writeFile(file, 'null');
  assert.deepEqual(await new PreferencesStore(directory).load(), defaults);
});

test('failed persistence restores memory and disk and does not poison later patches', async (t) => {
  const { store, directory, file } = await fixture(t);
  await store.update({ theme: 'github' });
  const before = await fs.readFile(file);
  const rename = t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('simulated settings write failure'), { code: 'EACCES' }); });
  await assert.rejects(store.update({ theme: 'night' }), /simulated settings write failure/);
  assert.equal(store.get().theme, 'github');
  assert.deepEqual(await fs.readFile(file), before);
  assert.deepEqual((await fs.readdir(directory)).filter(name => name.endsWith('.tmp')), []);
  rename.mock.restore();
  await store.update({ fontSize: 22 });
  assert.equal(store.get().fontSize, 22);
  assert.equal(store.get().theme, 'github');
});

function flatten(nodes, groups = []) {
  return nodes.flatMap(node => [{ ...node, groups }, ...(node.submenu ? flatten(node.submenu, [...groups, node.label]) : [])]);
}
function menu(options = {}) {
  return menuTemplate({ send: () => {}, preferences: { ...defaults }, state: { source: false, focus: false, sidebar: true, outline: true, format: [], heading: 0 }, ...options });
}
function find(nodes, id) {
  const item = flatten(nodes).find(node => node.id === id);
  assert.ok(item, `missing menu action ${id}`);
  return item;
}

test('seven top-level menus and both preferences entries expose working dispatch', () => {
  const sent = [];
  const template = menu({ send: action => sent.push(action) });
  assert.deepEqual(template.map(item => item.label.replace(/\(&.\)$/, '')), ['文件', '编辑', '段落', '格式', '视图', '主题', '帮助']);
  const prefs = find(template, 'preferences');
  assert.equal(prefs.accelerator, 'CmdOrCtrl+,');
  assert.equal(prefs.groups[0], '文件(&F)');
  prefs.click();
  const appearance = find(template, 'preferences:appearance');
  assert.equal(appearance.groups[0], '主题(&T)');
  appearance.click();
  assert.deepEqual(sent, ['preferences', 'preferences:appearance']);
});

test('all command identifiers are known, in the right top-level group, and dispatch their payload', () => {
  const commandsByGroup = {
    '文件(&F)': ['new', 'open', 'folder', 'clear-recents', 'save', 'save-as', 'revert', 'export-html', 'export-pdf', 'print', 'reveal', 'copy-path', 'preferences'],
    '编辑(&E)': ['paste-plain', 'delete-selection', 'copy-markdown', 'copy-html', 'select-all', 'select-word', 'select-line', 'find', 'find-next', 'find-previous', 'replace', 'jump-top', 'jump-bottom', 'spellcheck'],
    '段落(&P)': ['heading:0', 'heading:1', 'heading:2', 'heading:3', 'heading:4', 'heading:5', 'heading:6', 'paragraph:increase-heading', 'paragraph:decrease-heading', 'paragraph:table', 'paragraph:code-block', 'paragraph:math-block', 'paragraph:quote', 'paragraph:horizontal-rule', 'paragraph:ordered-list', 'paragraph:bullet-list', 'paragraph:task-list', 'paragraph:task-toggle', 'paragraph:list-indent', 'paragraph:list-outdent', 'paragraph:table-row-after', 'paragraph:table-column-after', 'paragraph:table-delete'],
    '格式(&O)': ['format:bold', 'format:italic', 'format:underline', 'format:code', 'format:strike', 'format:highlight', 'format:superscript', 'format:subscript', 'format:link', 'format:image', 'format:clear', 'format:linebreak'],
    '视图(&V)': ['source', 'focus', 'typewriter', 'sidebar', 'outline', 'show-toolbar', 'show-statusbar', 'always-on-top'],
    '主题(&T)': ['theme:paper', 'theme:github', 'theme:newsprint', 'theme:night', 'theme:pixyll', 'theme:whitey', 'theme:system', 'preferences:appearance'],
    '帮助(&H)': ['quick-reference', 'help', 'check-update', 'about'],
  };
  const expected = new Map(Object.entries(commandsByGroup).flatMap(([group, ids]) => ids.map(id => [id, group])));
  const sent = [];
  let nativeQuit = 0;
  const template = menu({ send: action => sent.push(action), native: { quit: () => nativeQuit++ } });
  const clickable = flatten(template).filter(item => item.click && item.id !== 'quit');
  assert.equal(new Set(clickable.map(item => item.id)).size, clickable.length, 'command identifiers must be unique');
  for (const item of clickable) {
    assert.equal(item.groups[0], expected.get(item.id), `unknown command or wrong group: ${item.id}`);
    item.click();
    assert.equal(sent.at(-1), item.id);
  }
  assert.deepEqual(new Set(clickable.map(item => item.id)), new Set(expected.keys()));
  find(template, 'quit').click();
  assert.equal(nativeQuit, 1);
});

test('source mode disables rich-only headings, paragraph and format actions', () => {
  const rich = menu();
  const source = menu({ state: { source: true, heading: 3, format: ['bold'], focus: false, sidebar: true, outline: true } });
  for (const id of ['heading:0', 'heading:3', 'paragraph:table', 'paragraph:code-block', 'paragraph:quote', 'paragraph:ordered-list', 'paragraph:bullet-list', 'paragraph:task-list', 'paragraph:list-indent', 'paragraph:table-delete', 'format:bold', 'format:link', 'format:clear', 'format:linebreak']) {
    assert.equal(find(rich, id).enabled, true, id);
    assert.equal(find(source, id).enabled, false, id);
  }
  assert.equal(find(source, 'heading:3').checked, true);
  assert.equal(find(source, 'heading:0').checked, false);
});

test('format feature switches disable their own items while preserving other marks', () => {
  const template = menu({ preferences: { ...defaults, highlightEnabled: false, superscriptEnabled: false, subscriptEnabled: false }, state: { source: false, heading: 2, format: ['bold', 'highlight'], focus: false, sidebar: true, outline: true } });
  for (const mark of ['highlight', 'superscript', 'subscript']) assert.equal(find(template, `format:${mark}`).enabled, false);
  assert.equal(find(template, 'format:bold').enabled, true);
  assert.equal(find(template, 'format:bold').checked, true);
  assert.equal(find(template, 'format:italic').checked, false);
  assert.equal(find(template, 'format:highlight').checked, true, 'feature-disabled and active-state feedback are independent');
});

test('checked menu feedback follows preference and editor state in both directions', () => {
  for (const flag of [false, true]) {
    const template = menu({ preferences: { ...defaults, spellcheck: flag, typewriter: flag, showToolbar: flag, showStatusBar: flag, alwaysOnTop: flag }, state: { source: flag, focus: flag, sidebar: flag, outline: flag, format: [], heading: 0 } });
    for (const id of ['spellcheck', 'typewriter', 'show-toolbar', 'show-statusbar', 'always-on-top', 'source', 'focus', 'sidebar', 'outline']) {
      assert.equal(find(template, id).type, 'checkbox');
      assert.equal(find(template, id).checked, flag, id);
    }
  }
  for (const theme of ['paper', 'github', 'newsprint', 'night', 'pixyll', 'whitey', 'system']) {
    const items = flatten(menu({ preferences: { ...defaults, theme } })).filter(item => item.id?.startsWith('theme:'));
    assert.deepEqual(items.filter(item => item.checked).map(item => item.id), [`theme:${theme}`]);
    assert.ok(items.every(item => item.type === 'radio'));
  }
});

test('recent-file menu preserves exact path payload, escapes ampersands and disables empty actions', () => {
  const file = path.join(os.tmpdir(), 'A&B 文稿.md');
  const sent = [];
  const populated = menu({ recent: [file], send: action => sent.push(action) });
  const recent = find(populated, `recent:${file}`);
  assert.ok(recent.label.includes('A&&B'));
  recent.click();
  assert.deepEqual(sent, [`recent:${file}`]);
  assert.equal(find(populated, 'clear-recents').enabled, true);
  const empty = menu();
  assert.equal(find(empty, 'clear-recents').enabled, false);
  assert.ok(flatten(empty).some(item => item.label === '没有最近文稿' && item.enabled === false));
});
