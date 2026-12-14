import type { DocumentData, InkstoneAPI, Workspace } from './types';
import { DEFAULT_PREFERENCES } from './preferences';

export const demoMarkdown = `# 把想法，慢慢写清楚

写作是一件安静的事。留一点空白，让注意力回到文字本身。

> 不必急着写得完美，先把心里的话留下来。

## 一个舒服的起点

这是你的第一份 **Markdown 文稿**。在这里，内容会随着输入自然排版：用 \x60#\x60 开始一个标题，用 \x60-\x60 列出想法，也可以直接从一段话开始。

### 今天想完成的事

- [x] 找到一个安静的角落
- [x] 写下第一个想法
- [ ] 给故事一个新的开头

## 让文字有自己的层次

**重点**可以加粗，*一闪而过的念头*可以用斜体。你也可以插入表格，整理散落的线索。

| 片段 | 状态 | 下一步 |
| --- | --- | --- |
| 清晨的街道 | 已记录 | 补充细节 |
| 一段对话 | 待展开 | 找到声音 |

### 一小段代码

\x60\x60\x60javascript
const thought = '把注意力交还给文字';
console.log(thought);
\x60\x60\x60

## 接下来，写你自己的故事

按 **Ctrl + S** 保存文稿；用 **Ctrl + /** 在排版与源码之间切换。点击右侧大纲，可以快速回到任意章节。

---

每一页，都从一句话开始。
`;

// Browser-only preview uses the same UI. Desktop always uses its native bridge.
export function createPreviewAPI(): InkstoneAPI {
  let preferences = { ...DEFAULT_PREFERENCES };
  const document: DocumentData = { path: 'preview/欢迎使用.md', name: '欢迎使用.md', markdown: demoMarkdown, revision: 'preview' };
  const workspace = (): Workspace => ({ root: '浏览器预览 · 文件操作请使用桌面版', tree: [{ name: document.name, path: document.path, relativePath: document.name, kind: 'file' }], document });
  const unavailable = (): never => { throw new Error('请在墨页桌面版中使用原生文件操作。'); };
  return {
    getOpenRequests: async () => [], openRequestedFile: async () => unavailable(),
    dismissOpenRequest: async () => {}, onOpenRequestsChanged: () => () => {},
    getPreferences: async () => preferences,
    savePreferences: async patch => (preferences = { ...preferences, ...patch }),
    resetPreferences: async () => (preferences = { ...DEFAULT_PREFERENCES }),
    syncMenuState: () => {}, openRecentFile: async () => document, revealFile: async () => unavailable(),
    writeClipboard: async input => navigator.clipboard.writeText(input.text), readClipboard: async () => navigator.clipboard.readText(),
    getReference: async () => demoMarkdown, resolveImage: async input => input.src.startsWith('data:') ? input.src : null,
    getWorkspace: async () => workspace(), chooseWorkspace: async () => unavailable(), refreshWorkspace: async () => workspace(),
    openFile: async () => unavailable(), readFile: async () => document,
    saveFile: async () => unavailable(), createFile: async () => unavailable(), exportFile: async () => unavailable(),
    confirmUnsaved: async () => 'cancel', pickImage: async () => unavailable(), setDirty: () => {}, onMenuAction: () => () => {}, finishClose: () => {},
  };
}
