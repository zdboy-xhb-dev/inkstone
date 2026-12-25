import { selectSetting } from './settings-choice.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openQaWindow, until } from './tauri-qa-session.mjs';

const binary = process.argv[2];
assert.ok(binary, 'Pass a Tauri QA executable');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inkstone-directory-language-'));
const profile = path.join(root, '档案');
const workspace = path.join(root, '原工作区');
const directory = path.join(root, '外部 文稿');
const destination = path.join(root, '另存 目录');
await Promise.all([profile, workspace, directory, destination, path.join(directory, '子目录')].map(folder => fs.mkdir(folder, { recursive: true })));
const original = path.join(directory, '当前文稿.md');
const sibling = path.join(directory, '章节 2.TXT');
const another = path.join(directory, '章节 10.markdown');
const copied = path.join(destination, '另存文稿.md');
const next = path.join(destination, '下一个.md');
const hidden = path.join(directory, '.隐藏.md');
const initial = '# 当前原稿\n';
const longDirectory = path.join(workspace, '资料', '卷册');
const closedFolder = path.join(workspace, '资料', '小节');
const chapters = Array.from({ length: 60 }, (_, index) => `卷${String(index + 1).padStart(2, '0')}记录.md`);
await Promise.all([fs.mkdir(longDirectory, { recursive: true }), fs.mkdir(closedFolder, { recursive: true })]);
await Promise.all([
  ...chapters.map(chapter => fs.writeFile(path.join(longDirectory, chapter), `# ${chapter}\n`)),
  fs.writeFile(path.join(closedFolder, '记录补充.md'), '# 补充\n'),
  fs.writeFile(path.join(profile, 'preferences.json'), JSON.stringify({ version: 1, preferences: { theme: 'night', uiLanguage: 'zh-CN' } })),
  fs.writeFile(path.join(workspace, '工作区文稿.md'), '# 独立工作区\n'),
  fs.writeFile(original, initial), fs.writeFile(sibling, '第1章 测试\n'), fs.writeFile(another, '# 另一个文稿\n'),
  fs.writeFile(next, '# 新目录\n'), fs.writeFile(hidden, '# 隐藏文稿\n'),
  fs.writeFile(path.join(directory, '子目录', '不递归.md'), '# 不递归\n'),
  fs.writeFile(path.join(directory, '不显示.html'), '<p>HTML</p>'),
]);
let app = await openQaWindow(binary, { root, profile, workspace, args: [original] });
try {
  let { page, menu, answer } = app;
  const name = filename => page.locator('.current-file-name').filter({ hasText: filename }).waitFor();
  const folder = () => page.getByRole('navigation', { name: '同目录文稿' });
  const saved = () => page.getByText('所有更改已保存', { exact: true }).last().waitFor();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await name(path.basename(original));
  await folder().getByRole('button', { name: path.basename(sibling), exact: true }).waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN', 'explicit Chinese preference must override Windows');
  assert.deepEqual(await folder().getByRole('button').allTextContents(), [path.basename(sibling), path.basename(another)]);
  await page.getByRole('textbox', { name: '筛选文稿' }).fill('10');
  assert.deepEqual(await folder().getByRole('button').allTextContents(), [path.basename(another)]);
  await page.getByRole('textbox', { name: '筛选文稿' }).fill('');
  await page.locator('[data-file-scope="workspace"]').click();
  await page.getByRole('navigation', { name: '文稿列表' }).getByTitle('工作区文稿.md').waitFor();
  await page.locator('[data-file-scope="directory"]').click();
  await folder().getByRole('button', { name: path.basename(sibling), exact: true }).waitFor();
  assert.ok(await page.evaluate(file => window.inkstone.readFile(file).then(() => false, () => true), sibling));
  await menu('source');
  const source = page.getByRole('textbox', { name: 'Markdown 源码' });
  await source.fill(initial + '\nUncommitted text\n');
  await answer({ kind: 'confirm', choice: 'cancel' });
  await folder().getByRole('button', { name: path.basename(sibling), exact: true }).click();
  await until(async () => (await app.snapshot()).pendingDialogs === 0, 'Cancel must reach the native confirm handler');
  await name(path.basename(original));
  assert.match(await source.inputValue(), /Uncommitted text/);
  await answer({ kind: 'confirm', choice: 'save' });
  await folder().getByRole('button', { name: path.basename(sibling), exact: true }).click();
  await name(path.basename(sibling));
  assert.match(await fs.readFile(original, 'utf8'), /Uncommitted text/);
  await folder().getByRole('button', { name: path.basename(original), exact: true }).click();
  await name(path.basename(original));
  await answer({ kind: 'save', path: copied });
  await menu('save-as');
  await name(path.basename(copied));
  await folder().getByRole('button', { name: path.basename(next), exact: true }).waitFor();
  assert.equal(await folder().getByRole('button', { name: path.basename(sibling), exact: true }).count(), 0);
  await saved();

  const beforeDiscard = await fs.readFile(copied, 'utf8');
  if (!(await source.isVisible())) await menu('source');
  await source.fill(beforeDiscard + '\nDiscard this edit\n');
  await answer({ kind: 'confirm', choice: 'discard' });
  await folder().getByRole('button', { name: path.basename(next), exact: true }).click();
  await name(path.basename(next));
  assert.equal(await fs.readFile(copied, 'utf8'), beforeDiscard);
  const added = path.join(destination, '手动刷新.txt');
  await fs.writeFile(added, '刷新以后显示\n');
  await page.getByRole('button', { name: '刷新文稿列表', exact: true }).click();
  await folder().getByRole('button', { name: path.basename(added), exact: true }).waitFor();
  await folder().getByRole('button', { name: path.basename(copied), exact: true }).click();
  await name(path.basename(copied));

  const filter = page.getByRole('textbox', { name: '筛选文稿' });
  const scope = value => page.locator(`[data-file-scope="${value}"]`);
  const workTree = () => page.getByRole('navigation', { name: '文稿列表' });
  const summary = label => workTree().locator('summary').filter({ hasText: label });
  const expanded = label => summary(label).evaluate(node => node.parentElement.open);
  const scroll = (tree, position) => tree.evaluate(async (node, top) => {
    node.scrollTop = top;
    await new Promise(requestAnimationFrame);
    return node.scrollTop;
  }, position);
  const currentScroll = tree => tree.evaluate(node => node.scrollTop);
  const openPath = async file => {
    await answer({ kind: 'open', path: file });
    await menu('open');
    await name(path.basename(file));
  };

  await scope('workspace').click();
  await summary('资料').click();
  await summary('卷册').click();
  const workspaceTop = await scroll(workTree(), 650);
  assert.ok(workspaceTop > 0);
  await workTree().getByRole('button', { name: chapters[21].slice(0, -3), exact: true }).click();
  await name(chapters[21]);
  assert.equal(await scope('workspace').getAttribute('aria-pressed'), 'true');
  assert.equal(await currentScroll(workTree()), workspaceTop);
  assert.equal(await expanded('卷册'), true);
  assert.equal(await expanded('小节'), false);
  await filter.fill('记录');
  assert.equal(await expanded('小节'), true);
  const filteredWorkspaceTop = await scroll(workTree(), 610);

  await scope('directory').click();
  assert.equal(await filter.inputValue(), '');
  await folder().getByRole('button', { name: chapters[22], exact: true }).waitFor();
  await filter.fill('卷');
  const directoryTop = await scroll(folder(), 760);
  assert.ok(directoryTop > 0);
  await page.evaluate(() => {
    const tree = document.querySelector('.file-tree');
    window.sidebarBlanked = false;
    window.sidebarObserver = new MutationObserver(() => {
      if (!tree.querySelector('.file-row') || tree.querySelector('[role="status"]')) window.sidebarBlanked = true;
    });
    window.sidebarObserver.observe(tree, { childList: true, subtree: true });
  });
  for (const index of [22, 23]) {
    await folder().getByRole('button', { name: chapters[index], exact: true }).click();
    await name(chapters[index]);
    assert.equal(await filter.inputValue(), '卷');
    assert.equal(await currentScroll(folder()), directoryTop);
    assert.equal(await folder().getByRole('button', { name: chapters[index], exact: true }).count(), 0);
  }
  assert.equal(await page.evaluate(() => {
    window.sidebarObserver.disconnect();
    return window.sidebarBlanked;
  }), false, 'A same-folder switch must keep the file rows visible');
  await folder().getByRole('button', { name: chapters[22], exact: true }).waitFor();
  await page.getByRole('button', { name: '刷新文稿列表', exact: true }).click();
  await until(() => page.getByRole('button', { name: '刷新文稿列表', exact: true }).isEnabled(), 'Directory refresh did not finish');
  assert.equal(await currentScroll(folder()), directoryTop);
  assert.equal(await filter.inputValue(), '卷');

  await scope('workspace').click();
  assert.equal(await filter.inputValue(), '记录');
  assert.equal(await currentScroll(workTree()), filteredWorkspaceTop);
  await filter.fill('');
  assert.equal(await expanded('资料'), true);
  assert.equal(await expanded('卷册'), true);
  assert.equal(await expanded('小节'), false);
  const beforeRefresh = await scroll(workTree(), 610);
  await page.getByRole('button', { name: '刷新文稿列表', exact: true }).click();
  await page.getByText('文稿列表已刷新。', { exact: true }).waitFor();
  assert.equal(await currentScroll(workTree()), beforeRefresh);
  assert.equal(await expanded('卷册'), true);

  await scope('directory').click();
  assert.equal(await filter.inputValue(), '卷');
  assert.equal(await currentScroll(folder()), directoryTop);
  await openPath(copied);
  assert.equal(await folder().getByRole('button', { name: chapters[24], exact: true }).count(), 0);
  await openPath(path.join(longDirectory, chapters[23]));
  assert.equal(await currentScroll(folder()), directoryTop);
  assert.equal(await filter.inputValue(), '卷');
  await filter.fill('');
  await openPath(copied);

  await menu('preferences');
  await page.getByRole('button', { name: '通用', exact: true }).click();
  const language = page.locator('[data-preference="uiLanguage"] [role=combobox]');
  await selectSetting(language, 'en');
  await page.getByRole('dialog', { name: 'Preferences' }).waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  await until(async () => (await page.evaluate(() => window.inkstone.getPreferences())).uiLanguage === 'en', 'The English locale was not persisted');
  assert.match(JSON.stringify((await app.snapshot()).menus), /File/);
  await page.keyboard.press('Escape');
  await page.getByRole('navigation', { name: 'Documents in this folder' }).getByRole('button', { name: path.basename(next) }).waitFor();
  assert.deepEqual(errors, []);
  await app.close();
  app = await openQaWindow(binary, { root, profile, workspace, args: [copied] });
  ({ page, menu } = app);
  await page.getByRole('button', { name: 'Save', exact: true }).waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  await menu('preferences');
  await page.getByRole('button', { name: 'General', exact: true }).click();
  await selectSetting(page.locator('[data-preference="uiLanguage"] [role=combobox]'), 'system');
  const expected = await page.evaluate(() => window.inkstone.getSystemUiLanguage());
  await until(async () => await page.locator('html').getAttribute('lang') === expected, 'UI does not follow the system locale');
  await page.keyboard.press('Escape');
  await app.close();
  console.log('PASS sidebar scroll, filters and folder expansion across file and view switches, plus Save As, manual refresh, open permissions and language settings.', root);
} finally {
  await app.stop();
}
