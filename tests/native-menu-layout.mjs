// Run against an isolated, debug-enabled native candidate already started on the given port.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const port = Number(process.argv[2]);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536, 'Supply the isolated candidate CDP port');
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const page = browser.contexts().flatMap(context => context.pages()).find(value => value.url().startsWith('https://inkstone.local/'));
assert.ok(page, 'Packaged main window is available');
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const hostTest = async (method, args = []) => page.evaluate(([method, args]) => new Promise((resolve, reject) => {
  const id = crypto.randomUUID();
  const timer = setTimeout(() => reject(new Error(`Host test timed out: ${method}`)), 10000);
  const listener = event => {
    if (event.data?.kind !== 'test-reply' || event.data.id !== id) return;
    clearTimeout(timer);
    chrome.webview.removeEventListener('message', listener);
    event.data.error ? reject(new Error(event.data.error)) : resolve(event.data.result);
  };
  chrome.webview.addEventListener('message', listener);
  chrome.webview.postMessage({ kind: 'test', id, method, args });
}), [method, args]);
const waitForLayout = async visible => {
  const until = Date.now() + 10000;
  do {
    const layout = await hostTest('layout.snapshot');
    if (layout.menuVisible === visible &&
        (visible ? layout.viewTop >= layout.menuBottom && layout.menuHeight > 0 : layout.viewTop === 0)) return layout;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < until);
  throw new Error(`Menu/view layout did not settle with menuVisible=${visible}`);
};
const measureButtons = () => page.evaluate(() => {
  const box = element => {
    const rect = element.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, height: rect.height };
  };
  return { header: box(document.querySelector('.document-header')),
    save: box(document.querySelector('.save-button')), export: box(document.querySelector('.export-menu > summary')),
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio } };
});
const assertVisible = measurements => {
  for (const name of ['save', 'export']) {
    const control = measurements[name], header = measurements.header;
    assert.ok(control.top >= header.top && control.bottom <= header.bottom, `${name} must fit vertically inside header`);
    assert.ok(control.top >= 0 && control.bottom <= measurements.viewport.height, `${name} must fit inside viewport`);
  }
};

try {
  const snapshot = await hostTest('snapshot');
  assert.match(snapshot.host.path, /release\\0\.3\.5\\Inkstone-win32-x64\\Inkstone\.exe$/i);
  await page.waitForSelector('.source-editor', { timeout: 120000 });
  const initial = { layout: await waitForLayout(true), controls: await measureButtons() };
  assertVisible(initial.controls);
  await page.locator('.export-menu > summary').click();
  assert.equal(await page.locator('.export-menu').evaluate(element => element.open), true);
  await page.locator('.export-menu > summary').click();
  assert.equal(await page.locator('.export-menu').evaluate(element => element.open), false);
  for (let i = 0; i < 4; i++) await page.keyboard.press('Control+Alt+=');
  await page.waitForFunction(initialDpr => devicePixelRatio > initialDpr * 1.35, initial.controls.viewport.dpr);
  const zoomed = { layout: await waitForLayout(true), controls: await measureButtons() };
  assertVisible(zoomed.controls);
  await page.evaluate(() => window.inkstone.savePreferences({ autoHideMenuBar: true }));
  const hidden = await waitForLayout(false);
  await page.evaluate(() => window.inkstone.savePreferences({ autoHideMenuBar: false }));
  const restored = { layout: await waitForLayout(true), controls: await measureButtons() };
  assertVisible(restored.controls);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ host: snapshot.host, initial, zoomed, hidden, restored, exportToggle: 'passed', rendererErrors: errors }, null, 2));
} finally {
  await browser.close();
}
