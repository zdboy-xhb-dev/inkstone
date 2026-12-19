<p align="right"><strong>简体中文</strong> &nbsp;|&nbsp; <a href="./README.en.md">English</a></p>

<p align="center">
  <a href="https://zdboy-xhb-dev.github.io/inkstone/"><img src="./assets/inkstone.png" width="104" height="104" alt="墨页"></a>
</p>

<h1 align="center">墨页 Inkstone</h1>

<h3 align="center">Markdown，即开即读。</h3>

<p align="center">
  <strong>墨页，一款轻快的 Markdown 阅读器。</strong><br>
  启动快，读得舒服。
</p>

<p align="center">
  <a href="https://github.com/zdboy-xhb-dev/inkstone/releases/latest"><img alt="最新版本" src="https://img.shields.io/github/v/release/zdboy-xhb-dev/inkstone?label=release&amp;color=107c70"></a>
  <a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-30363d"></a>
  <br>
  <a href="https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.2/Inkstone_0.38.2_x64-setup.exe"><img alt="下载 Windows x64 安装版" src="https://img.shields.io/badge/Windows%20x64-Installer-0078d4"></a>
  <a href="https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.2/Inkstone_0.38.2_x64-portable.zip"><img alt="下载 Windows x64 便携版" src="https://img.shields.io/badge/Portable-ZIP-107c70"></a>
</p>

<p align="center">
  <a href="https://zdboy-xhb-dev.github.io/inkstone/">官网</a> ·
  <a href="https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.2/Inkstone_0.38.2_x64-setup.exe"><strong>下载安装版</strong></a> ·
  <a href="https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.2/Inkstone_0.38.2_x64-portable.zip">便携版 ZIP</a> ·
  <a href="./USAGE.md">使用手册</a> ·
  <a href="https://github.com/zdboy-xhb-dev/inkstone/releases">发布记录</a>
</p>

## 打开 Markdown，直接读，也能改

打开项目的 README 或自己的笔记，点击大纲就能跳到要看的小节。直接在正文里修改，标题、引用和清单随输入排好版。按 <kbd>Ctrl</kbd> + <kbd>/</kbd> 切换到源码，再按一次回到排版视图。

![浅色界面下的 Markdown 笔记，含引用、表格和清单](docs/media/write.webp)

| 对照大纲改原文 | 边写 Mermaid 边看流程图 |
| --- | --- |
| [![Markdown 源码视图](docs/media/source.webp)](docs/media/source.webp) | [![Mermaid 源码与路线图预览](docs/media/read.webp)](docs/media/read.webp) |

还可以写公式、给代码加高亮、把 XMind 导入为 Markdown 大纲，或将笔记导出为 HTML 和 PDF。文稿保存在你选的文件夹里。如果恢复草稿时发现原文件已被改动，可以先对比两个版本，再决定保留哪份。

## 也能读 TXT，记住上次的位置

再打开同一份 TXT，墨页会回到上次停下的地方。

![墨页深色阅读模式，左侧是《雨停在檐上》的章节目录，右侧是正文](docs/media/reader.webp)

- **先读开头。** 对于支持分段打开的长篇 TXT，墨页会先显示开头。你读前几段时，后面的内容在后台载入。全文载入后就能编辑。
- **按自己的节奏翻页。** 在 TXT 阅读模式下，用 <kbd>←</kbd> <kbd>→</kbd> 翻页，用 <kbd>↑</kbd> <kbd>↓</kbd> 滚动。每次滚动多少，可以自己定。
- **重读喜欢的章节。** 在大纲里点章节名就能跳转。晚上可以换成深色，继续往下读。

## 下载与安装

安装向导首页可分别勾选「关联 Markdown 文件（.md 等）」和「关联纯文本文件（.txt）」。首次安装时两项默认均不勾选。如果 Windows 已指定其他默认应用，可在「设置 → 应用 → 默认应用」中更改。安装后，在 Windows 开始菜单搜索 **墨页** 或 **Inkstone**。安装向导最后一步可以选择创建桌面快捷方式。卸载时，在安装目录双击 `卸载墨页.exe`，也可以使用 Windows「已安装的应用」。

| Windows x64 | 怎么选 |
| --- | --- |
| [安装版 EXE](https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.2/Inkstone_0.38.2_x64-setup.exe) | 第一次使用推荐。为当前用户安装，自动检测 WebView2，缺少时联网下载安装。 |
| [便携版 ZIP](https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.2/Inkstone_0.38.2_x64-portable.zip) | 已有 WebView2，想免安装使用。完整解压后，双击 `Inkstone-win32-x64/Inkstone.exe`。 |

两版都需要 [Microsoft Edge WebView2](https://developer.microsoft.com/zh-cn/microsoft-edge/webview2/#download-section)。偏好、阅读进度和草稿保存在当前 Windows 用户目录，复制便携文件夹不会把它们一起带走。

界面可跟随系统，也可按 <kbd>Ctrl</kbd> + <kbd>,</kbd> 打开「偏好设置 → 通用 → 界面语言」，选择简体中文或 English。

<details>
<summary>如何核对下载文件？</summary>

0.38.2 的 Windows 程序未签名。请将下载文件的 SHA-256 与[校验清单](https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.2/SHA256SUMS.txt)中对应的值比较。来源不明或摘要不符时，请勿运行。

```powershell
Get-FileHash .\Inkstone_0.38.2_x64-setup.exe -Algorithm SHA256
```

</details>

<details>
<summary>长文阅读与续读的验证范围</summary>

0.3.8 系列用 50 MiB 的中文 TXT 验证了阅读、编辑、保存和重新打开，用 244,000 行的编号文稿核对了续读位置。部分编码或需要恢复草稿的文稿会先完整读取。实际打开速度取决于文件、磁盘和运行环境。

[分段读取实现](src-tauri/src/storage/session.rs) · [文稿集成测试](tests/tauri-document-integration.mjs)

</details>

## 从源码运行

在 Windows x64 上准备 Node.js 24、Rust stable MSVC、Visual Studio 2022 C++ 生成工具、Windows SDK 和 WebView2。在项目根目录运行以下命令。

```powershell
npm ci
npm run tauri -- dev
```

打包需要 NSIS 和微软 WebView2 引导器，首次构建可能需要联网。下面的命令生成未签名的安装程序。

```powershell
npm run tauri -- build --target x86_64-pc-windows-msvc --features native-startup --bundles nsis --ci --no-sign --no-binary-patching -- --locked
```

## 反馈与许可

[提交问题](https://github.com/zdboy-xhb-dev/inkstone/issues)时，请附上 Windows 版本、文件格式、大小和复现步骤。涉及私人文稿时，请换用能复现问题的公开样本。欢迎提交 [Pull Request](https://github.com/zdboy-xhb-dev/inkstone/pulls)。

[MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.txt)
