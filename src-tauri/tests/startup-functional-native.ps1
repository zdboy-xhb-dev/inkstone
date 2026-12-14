# Called only by the isolated native QA case. No foreground changes, system
# keystrokes, pointer injection, clipboard access or process enumeration.
param(
    [Parameter(Mandatory=$true)][ValidateSet('first','undo','focus','edit','last','check','dark','light')][string]$Action,
    [Parameter(Mandatory=$true)][ValidatePattern('^[xyz]*InkstoneTarget[0-9a-f]{24}$')][string]$Prefix
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class InkstoneEditorTarget {
    [StructLayout(LayoutKind.Sequential)] struct GuiThread {
        public uint size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public int left, top, right, bottom;
    }
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint owner);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiThread info);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr hwnd);
    [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr hwnd, int index);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassNameW(IntPtr hwnd, StringBuilder name, int count);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp, uint flags, uint timeout, out UIntPtr result);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint msg, IntPtr wp, StringBuilder text, uint flags, uint timeout, out UIntPtr result);

    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
    [DllImport("gdi32.dll")] static extern uint GetPixel(IntPtr dc, int x, int y);
    static bool HasBackground(IntPtr editor, uint expected) {
        Rect bounds;
        if (!GetClientRect(editor, out bounds) || bounds.right < 80 || bounds.bottom < 80) return false;
        IntPtr dc = GetDC(editor);
        if (dc == IntPtr.Zero) return false;
        try {
            int matching = 0;
            for (int x = 1; x <= 7; x++)
                for (int y = 1; y <= 7; y++)
                    if (GetPixel(dc, bounds.right * x / 8, bounds.bottom * y / 8) == expected) matching++;
            return matching >= 25;
        } finally { ReleaseDC(editor, dc); }
    }

    static IntPtr Verify(uint pid, IntPtr main, IntPtr expected) {
        uint owner;
        uint thread = GetWindowThreadProcessId(main, out owner);
        var info = new GuiThread();
        info.size = (uint)Marshal.SizeOf(info);
        if (thread == 0 || owner != pid)
            throw new InvalidOperationException("QA window identity lost");
        if (GetForegroundWindow() != main)
            throw new InvalidOperationException("QA window lost the foreground; no input or refocus attempted");
        if (!GetGUIThreadInfo(thread, ref info))
            throw new InvalidOperationException("QA GUI thread query failed");
        if (info.active != main)
            throw new InvalidOperationException("Foreground QA main is not the active thread window");
        IntPtr editor = info.focus;
        if (editor == IntPtr.Zero || GetWindowThreadProcessId(editor, out owner) != thread || owner != pid || GetParent(editor) != main ||
            (expected != IntPtr.Zero && editor != expected) || !IsWindowVisible(editor) || !IsWindowEnabled(editor))
            throw new InvalidOperationException("Focused window is not the same enabled QA child");
        var name = new StringBuilder(64);
        if (GetClassNameW(editor, name, name.Capacity) == 0 || !String.Equals(name.ToString(), "RICHEDIT50W", StringComparison.OrdinalIgnoreCase) ||
            (GetWindowLongW(editor, -16) & 0x800) != 0)
            throw new InvalidOperationException("Expected a writable Rich Edit 50 control");
        return editor;
    }
    static ulong Message(IntPtr editor, uint msg, int param) {
        UIntPtr result;
        if (SendMessageTimeoutW(editor, msg, (IntPtr)param, IntPtr.Zero, 0x22, 2000, out result) == IntPtr.Zero)
            throw new InvalidOperationException("QA control did not acknowledge the targeted message");
        return result.ToUInt64();
    }
    public static long Run(uint pid, long mainHandle, long expectedHandle, string prefix, string action) {
        IntPtr main = new IntPtr(mainHandle);
        IntPtr editor = Verify(pid, main, new IntPtr(expectedHandle));
        var text = new StringBuilder(100);
        UIntPtr count;
        if (SendMessageTimeoutW(editor, 0x0d, (IntPtr)text.Capacity, text, 0x22, 2000, out count) == IntPtr.Zero ||
            !text.ToString().StartsWith(prefix, StringComparison.Ordinal))
            throw new InvalidOperationException("The focused body is not the exact synthetic fixture");
        if (action == "first" && Message(editor, 0xb0, 0) != 0)
            throw new InvalidOperationException("The natural first-key selection is not at zero");
        Verify(pid, main, editor);
        switch (action) {
            case "first": Message(editor, 0x102, 'x'); break;
            case "undo": Message(editor, 0x304, 0); break;
            case "focus": Message(editor, 0x100, 0x77); break;
            case "edit": Message(editor, 0x102, 'y'); break;
            case "last": Message(editor, 0x102, 'z'); break;
            case "dark": case "light":
                var watch = System.Diagnostics.Stopwatch.StartNew();
                while (!HasBackground(editor, action == "dark" ? 0x222420u : 0xf9fcfdu)) {
                    if (watch.ElapsedMilliseconds > 5000) throw new InvalidOperationException("The native body did not repaint in the requested theme");
                    System.Threading.Thread.Sleep(16);
                    Verify(pid, main, editor);
                }
                Verify(pid, main, editor);
                break;
            case "check": break;
            default: throw new InvalidOperationException("Unrecognized QA action");
        }
        return editor.ToInt64();
    }
}
'@
$target = Get-Process -Id ([int]$env:INKSTONE_QA_APP_PID) -ErrorAction Stop
if (!$target.Path -or !$env:INKSTONE_QA_APP_EXE -or $target.Path -ne $env:INKSTONE_QA_APP_EXE) {
    throw 'The QA PID no longer points to the isolated executable'
}
[InkstoneEditorTarget]::Run($target.Id, [long]$env:INKSTONE_QA_MAIN_HWND, [long]$env:INKSTONE_QA_EDITOR_HWND, $Prefix, $Action)
