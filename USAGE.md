# 墨页 Inkstone 0.38.5 · Windows x64

墨页是一款启动快、读起来舒服的 Windows Markdown 阅读器。字号、行距和页宽都能调，也能离线编辑。点击大纲中的标题就能跳到对应章节。写作时按 Ctrl + / 切换源码与排版视图。无需注册，离线可用。

墨页也支持 TXT 续读。对于支持分段打开的长篇 TXT，可以先读开头，其余内容在后台载入。

## 运行

安装版可从 Windows「已安装的应用」卸载，也可在安装目录中双击 `卸载墨页.exe` 或 `uninstall.exe`。两个入口执行相同的卸载流程。便携版无需卸载，退出后删除解压目录即可。

两个版本都需要 Windows x64 和 Microsoft Edge WebView2 Evergreen Runtime。运行时就绪后，墨页可离线使用。

- **便携版**。解压 `Inkstone_0.38.5_x64-portable.zip`，双击 `Inkstone-win32-x64/Inkstone.exe`。如果系统缺少 WebView2，请先安装[微软提供的 Evergreen 运行时](https://developer.microsoft.com/microsoft-edge/webview2/)。离线电脑可使用提前下载的 x64 独立安装程序。
- **文件关联**。安装向导首页可分别勾选 Markdown（.md、.markdown、.mdown、.mkd）和纯文本（.txt）。首次安装时两项默认均不勾选。重新运行安装程序时可取消勾选，移除墨页注册的关联。Windows 已指定其他默认应用时，可在「设置 → 应用 → 默认应用」里按扩展名更改。
- **安装版**。运行 `Inkstone_0.38.5_x64-setup.exe`，按简体中文或英文向导为当前用户安装。开始菜单中搜索「墨页」或「Inkstone」即可打开。安装完成时可勾选创建桌面快捷方式。安装包内含 WebView2 引导程序。系统缺少 WebView2 时，引导程序需要联网下载并静默安装运行时。安装包还会注册 HTML、Mermaid 与 XMind 文件类型。

便携版和安装版都使用 `%LOCALAPPDATA%\local.inkstone.tauri` 保存工作区记录、偏好和草稿。移动便携包文件夹不会一并迁移这些数据。

通过「打开」或把文件路径传给 `Inkstone.exe` 打开文稿。`Ctrl+S` 保存，`Ctrl+/` 切换排版和源码，`Ctrl+,` 打开偏好。TXT 的「阅读」模式中，`↑` `↓` 按偏好步长滚动，`←` `→` 翻页。点击状态栏的编码可显式重开或转码另存。对于有外部改动的恢复草稿，可先比较，再另存或重新加载磁盘版本。

打开 `.html` 或 `.htm` 即可编辑源码，并在下方查看离线静态预览。「网页预览」或 `Ctrl+/` 可切换预览。保存与另存使用原始源码，沿用文稿的编码和换行策略。预览仅展示静态内容；页面脚本、表单提交和外部资源不会运行或加载。超过 1,048,576 个 UTF-16 码元的 HTML 使用分段源码编辑。

左侧「文稿」页签打开文件后优先显示「当前目录」，列出同一文件夹里的其他 Markdown 和 TXT；切到「工作区」浏览原来的目录树。「偏好设置 → 通用 → 界面语言」可选简体中文、English 或跟随系统，切换后即时应用。

`.mmd` 和 `.mermaid` 可直接打开、编辑源码和离线预览，也可在 Markdown 的 `mermaid` 围栏中使用。图型覆盖以随包分发的 Mermaid 11.17.2 内置语法为准。

## 从旧版副本导入

可在源码工作区通过 `node scripts/capture-legacy-snapshot.mjs <旧用户目录副本> <新的快照目录>` 生成 `snapshot.json`。使用旧数据的离线副本，保持 `preferences.json`、`workspace.json` 和 `webview2/EBWebView/Default/Local Storage/leveldb` 或 `Local Storage/leveldb` 的目录层级。工具在独立临时浏览器档案中读取草稿。同已有 JSON 快照一样，用 PowerShell 为这次启动指定快照路径。导入和去重记录保存在新版档案中。

```powershell
$env:INKSTONE_LEGACY_SNAPSHOT = 'C:\备份\墨页快照\snapshot.json'
.\Inkstone.exe
Remove-Item Env:INKSTONE_LEGACY_SNAPSHOT
```

## 在源码工作区复验发行

使用 Windows x64、Node.js 24、Rust MSVC x64、Visual Studio 2022 C++ 生成工具、Windows SDK、WebView2、Edge 或 Chromium、7-Zip，以及 PATH 上的 Poppler `pdfinfo`、`pdftotext`、`pdfimages` 和 `pdftoppm`。在交互式 Windows 桌面执行以下命令。

```powershell
npm ci
node scripts/verify-tauri-release.mjs
```

验证会构建当前源码，运行前端和 Rust 回归并解包核对便携 ZIP 与 NSIS 中的应用内容。解包后的正式版使用隔离文稿验收源码与排版切换、混合稿 HTML/PDF、公式和图表、XMind、50 MiB TXT、外部打开队列及 Windows 打印取消。QA 宿主还覆盖草稿恢复、完整偏好、双向 Tab、九种编码、当前目录切换和中英文界面，以及完整的桌面、菜单和长文大纲用例。打印取消验收需要 Windows 打印服务和可用的默认打印机。命令日志写入 `test-results/tauri-release-*`。首份产物进入 `release/0.38.5/`，后续通过的构建使用 `release/0.38.5-<验收编号>/`，具体路径见命令输出。失败时验证以非零状态退出。

单独复跑宿主回归时，先运行 `npm run build`，再在 x64 Native Tools 命令行构建 QA 版本。测试只启动和关闭本次创建的进程。

```powershell
cargo build --manifest-path src-tauri/Cargo.toml --locked --features custom-protocol,qa
node src-tauri/tests/windows-host.mjs src-tauri/target/debug/inkstone.exe
node tests/tauri-txt-reader.mjs src-tauri/target/debug/inkstone.exe
node tests/tauri-recovery.mjs src-tauri/target/debug/inkstone.exe
node tests/tauri-production.mjs release/0.38.5/Inkstone-win32-x64/Inkstone.exe
```

开源声明随包分发。依赖变动后，核对依赖包内的许可证及 `scripts/licenses/` 中的补充原文，运行 `node scripts/release-notices.mjs` 更新第三方声明，再运行 `node scripts/release-notices.mjs --check` 检查结果。
