import { selectSetting } from './settings-choice.mjs';
// Browser regression for the localized settings surface: instant zh/en
// switching, focus retention, cross-language search, English keyboard use,
// dialog focus containment and preservation of every preference row.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'rolldown';

const root = fileURLToPath(new URL('..', import.meta.url));
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-i18n-ui-'));
const defaults = JSON.parse(await fs.readFile(path.join(root, 'shared', 'preferences.json'), 'utf8'));
const step = async (name, run) => { await run(); console.log(`PASS ${name}`); };
let browser;
try {
  await build({
    input: path.join(root, 'tests', 'i18n-ui-entry.tsx'),
    logLevel: 'silent',
    output: { file: path.join(temporary, 'harness.js'), format: 'iife' },
    plugins: [{
      name: 'css-stub',
      resolveId(source) { if (source.endsWith('.css')) return '\0inkstone-css-stub'; return null; },
      load(id) { if (id === '\0inkstone-css-stub') return 'export default {}'; return null; },
    }],
  });
  await fs.writeFile(path.join(temporary, 'index.html'), '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="settings-panel.css"><title>i18n harness</title></head><body><div id="root"></div><script src="harness.js"></script></body></html>');
  const executablePath = process.env.INKSTONE_TEST_BROWSER;
  browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'msedge' }), headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.stack || error.message));
  await page.route('http://127.0.0.1/index.html', route => route.fulfill({ path: path.join(temporary, 'index.html') }));
  await page.route('http://127.0.0.1/harness.js', route => route.fulfill({ path: path.join(temporary, 'harness.js') }));
  await page.route('http://127.0.0.1/settings-panel.css', route => route.fulfill({ path: path.join(root, 'src/settings-panel.css') }));
  await page.goto('http://127.0.0.1/index.html');
  const panel = () => page.locator('dialog.pref-dialog');
  const search = () => panel().locator('input[type="search"]');
  await panel().waitFor();
  await panel().getByRole('button', { name: '通用', exact: true }).waitFor();

  await step('Chinese is the default without a stored preference', async () => {
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'zh-CN');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.locale), 'zh-CN');
    assert.equal(await panel().getByRole('searchbox', { name: '搜索设置', exact: true }).count(), 1);
    assert.equal(await panel().getByRole('button', { name: '文件', exact: true }).count(), 1);
    assert.equal(await panel().getByLabel('界面语言', { exact: true }).count(), 1);
    assert.equal(await panel().getByRole('button', { name: '完成', exact: false }).count(), 1);
  });

  await step('switching to English updates lang, navigation, fields, footer and status instantly', async () => {
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    assert.equal(await documentLang(page), 'en');
    assert.equal(await panel().getByRole('searchbox', { name: 'Search settings', exact: true }).count(), 1);
    assert.equal(await panel().getByRole('button', { name: 'Files', exact: true }).count(), 1);
    assert.equal(await panel().getByLabel('Interface language', { exact: true }).count(), 1);
    assert.equal(await panel().getByRole('button', { name: 'Done', exact: false }).count(), 1);
    assert.equal(await panel().getByText('Saved automatically to this computer', { exact: true }).count(), 1);
    assert.equal(await panel().locator('[data-preference="uiLanguage"] [role=combobox]').innerText(), 'English');
  });

  await step('English search matches English and Chinese copy, notes too, with a working empty state', async () => {
    await search().fill('autosave');
    const autoSave = panel().locator('[data-preference="autoSave"]');
    await autoSave.waitFor();
    assert.equal(await autoSave.getByText('Autosave', { exact: true }).count(), 1);
    await search().fill('自动保存');
    await autoSave.waitFor();
    await search().fill('Mermaid');
    await panel().getByText(/Switch to source mode to view and edit math formulas, Mermaid diagrams/).waitFor();
    await search().fill('no-such-setting-9821');
    await panel().getByRole('heading', { name: 'No matching settings', exact: true }).waitFor();
    await panel().getByRole('button', { name: 'Clear the search and show all sections', exact: true }).click();
    assert.equal(await search().inputValue(), '');
    await panel().getByRole('button', { name: 'General', exact: true }).waitFor();
  });

  await step('English keyboard typing filters fields and Tab stays inside the dialog', async () => {
    await search().focus();
    await page.keyboard.type('word count');
    const wordCount = panel().locator('[data-preference="showWordCount"]');
    await wordCount.waitFor();
    assert.equal(await wordCount.getByText('Show word count', { exact: true }).count(), 1);
    await search().fill('');
    await search().focus();
    for (let index = 0; index < 24; index++) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.querySelector('dialog.pref-dialog')?.contains(document.activeElement)), true, `Focus escaped at Tab ${index}`);
    }
  });

  await step('language changes preserve focus on the search field in both directions', async () => {
    await search().focus();
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('dialog.pref-dialog input[type="search"]')), true);
    await page.evaluate(() => window.setLanguage('zh-CN'));
    await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('dialog.pref-dialog input[type="search"]')), true);
    assert.equal(await search().getAttribute('placeholder'), '搜索设置…');
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('dialog.pref-dialog input[type="search"]')), true);
    assert.equal(await search().getAttribute('placeholder'), 'Search settings…');
  });

  await step('an active English query keeps filtering after switching to Chinese', async () => {
    await search().fill('autosave');
    await panel().locator('[data-preference="autoSave"]').waitFor();
    await page.evaluate(() => window.setLanguage('zh-CN'));
    await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
    assert.equal(await search().inputValue(), 'autosave');
    await panel().locator('[data-preference="autoSave"]').waitFor();
    await search().fill('');
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForFunction(() => document.documentElement.lang === 'en');
  });

  await step('the real language select switches the UI and keeps its own focus', async () => {
    await panel().getByRole('button', { name: 'General', exact: true }).click();
    const select = panel().locator('[data-preference="uiLanguage"] [role=combobox]');
    await select.focus();
    await selectSetting(select, 'zh-CN');
    await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
    assert.equal(await panel().getByRole('button', { name: '通用', exact: true }).count(), 1);
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('[data-preference="uiLanguage"] [role=combobox]')), true);
    await selectSetting(select, 'en');
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    assert.equal(await panel().getByRole('button', { name: 'General', exact: true }).count(), 1);
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('[data-preference="uiLanguage"] [role=combobox]')), true);
  });

  await step('all shipped preference rows remain available with English labels', async () => {
    let total = 0;
    for (const name of ['Files', 'Editor', 'Images', 'Markdown', 'Export', 'Appearance', 'General']) {
      await panel().getByRole('button', { name, exact: true }).click();
      total += await panel().locator('.pref-setting-row').count();
      assert.equal(await panel().locator('.pref-setting-row input, .pref-setting-row [role=combobox]').evaluateAll(elements => elements.every(element => element.labels?.length > 0)), true, `Missing field labels in ${name}`);
    }
    assert.equal(total, Object.keys(defaults).length);
    assert.equal(total, 52);
  });

  await step('English validation messages replace Chinese errors and re-translate on switch', async () => {
    await panel().getByRole('button', { name: 'Appearance', exact: true }).click();
    const size = panel().getByLabel('Body font size', { exact: true });
    await size.fill('99');
    await size.press('Tab');
    await panel().getByRole('alert').filter({ hasText: 'Enter a whole number from 12 to 32 px.' }).waitFor();
    await page.evaluate(() => window.setLanguage('zh-CN'));
    await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
    await panel().getByRole('alert').filter({ hasText: '请输入 12–32 px 范围内的整数。' }).waitFor();
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    await panel().getByRole('alert').filter({ hasText: 'Enter a whole number from 12 to 32 px.' }).waitFor();
    await size.fill('16');
    await size.press('Tab');
    assert.equal(await panel().getByRole('alert').count(), 0);
  });

  assert.deepEqual(errors, []);
  console.log('通过中英文即时切换、跨语言搜索、焦点保持与英文键盘设置回归。');
} finally {
  await browser?.close();
  await fs.rm(temporary, { recursive: true, force: true });
}

async function documentLang(page) {
  return page.evaluate(() => document.documentElement.lang);
}
