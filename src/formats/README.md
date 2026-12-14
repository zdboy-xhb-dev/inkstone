# 公式、图表和 XMind 的接入约定

从 `./formats` 导入。该模块只接收内存数据，调用方负责选择、授权、保存和文件版本。

## 编辑器

- `mathAt(text, from)` 供 Markdown 行内或块 tokenizer 在允许公式的位置调用。`scanMarkdownFormats(markdown)` 可直接在原文缓冲中定位常见行内公式、块公式和顶层围栏。`from/to` 及 `sourceFrom/sourceTo` 是 JavaScript UTF-16 原文半开区间。`raw` 保留定界符及空白。内核已有 Markdown 词法器时，应使用其代码、链接、HTML 和容器节点上下文；嵌套围栏可直接用 `diagramFromFence(info, token.text)`。
- `await mountFormatPreview(target, input, { theme, macros, equationTags })` 给现有 NodeView 或图表预览安装静态内容。传入 `{kind:'math',source,displayMode}` 或 `{kind:'diagram',source,language}`。在源区取得焦点或视图销毁时调用 `cancelFormatPreview(target)`，源文编辑、IME、撤销及复制继续使用内核原文。调用方可按输入节流。同一节点只安装最后一次结果。
- `collectEquationTags(formats)` 从文稿顺序收集显式 `\tag{…}\label{…}`，也为带 `\label` 的未 `\tag` 块编号。它可传给 NodeView 以解析行内或独立的 `\ref{…}` 和 `\eqref{…}`。用户宏传 `{ '\\RR': '\\mathbb{R}' }` 等文档级字符串定义。单公式中的自定义宏不会污染相邻公式。KaTeX 的 MathML 注释保留未展开的 LaTeX，编号不会改写原稿。
- `formatForPath(name)` 识别 `.mmd`、`.mermaid`、`.xmind`。两种 Mermaid 文本可继续按文稿服务读写，在源码区旁调用 `mountFormatPreview(preview, {kind:'diagram',language:'mermaid',source:markdown})`。保存 `markdown` 原文即可。

## HTML、PDF 与打印

由编辑器为 `DOMSerializer` 生成 `createFormatPlaceholder(document, input)`，或建立同形状的惰性 `span`。属性是 `data-inkstone-format="math" data-display="block|inline"` 或 `data-inkstone-format="diagram" data-language="mermaid|flow|sequence"`，元素的文本是公式或图表源码，`data-raw` 可附带完整原文供错误时显示。完成普通 Markdown 元素和图片处理后，调用 `await renderFormatPlaceholders(template.content, {theme, macros})`，再取 `template.innerHTML`。返回值的 `css` 放入最终文档 `<head>` 的 `<style>`，`results` 可取局部错误。Tauri `export_file` 支持独立的 `stylesheet` 参数，将 `template.innerHTML` 和 `css` 分别作为 `html` 与 `stylesheet` 传入，供 HTML、PDF 和打印共用。

孤立图表或公式也可用 `renderFormat(input, options)` 取得 `html`，用 `getFormatStylesheet(true)` 取得含 KaTeX 字体的 CSS。预览与导出使用同一个渲染函数。公式是 KaTeX HTML + MathML，图表为 `data:image/svg+xml;base64,…` 形式的静态 SVG `<img>`。HTML 导出的 CSP 允许 `style-src 'unsafe-inline'; font-src data:; img-src data:`。MathML、KaTeX 的 `class`/生成式 `style` 和图的尺寸需在受限导出页面保留。旧 Electron 清洗只允许少量标签，且会剥离这些资源，因此调用方应先清洗普通内容，再替换由逻辑创建的占位节点。只在脱离 IPC 的导出页面使用完整生成文档，保持脚本和外链禁用。使用打印时等待 `document.fonts.ready` 和图片解码。

