import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { preview } from 'vite';

const server = await preview({ configFile: false, build: { outDir: 'docs' }, preview: { host: '127.0.0.1', port: 0 } });
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.INKSTONE_TEST_BROWSER });
  for (const locale of ['zh-CN', 'zh-Hant-TW', 'zh-HK', 'zh-MO', 'zh-SG', 'yue-HK', 'en-US', 'fr-FR', 'ja-JP']) {
    const chinese = /^(zh|yue)/.test(locale);
    const page = await browser.newPage({ locale, reducedMotion: 'reduce', viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.resolvedUrls.local[0]);
    assert.equal(await page.locator('html').getAttribute('lang'), chinese ? 'zh-CN' : 'en', locale);
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), locale + width);
    }
    await page.locator('#tab-source').click();
    await page.locator('#next').click();
    await page.locator('#restore').click();
    for (const selector of ['#caption', '#read-state', '#setup', '.faq', 'footer']) {
      assert.equal(/\p{Script=Han}/u.test(await page.locator(selector).textContent()), chinese, locale + selector);
    }
    assert.match(await page.locator('#read-state').innerText(), chinese ? /第二段/ : /part 2/);
    assert.deepEqual(errors, []);
    await page.close();
    console.log('PASS', locale);
  }
} finally {
  await browser?.close();
  await server.close();
}
