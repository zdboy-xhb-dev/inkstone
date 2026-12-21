# Run only on a disposable Windows runner. This exercises the actual interactive NSIS wizard.
param([Parameter(Mandatory)][string]$Installer)
$ErrorActionPreference = 'Stop'
if ($env:TEST_RUNNER -ne 'github-hosted') { throw 'Requires a disposable GitHub-hosted VM' }
$dir = Join-Path $env:LOCALAPPDATA Inkstone
if (Test-Path $dir) { throw "Existing installation at $dir" }

Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class Wizard {
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct Point { public int X, Y; }
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect rect);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
    [DllImport("gdi32.dll")] static extern uint GetPixel(IntPtr dc, int x, int y);

    // A clipped sibling can still have WS_VISIBLE and accept BM_CLICK.
    // Verify the actual screen and hit target before driving the pointer.
    public static void CheckOption(IntPtr box, bool select) {
        Rect r;
        if (!GetWindowRect(box, out r) || !IsWindowEnabled(box)) throw new Exception("Missing checkbox");
        int height = r.Bottom - r.Top;
        var point = new Point { X = r.Left + height / 3, Y = r.Top + height / 2 };
        if (WindowFromPoint(point) != box) throw new Exception("Covered checkbox: " + Text(box));
        var dc = GetDC(IntPtr.Zero);
        try {
            int glyph = 0, label = 0;
            for (int y = r.Top + 1; y < r.Bottom - 1 && (glyph < 3 || label < 15); y += 2)
                for (int x = r.Left; x < r.Right; x += 2) {
                    uint color = GetPixel(dc, x, y);
                    if ((color & 255) >= 210 && ((color >> 8) & 255) >= 210 && ((color >> 16) & 255) >= 210) continue;
                    if (x < r.Left + height) glyph++;
                    else label++;
                }
            if (glyph < 3 || label < 15) throw new Exception("Missing visible checkbox or label: " + Text(box));
        } finally { ReleaseDC(IntPtr.Zero, dc); }
        if (!select) return;
        if (!SetCursorPos(point.X, point.Y) || WindowFromPoint(point) != box)
            throw new Exception("Cannot point at " + Text(box));
        mouse_event(2, 0, 0, 0, UIntPtr.Zero);
        mouse_event(4, 0, 0, 0, UIntPtr.Zero);
    }

    delegate bool Callback(IntPtr h, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, Callback callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h,int id);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder b,int n);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h,int msg,int w,StringBuilder l);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h,int msg,int w,int l);
    [DllImport("user32.dll")] public static extern IntPtr GetLastActivePopup(IntPtr h);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h,int msg,int w,IntPtr l);
    public static void Next(IntPtr dialog,IntPtr button) {
        if (!PostMessage(dialog, 0x111, 1, button)) throw new Exception("Cannot advance wizard");
    }
    public static string Text(IntPtr h) {
        var b = new StringBuilder(256);
        SendMessage(h, 13, b.Capacity, b);
        return b.ToString();
    }
    public static bool Checked(IntPtr h) { return SendMessage(h, 0xf0, 0, null).ToInt32()==1; }
    public static void Click(IntPtr h) {
        if (!PostMessage(h, 0xf5, 0, 0)) throw new Exception("Cannot click control");
    }
    public static List<IntPtr> Buttons(IntPtr dialog) {
        var buttons = new List<IntPtr>();
        EnumChildWindows(dialog, (h,data) => {
            var name = new StringBuilder(64);
            GetClassName(h,name,name.Capacity);
            if (IsWindowVisible(h) && name.ToString()=="Button") buttons.Add(h);
            return true;
        }, IntPtr.Zero);
        return buttons;
    }
}
'@

function Wait-Until($condition, $description) {
    $limit = (Get-Date).AddSeconds(40)
    do {
        Start-Sleep -Milliseconds 200
        if (& $condition) { return }
    } while ((Get-Date) -lt $limit)
    $process.Refresh()
    $dialog = [Wizard]::GetLastActivePopup($process.MainWindowHandle)
    $labels = [Wizard]::Buttons($dialog) | ForEach-Object { [Wizard]::Text($_) }
    throw "Timed out waiting for $description. $([Wizard]::Text($dialog)) buttons: $labels. History: $history"
}