暂不执行 Mermaid 点击回调和外部资源引用。`flow` 适配常见节点形状、链路和 `yes/no` 分支。`sequence` 适配参与者、标题、消息和注释。带 `flowchart` / `graph` 或 `sequenceDiagram` 头的围栏原样交给 Mermaid。复杂的 flowchart.js 状态、带方向后缀的分支及链接按局部错误显示原源码。`flowchart-elk`、YAML `config.layout: elk`、C4、架构、雷达、Venn、事件建模、铁路语法等 11.17.2 内置图型共用同一静态 SVG 输出；`eventmodeling` 与 `venn` 的 HTML 标签会在 XML 序列化前转换为合法实体和自闭合空元素，保留在 `data:image/svg+xml` 中。

## XMind

在统一开档和外部队列按 `formatForPath` 分派。宿主应通过既有文稿授权逻辑读取 `.xmind` 二进制，前端将 `Uint8Array` 或 `ArrayBuffer` 交给 `await parseXMind(bytes)`。若宿主直接解 ZIP，可改交 `content.json` 给 `parseXMindContent`。现代容器读取所有画布及其附属和浮动主题，显示纯文本备注和标签。ZIP 和解压后的 `content.json` 分别限 50 MiB，主题最多嵌套 128 层。`renderXMindPreview(document, sheetIndex?)` 生成静态预览，`getFormatStylesheet()` 提供样式；用 `document.sheets` 建画布切换。资源、图片、关系线、链接、富文本备注样式及其他 XMind 排版信息走预览提示和兼容记录。预览不会解压资源条目。

导入时用 `xmindToMarkdown(document)` 产生新 Markdown 文稿的内容。调用方以新文稿流程选取 `.md` 目标，原 `.xmind` 路径仅作读取和最近记录。旧容器只有 `content.xml` 时收到 `legacy-xml`，需另存为现代格式后导入，当前无 XML 写回。`.merxmind` 保留待验证，本地基线未发现样本。现代 JSON 结构参考 [XMind 官方生成器序列化代码](https://github.com/xmindltd/xmind-generator/blob/af8e66ab57f480854671a45bccaa029151977534/src/internal/serializer.ts#L40-L118)。旧 XML 结构参考 [XMind 官方旧 SDK 模板](https://github.com/xmindltd/xmind-sdk-js/blob/d35e820a2d09995c69bbb452d4edc42b09a13946/src/common/templates/content.xml)。

## 发行依赖

| 根依赖精确版本 | 源代码 import | 发行用途与许可证 |
| --- | --- | --- |
| `katex@0.16.47` | `katex`、`katex/dist/katex.min.css?raw`、`katex/dist/fonts/*.woff2?inline` | 公式渲染按需打包，20 份 WOFF2 嵌入 CSS，MIT |
| `mermaid@11.17.2` | `import('mermaid')` | 图表渲染及图型分块按需打包，MIT |
| `@mermaid-js/layout-elk@0.2.3` | `import('@mermaid-js/layout-elk')` | `flowchart-elk` 与 `config.layout: elk` 的 ELK 布局，MIT；传递依赖 `elkjs@0.9.3` 随根锁固定 |
| `@zip.js/zip.js@2.25.1` | `import('@zip.js/zip.js/lib/zip-native.js')` | XMind ZIP 条目读取、大小与 CRC 校验，本地 JS 解压回退，BSD-3-Clause |

Vite 的 `?raw` 与 `?inline` 来自工程现有 `src/env.d.ts`。运行时的 Mermaid 传递依赖随根锁固定，发行许可证清单随根锁更新。`npm test` 包含格式源区间和 XMind 容器回归。`node tests/formats-browser.mjs` 使用已有 Vite 与 Playwright，构建隔离的测试页并验证本地字体、38 个注册 ID 的图型覆盖（旧 `state` 的 `defaultRenderer: dagre-d3` 兼容路由到等价的 `stateDiagram-v2`，保留原源码）、XMind 和断网 HTML/PDF；`INKSTONE_TEST_MERMAID_EVIDENCE` 指向目录时另存 eventmodeling/venn 标签截图与 PDF。
