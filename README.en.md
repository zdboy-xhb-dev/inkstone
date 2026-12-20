<p align="right"><a href="./README.md">简体中文</a> &nbsp;|&nbsp; <strong>English</strong></p>

<p align="center">
  <a href="https://zdboy-xhb-dev.github.io/inkstone/"><img src="./assets/inkstone.png" width="104" height="104" alt="Inkstone"></a>
</p>

<h1 align="center">Inkstone</h1>

<h3 align="center">Markdown, ready to read.</h3>

<p align="center">
  <strong>A lightweight Markdown reader for Windows.</strong><br>
  Quick to start, comfortable to read.
</p>

<p align="center">
  <a href="https://github.com/zdboy-xhb-dev/inkstone/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/zdboy-xhb-dev/inkstone?label=release&amp;color=107c70"></a>
  <a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-30363d"></a>
  <br>
  <a href="https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.3/Inkstone_0.38.3_x64-setup.exe"><img alt="Download Windows x64 installer" src="https://img.shields.io/badge/Windows%20x64-Installer-0078d4"></a>
  <a href="https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.3/Inkstone_0.38.3_x64-portable.zip"><img alt="Download portable ZIP for Windows x64" src="https://img.shields.io/badge/Portable-ZIP-107c70"></a>
</p>

<p align="center">
  <a href="https://zdboy-xhb-dev.github.io/inkstone/">Website</a> ·
  <a href="https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.3/Inkstone_0.38.3_x64-setup.exe"><strong>Download for Windows</strong></a> ·
  <a href="https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.3/Inkstone_0.38.3_x64-portable.zip">Portable ZIP</a> ·
  <a href="./USAGE.md">Guide (中文)</a> ·
  <a href="https://github.com/zdboy-xhb-dev/inkstone/releases">Releases</a>
</p>

## Read and edit Markdown in one place

Open a project README or your own notes. Use the outline to jump to a section and edit the text right there. Headings, quotes, and lists take shape as you type. Press <kbd>Ctrl</kbd> + <kbd>/</kbd> to see the Markdown source. Press it again to return to the formatted view.

![A Markdown note in light mode with a quote, a table, and a checklist](docs/media/write.webp)

| Edit Markdown alongside the outline | Preview a Mermaid diagram as you write |
| --- | --- |
| [![Markdown source view](docs/media/source.webp)](docs/media/source.webp) | [![Mermaid source and a route diagram](docs/media/read.webp)](docs/media/read.webp) |

Write equations, highlight code, import XMind maps as Markdown outlines, or export notes to HTML and PDF. Your files stay in the folders you choose. If a file has changed since a draft was saved, you can compare the two versions before deciding which one to keep.

## Also read TXT files

Reopen a TXT file to pick up where you left off.

![Inkstone in dark mode with a chapter outline beside the text](docs/media/reader.webp)

- **Start reading right away.** For large TXT files that support progressive loading, the opening paragraphs appear while the rest loads in the background. You can edit once the whole file is ready.
- **Set your own pace.** In TXT reading mode, press <kbd>←</kbd> or <kbd>→</kbd> to turn a page. Use <kbd>↑</kbd> and <kbd>↓</kbd> to scroll by an amount you choose in Preferences.
- **Revisit a favorite chapter.** Select its title in the outline to jump straight there. Switch to dark mode for late-night reading.

## Download and install

On the welcome page, select Markdown (.md, .markdown, .mdown, .mkd) and plain text (.txt) independently. Both options are unchecked on a new installation. To change an existing Windows default, go to Settings → Apps → Default apps. After installation, search for **Inkstone** or **墨页** in the Windows Start menu. The last step of the installer offers a desktop shortcut. To uninstall, use Windows Settings → Apps or run `uninstall.exe` in the installation folder.

| Windows x64 | Which one should I choose? |
| --- | --- |
| [Installer (EXE)](https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.3/Inkstone_0.38.3_x64-setup.exe) | Recommended for first-time users. Installs for your Windows account and downloads WebView2 if needed. |
| [Portable ZIP](https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.3/Inkstone_0.38.3_x64-portable.zip) | If you already have WebView2, extract the entire archive and run `Inkstone-win32-x64/Inkstone.exe`. |

Both editions require [Microsoft Edge WebView2](https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download-section). Preferences, reading positions, and drafts stay in your Windows user profile when you move the portable folder.

Inkstone can follow your system language. To switch from Chinese to English, press <kbd>Ctrl</kbd> + <kbd>,</kbd> and choose **通用 → 界面语言 → English**.

<details>
<summary>How do I verify my download?</summary>

The Windows binaries for 0.38.3 are unsigned. Compare the SHA-256 hash with the [published checksums](https://github.com/zdboy-xhb-dev/inkstone/releases/download/v0.38.3/SHA256SUMS.txt). Do not run a file if its source is unclear or its hash differs.

```powershell
Get-FileHash .\Inkstone_0.38.3_x64-setup.exe -Algorithm SHA256
```

</details>

<details>
<summary>What was tested with long documents?</summary>

Tests in the 0.3.8 series covered reading, editing, saving, and reopening a 50 MiB Chinese TXT file. A separate document with 244,000 numbered lines was used to check position recovery. Some encodings and draft recovery cases require a full read. Opening times depend on the file, storage, and runtime.

[Progressive loading](src-tauri/src/storage/session.rs) · [Document integration tests](tests/tauri-document-integration.mjs)

</details>

## Run from source

On Windows x64, install Node.js 24, stable Rust with the MSVC toolchain, Visual Studio 2022 C++ Build Tools, the Windows SDK, and WebView2. Run these commands from the project root.

```powershell
npm ci
npm run tauri -- dev
```

Packaging requires NSIS and the Microsoft WebView2 bootstrapper. The first build may need internet access. The following command produces an unsigned installer.

```powershell
npm run tauri -- build --target x86_64-pc-windows-msvc --features native-startup --bundles nsis --ci --no-sign --no-binary-patching -- --locked
```

## Feedback and license

When [reporting an issue](https://github.com/zdboy-xhb-dev/inkstone/issues), include your Windows version, file format, approximate file size, and steps to reproduce it. Please use a shareable sample in place of a private document. [Pull requests](https://github.com/zdboy-xhb-dev/inkstone/pulls) are welcome.

[MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.txt)