$classes = 'HKEY_CURRENT_USER\Software\Classes'
$extensions = 'md','markdown','mdown','mkd','txt'
function Check-Associations([int]$mask) {
    foreach ($ext in $extensions) {
        $txt = $ext -eq 'txt'
        $class = if ($txt) { '纯文本文稿' } else { 'Markdown 文稿' }
        $bit = if ($txt) { 2 } else { 1 }
        $expected = if ($mask -band $bit) { $class } else { "Test.$ext" }
        $actual = [Microsoft.Win32.Registry]::GetValue("$classes\.$ext", '', $null)
        if ($actual -ne $expected) { throw "Mask $mask .$ext expected $expected, got $actual" }
        $command = [Microsoft.Win32.Registry]::GetValue("$classes\$class\shell\open\command", '', $null)
        if ($mask -band $bit) {
            if ($command -ne ('"{0}\Inkstone.exe" "%1"' -f $dir)) { throw "Unexpected .$ext command $command" }
        } elseif ($command) { throw "Unexpected handler for .$ext" }
    }
}

foreach ($ext in $extensions) {
    [Microsoft.Win32.Registry]::SetValue("$classes\.$ext", '', "Test.$ext")
}
foreach ($mask in 0,1,2,3) {
    $process = Start-Process -FilePath $Installer -PassThru
    Wait-Until {
        $process.Refresh()
        $process.MainWindowHandle -ne 0 -and
            ([Wizard]::Buttons($process.MainWindowHandle) | Where-Object { [Wizard]::Text($_) -match '\.txt' })
    } "TXT option (mask $mask)"
    $window = $process.MainWindowHandle
    Start-Sleep -Milliseconds 400 # Allow the welcome page to paint.
    $buttons = [Wizard]::Buttons($window)
    foreach ($bit in 1,2) {
        $pattern = if ($bit -eq 1) { '\.md' } else { '\.txt' }
        $box = @($buttons | Where-Object { [Wizard]::Text($_) -match $pattern })
        if ($box.Count -ne 1 -or [Wizard]::Checked($box[0])) { throw "Expected one unchecked $pattern option" }
        [Wizard]::CheckOption($box[0], [bool]($mask -band $bit))
        if ($mask -band $bit) {
            Wait-Until { [Wizard]::Checked($box[0]) } "selection of $pattern"
        }
    }
    # NSIS uses IDOK for Next, I Agree, Install and Finish.
    $history = [System.Collections.Generic.HashSet[string]]::new()
    Wait-Until {
        if ($process.HasExited) { return $true }
        $next = [Wizard]::GetDlgItem($window, 1)
        $enabled = [Wizard]::IsWindowEnabled($next)
        [void]$history.Add("$([Wizard]::Text($window)) / $([Wizard]::Text($next)) enabled=$enabled")
        if ($enabled -and [Wizard]::IsWindowEnabled($window)) {
            if (Test-Path "$dir\uninstall.exe") {
                foreach ($button in [Wizard]::Buttons($window)) {
                    if ([Wizard]::Checked($button)) { [Wizard]::Click($button) }
                }
                Start-Sleep -Milliseconds 200
            }
            [Wizard]::Next($window, $next)
            Start-Sleep -Milliseconds 500
        }
        return $false
    } "wizard completion (mask $mask)"
    if ($process.ExitCode -ne 0 -or !(Test-Path "$dir\Inkstone.exe")) { throw "Install failed ($mask)" }
    Check-Associations $mask
    $uninstall = Start-Process "$dir\uninstall.exe" -ArgumentList '/S' -Wait -PassThru
    if ($uninstall.ExitCode -ne 0) { throw "Uninstall failed ($mask)" }
    Wait-Until { !(Test-Path "$dir\uninstall.exe") } 'uninstall'
    Check-Associations 0
    Write-Host "PASS association mask $mask and restoration"
}
