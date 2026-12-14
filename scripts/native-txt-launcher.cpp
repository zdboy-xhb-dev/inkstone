// Optional portable entry for testing the native TXT surface. Build with MSVC
// x64, /std:c++17 /utf-8 /MT /O2 /EHsc /link /SUBSYSTEM:WINDOWS.
#define NOMINMAX
#include <windows.h>
#include <commdlg.h>
#include <shellapi.h>
#include <filesystem>
#include <string>
#pragma comment(lib, "comdlg32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "user32.lib")

namespace fs = std::filesystem;

static int error(const wchar_t* message) {
    MessageBoxW(nullptr, message, L"墨页 · 原生首屏试用", MB_ICONWARNING | MB_OK);
    return 1;
}

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    wchar_t buffer[32768]{};
    const auto n = GetModuleFileNameW(nullptr, buffer, ARRAYSIZE(buffer));
    if (!n || n >= ARRAYSIZE(buffer)) return error(L"无法定位程序目录。");
    const auto app = fs::path(buffer).parent_path() / L"Inkstone-win32-x64" / L"Inkstone.exe";
    if (GetFileAttributesW(app.c_str()) == INVALID_FILE_ATTRIBUTES)
        return error(L"请解压完整便携包，并保留同目录下的 Inkstone-win32-x64 文件夹。");

    int count = 0;
    auto args = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!args) return error(L"无法读取文件路径。");
    std::wstring file = count == 2 ? args[1] : L"";
    LocalFree(args);
    if (count > 2) return error(L"请一次选择一份 TXT 文稿。");
    if (count == 1) {
        buffer[0] = 0;
        OPENFILENAMEW dialog{sizeof(OPENFILENAMEW)};
        dialog.lpstrFile = buffer;
        dialog.nMaxFile = ARRAYSIZE(buffer);
        dialog.lpstrFilter = L"文本文件 (*.txt)\0*.txt\0";
        dialog.lpstrTitle = L"墨页 · 原生首屏试用  |  选择首次打开的大型 UTF-8 BOM 文稿";
        dialog.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_DONTADDTORECENT;
        if (!GetOpenFileNameW(&dialog))
            return CommDlgExtendedError() ? error(L"无法打开文件选择窗口。") : 0;
        file = buffer;
    }
    if (file.empty() || file.find(L'"') != std::wstring::npos || _wcsicmp(fs::path(file).extension().c_str(), L".txt"))
        return error(L"请选择 TXT 文稿。其他格式请用 Inkstone.exe 打开。");
    const auto size = GetFullPathNameW(file.c_str(), ARRAYSIZE(buffer), buffer, nullptr);
    if (!size || size >= ARRAYSIZE(buffer)) return error(L"无法定位文稿。");
    const auto attributes = GetFileAttributesW(buffer);
    if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_DIRECTORY))
        return error(L"无法访问所选文稿。");

    // Only this process and its child see the override. Inkstone retains its
    // normal single-instance handling and checks native eligibility itself.
    if (!SetEnvironmentVariableW(L"INKSTONE_STARTUP_MODE", L"native"))
        return error(L"无法启用原生首屏试用。");
    auto command = L"\"" + app.wstring() + L"\" \"" + buffer + L"\"";
    STARTUPINFOW startup{sizeof(STARTUPINFOW)};
    PROCESS_INFORMATION child{};
    if (!CreateProcessW(app.c_str(), command.data(), nullptr, nullptr, FALSE, 0, nullptr,
                        app.parent_path().c_str(), &startup, &child))
        return error(L"墨页启动失败，请检查便携包是否完整。");
    CloseHandle(child.hThread);
    CloseHandle(child.hProcess);
    return 0;
}
