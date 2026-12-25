// Independent frontend i18n regression: shared catalog parity, locale
// resolution, interpolation, fallback and every key used by the localized UI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'rolldown';

const root = fileURLToPath(new URL('..', import.meta.url));
const localeDir = path.join(root, 'shared', 'locales');
const readJSON = async file => JSON.parse(await fs.readFile(file, 'utf8'));

function leaves(value, prefix = '') {
  return Object.entries(value).flatMap(([key, child]) => {
    const dotted = prefix ? `${prefix}.${key}` : key;
    return child && typeof child === 'object' ? leaves(child, dotted) : [[dotted, child]];
  });
}
function placeholders(value) {
  return [...String(value).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(match => match[1]).sort();
}
function lookup(catalog, key) {
  let node = catalog;
  for (const segment of key.split('.')) {
    if (!node || typeof node !== 'object' || !(segment in node)) return undefined;
    node = node[segment];
  }
  return typeof node === 'string' ? node : undefined;
}

const zhUI = await readJSON(path.join(localeDir, 'ui.zh-CN.json'));
const enUI = await readJSON(path.join(localeDir, 'ui.en.json'));
const zhApp = await readJSON(path.join(localeDir, 'app.zh-CN.json'));
const enApp = await readJSON(path.join(localeDir, 'app.en.json'));
const defaults = await readJSON(path.join(root, 'shared', 'preferences.json'));

test('UI and App catalogs have identical keys, non-empty copy and matching placeholders', () => {
  for (const [label, zh, en] of [['UI', zhUI, enUI], ['App', zhApp, enApp]]) {
    const zhEntries = new Map(leaves(zh));
    const enEntries = new Map(leaves(en));
    assert.deepEqual([...enEntries.keys()].sort(), [...zhEntries.keys()].sort(), `${label} catalogs disagree on keys`);
    for (const [key, value] of zhEntries) {
      assert.equal(typeof value, 'string', `${label} ${key} must be a string`);
      assert.ok(value.trim().length > 0, `${label} zh-CN ${key} is empty`);
      assert.ok(enEntries.get(key).trim().length > 0, `${label} en ${key} is empty`);
      assert.deepEqual(placeholders(enEntries.get(key)), placeholders(value), `${label} ${key} placeholders differ`);
    }
  }
});

test('every preference field has label/detail copy in both languages', () => {
  for (const key of Object.keys(defaults)) {
    for (const part of ['label', 'detail']) {
      const translationKey = `settings.field.${key}.${part}`;
      assert.equal(typeof lookup(zhUI, translationKey), 'string', `missing zh-CN ${translationKey}`);
      assert.equal(typeof lookup(enUI, translationKey), 'string', `missing en ${translationKey}`);
    }
  }
  for (const group of ['files', 'editor', 'images', 'markdown', 'export', 'appearance', 'general']) {
    assert.equal(typeof lookup(zhUI, `settings.section.${group}`), 'string', `missing section ${group}`);
    assert.equal(typeof lookup(enUI, `settings.section.${group}`), 'string', `missing section ${group}`);
  }
});

test('option, theme, language and unit keys consumed by SettingsPanel resolve', () => {
  const groups = {
    lineEnding: ['preserve', 'lf', 'crlf'],
    tabSize: [2, 4, 8],
    imageInsertAction: ['embed', 'copy'],
    markdownBullet: ['-', '*', '+'],
    exportPageSize: ['A4', 'A5', 'Letter'],
    fontFamily: ['serif', 'sans', 'system'],
    codeFontFamily: ['Cascadia Code', 'Consolas', 'Courier New'],
  };
  for (const [group, values] of Object.entries(groups)) {
    for (const value of values) {
      assert.equal(typeof lookup(zhUI, `settings.option.${group}.${value}`), 'string', `missing zh option ${group}/${value}`);
      assert.equal(typeof lookup(enUI, `settings.option.${group}.${value}`), 'string', `missing en option ${group}/${value}`);
    }
  }
  for (const theme of ['paper', 'github', 'newsprint', 'night', 'pixyll', 'whitey', 'system']) {
    assert.equal(typeof lookup(zhUI, `themes.${theme}`), 'string', `missing theme ${theme}`);
    assert.equal(typeof lookup(enUI, `themes.${theme}`), 'string', `missing theme ${theme}`);
  }
  for (const language of ['system', 'zh-CN', 'en']) {
    assert.equal(typeof lookup(zhUI, `languages.${language}`), 'string', `missing language ${language}`);
    assert.equal(typeof lookup(enUI, `languages.${language}`), 'string', `missing language ${language}`);
  }
  for (const unit of ['seconds', 'px', 'pxPerStep', 'times', 'words', 'millimeters', 'points']) {
    assert.equal(typeof lookup(zhUI, `settings.unit.${unit}`), 'string', `missing unit ${unit}`);
    assert.equal(typeof lookup(enUI, `settings.unit.${unit}`), 'string', `missing unit ${unit}`);
  }
});

test('static t() keys in the localized components exist in both catalogs', async () => {
  const files = ['SettingsPanel.tsx', 'EditorPane.tsx', 'PagedTextEditor.tsx', 'DocumentEncoding.tsx', 'DocumentOutline.tsx', 'special-documents.tsx'];
  const keys = new Set();
  for (const file of files) {
    const source = await fs.readFile(path.join(root, 'src', file), 'utf8');
    for (const match of source.matchAll(/\bt\(\s*'([^']+)'/g)) keys.add(match[1]);
    for (const match of source.matchAll(/\bt\(\s*[^,)]+\?\s*'([^']+)'\s*:\s*'([^']+)'/g)) { keys.add(match[1]); keys.add(match[2]); }
  }
  assert.ok(keys.size > 60, `only ${keys.size} static keys discovered`);
  for (const key of keys) {
    assert.equal(typeof lookup(zhUI, key), 'string', `zh-CN catalog is missing ${key}`);
    assert.equal(typeof lookup(enUI, key), 'string', `en catalog is missing ${key}`);
  }
});

test('locale resolution follows explicit choice, system language and the legacy default', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-i18n-core-'));
  try {
    await build({ input: path.join(root, 'src', 'i18n-core.ts'), logLevel: 'silent', output: { file: path.join(temporary, 'i18n-core.mjs'), format: 'esm' } });
    const core = await import(pathToFileURL(path.join(temporary, 'i18n-core.mjs')).href);

    assert.equal(core.resolveLocale('system', 'zh-Hans-CN'), 'zh-CN');
    assert.equal(core.resolveLocale('system', 'zh_CN'), 'zh-CN');
    assert.equal(core.resolveLocale('system', 'en-GB'), 'en');
    assert.equal(core.resolveLocale('system', 'fr-FR'), 'en', 'unsupported system languages fall back to English');
    assert.equal(core.resolveLocale('system', null), 'en');
    assert.equal(core.resolveLocale('zh-CN', 'en-US'), 'zh-CN');
    assert.equal(core.resolveLocale('en', 'zh-CN'), 'en');
    assert.equal(core.resolveLocale(undefined, 'en-US'), 'en', 'profiles without a language follow the system');
    for (const tag of ['zh-HK', 'zh-MO', 'zh-TW', 'zh-SG', 'yue-HK', 'cmn-Hans']) {
      assert.equal(core.resolveLocale('system', tag), 'zh-CN');
    }
    assert.equal(core.resolveLocale(null, 'zh-CN'), 'zh-CN');
    assert.equal(core.resolveLocale('zh_CN', 'en-US'), 'zh-CN');
    assert.equal(core.resolveLocale('en-US', 'zh-CN'), 'en');
    assert.equal(core.resolveLocale('bogus', 'zh-CN'), 'zh-CN');
    assert.equal(core.normalizeLocale('zh-Hant-TW'), 'zh-CN');
    assert.equal(core.normalizeLocale('EN-us'), 'en');
    assert.equal(core.normalizeLocale('fr'), null);

    assert.equal(core.translate('zh-CN', 'settings.title'), '偏好设置');
    assert.equal(core.translate('en', 'settings.title'), 'Preferences');
    assert.equal(core.translate('en', 'paged.range', { start: 1, end: 20, total: 100 }), '1–20 / 100 characters');
    assert.equal(core.translate('zh-CN', 'paged.range', { start: 1, end: 20, total: 100 }), '1–20 / 100 字符');
    assert.deepEqual(core.translateAll('settings.title'), ['偏好设置', 'Preferences']);
    assert.equal(core.hasTranslation('zh-CN', 'settings.title'), true);
    assert.equal(core.hasTranslation('en', 'settings.missing'), false);

    core.registerCatalog('en', { test: { onlyEnglish: 'English only' } });
    assert.equal(core.translate('zh-CN', 'test.onlyEnglish'), 'English only', 'missing keys fall back to the other locale');
    assert.equal(core.translate('zh-CN', 'missing.key'), 'missing.key');

    const zhCount = core.catalogKeyCount('zh-CN');
    const enCount = core.catalogKeyCount('en');
    assert.ok(zhCount > 100, `catalog unexpectedly small: ${zhCount}`);
    assert.ok(enCount >= zhCount, 'English catalog must contain every UI key');

    assert.equal(core.formatNumber('en', 1234567), '1,234,567');
    assert.equal(core.formatNumber('zh-CN', 1234567), '1,234,567');
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
});
