param(
    [string] $Title = '',
    [int] $TimeoutMs = 20000,
    [int] $SettleMs = 250,
    [switch] $NoClose,
    [switch] $NoInput,
    [switch] $Capture,
    [string] $LogDir = '',
    [switch] $CloseOnly
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing, UIAutomationClient, UIAutomationTypes, System.Windows.Forms

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

public static class StartupProbe {
    private delegate bool Callback(IntPtr window, IntPtr data);
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] private static extern bool EnumWindows(Callback callback, IntPtr data);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder result, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, StringBuilder result, int maxCount);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT {
        public uint type;
        public InputUnion data;
    }
    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion {
        [FieldOffset(0)] public KEYBDINPUT keyboard;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT {
        public ushort virtualKey;
        public ushort scanCode;
        public uint flags;
        public uint time;
        public IntPtr extraInfo;
    }

    private static void SendKey(ushort virtualKey, ushort scanCode, uint flags) {
        var input = new INPUT {
            type = 1,
            data = new InputUnion { keyboard = new KEYBDINPUT { virtualKey = virtualKey, scanCode = scanCode, flags = flags } }
        };
        SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void TypeCharacter(char value) {
        SendKey(0, (ushort)value, 0x0004);
        SendKey(0, (ushort)value, 0x0004 | 0x0002);
    }

    public static void PressControl(ushort virtualKey) {
        SendKey(0x11, 0, 0);
        SendKey(virtualKey, 0, 0);
        SendKey(virtualKey, 0, 0x0002);
        SendKey(0x11, 0, 0x0002);
    }

    public static void MakeDpiAware() {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
    }

    public static void Click(int x, int y) {
        SetCursorPos(x, y);
        System.Threading.Thread.Sleep(30);
        mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(30);
        mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    }

    public static IntPtr FindWindow(int process) {
        IntPtr match = IntPtr.Zero;
        EnumWindows((window, data) => {
            int pid;
            GetWindowThreadProcessId(window, out pid);
            if (pid != process) return true;
            var name = new StringBuilder(256);
            GetClassName(window, name, name.Capacity);
            if (name.ToString() != "Tauri Window") return true;
            match = window;
            return false;
        }, IntPtr.Zero);
        return match;
    }

    public static string Title(IntPtr window) {
        var title = new StringBuilder(1024);
        GetWindowText(window, title, title.Capacity);
        return title.ToString();
    }

    public static int[] Bounds(IntPtr window) {
        Rect rect;
        if (!GetWindowRect(window, out rect)) return new int[0];
        return new[] { rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top };
    }

    public static bool Capture(IntPtr window, string path) {
        var previous = SetThreadDpiAwarenessContext(new IntPtr(-4));
        try {
            Rect rect;
            if (!GetWindowRect(window, out rect)) return false;
            int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
            if (width <= 0 || height <= 0) return false;
            using (var bitmap = new Bitmap(width, height))
            using (var graphics = Graphics.FromImage(bitmap)) {
                IntPtr dc = graphics.GetHdc();
                try {
                    if (!PrintWindow(window, dc, 2)) return false;
                } finally {
                    graphics.ReleaseHdc(dc);
                }
                bitmap.Save(path, ImageFormat.Png);
            }
            return true;
        } finally {
            if (previous != IntPtr.Zero) SetThreadDpiAwarenessContext(previous);
        }
    }

    public static bool CaptureScreen(IntPtr window, string path) {
        var previous = SetThreadDpiAwarenessContext(new IntPtr(-4));
        try {
            Rect rect;
            if (!GetWindowRect(window, out rect)) return false;
            int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
            if (width <= 0 || height <= 0) return false;
            using (var bitmap = new Bitmap(width, height))
            using (var graphics = Graphics.FromImage(bitmap)) {
                graphics.CopyFromScreen(rect.Left, rect.Top, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
                bitmap.Save(path, ImageFormat.Png);
            }
            return true;
        } catch {
            return false;
        } finally {
            if (previous != IntPtr.Zero) SetThreadDpiAwarenessContext(previous);
        }
    }

    public static void Close(IntPtr window) {
        PostMessage(window, 0x0010, IntPtr.Zero, IntPtr.Zero);
    }
}
'@

function Emit([hashtable] $value) {
    $value.t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress -Depth 6))
    [Console]::Out.Flush()
}

function Test-Editor([IntPtr] $window) {
    try {
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($window)
        if (!$root) { return $null }
        # U+6587 U+7A3F U+7F16 U+8F91 U+5668: keep this script ASCII-only so
        # Windows PowerShell 5.1 can parse it without a UTF-8 BOM.
        $editorName = -join @([char]0x6587, [char]0x7A3F, [char]0x7F16, [char]0x8F91, [char]0x5668)
        $name = [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::NameProperty, $editorName)
        $found = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $name)
        if ($found) { return $found }
        $document = [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::Document)
        return $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $document)
    } catch {
        return $null
    }
}

$start = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
[StartupProbe]::MakeDpiAware()
if ($LogDir) { [void][System.IO.Directory]::CreateDirectory($LogDir) }
Emit @{ event = 'ready' }
$pidLine = [Console]::In.ReadLine()
$appId = 0
if (![int]::TryParse([string]$pidLine, [ref]$appId) -or $appId -le 0) {
    Emit @{ event = 'error'; message = 'missing pid' }
    exit 2
}

$window = [IntPtr]::Zero
$deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $TimeoutMs
while ($window -eq [IntPtr]::Zero -and [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $deadline) {
    if (!(Get-Process -Id $appId -ErrorAction SilentlyContinue)) {
        Emit @{ event = 'exited' }
        exit 3
    }
    $window = [StartupProbe]::FindWindow($appId)
    if ($window -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 5 }
}
if ($window -eq [IntPtr]::Zero) {
    Emit @{ event = 'timeout'; phase = 'window' }
    exit 4
}
$windowAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
Emit @{ event = 'window'; title = [StartupProbe]::Title($window); visible = [StartupProbe]::IsWindowVisible($window) }

if ($CloseOnly) {
    Emit @{ event = 'closing' }
    [StartupProbe]::Close($window)
    exit 0
}

$visibleAt = 0
$titleAt = 0
$editorAt = 0
$editor = $null
$inputAt = 0
$dirty = $false
$capturedVisible = $false
$capturedDocument = $false
while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $deadline) {
    if (!$visibleAt -and [StartupProbe]::IsWindowVisible($window)) {
        $visibleAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        Emit @{ event = 'visible'; title = [StartupProbe]::Title($window); bounds = [StartupProbe]::Bounds($window) }
        if ($Capture -and $LogDir) {
            [void][StartupProbe]::SetForegroundWindow($window)
            $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $visibleAt
            [void][StartupProbe]::Capture($window, [System.IO.Path]::Combine($LogDir, ("print-visible-{0}.png" -f $stamp)))
            [void][StartupProbe]::CaptureScreen($window, [System.IO.Path]::Combine($LogDir, ("screen-visible-{0}.png" -f $stamp)))
            $capturedVisible = $true
            foreach ($delay in @(150, 200, 350, 500)) {
                Start-Sleep -Milliseconds $delay
                $at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $visibleAt
                [void][StartupProbe]::Capture($window, [System.IO.Path]::Combine($LogDir, ("print-visible-{0}.png" -f $at)))
                [void][StartupProbe]::CaptureScreen($window, [System.IO.Path]::Combine($LogDir, ("screen-visible-{0}.png" -f $at)))
            }
        }
    }
    $current = [StartupProbe]::Title($window)
    if (!$titleAt -and $Title -and $current.Contains($Title)) {
        $titleAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        Emit @{ event = 'title'; title = $current }
    }
    if ($visibleAt -and $titleAt -and $Capture -and $LogDir -and !$capturedDocument) {
        [void][StartupProbe]::Capture($window, [System.IO.Path]::Combine($LogDir, 'print-document.png'))
        [void][StartupProbe]::CaptureScreen($window, [System.IO.Path]::Combine($LogDir, 'screen-document.png'))
        $capturedDocument = $true
    }
    if ($visibleAt -and !$editor) {
        $editor = Test-Editor $window
        if ($editor) {
            $editorAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            $editorNameFound = ''
            $editorEnabled = $false
            $editorFocusable = $false
            try {
                $editorNameFound = $editor.Current.Name
                $editorEnabled = $editor.Current.IsEnabled
                $editorFocusable = $editor.Current.IsKeyboardFocusable
            } catch {}
            Emit @{ event = 'editor'; name = $editorNameFound; enabled = $editorEnabled; focusable = $editorFocusable }
        }
    }
    if ($titleAt -and $editor -and $visibleAt) { break }
    Start-Sleep -Milliseconds 5
}

$statusName = -join @([char]0x6240, [char]0x6709, [char]0x66F4, [char]0x6539, [char]0x5DF2, [char]0x4FDD, [char]0x5B58)
$statusAt = 0
$statusDeadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 6000
while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $statusDeadline) {
    try {
        $rootElement = [System.Windows.Automation.AutomationElement]::FromHandle($window)
        if ($rootElement) {
            $statusCondition = [System.Windows.Automation.PropertyCondition]::new(
                [System.Windows.Automation.AutomationElement]::NameProperty, $statusName)
            $statusElement = $rootElement.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $statusCondition)
            if ($statusElement) {
                $statusAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                Emit @{ event = 'status'; name = $statusName }
                break
            }
        }
    } catch {}
    Start-Sleep -Milliseconds 20
}

$inputUnavailable = $false
if (!$NoInput -and $editor -and $titleAt -and $visibleAt) {
    try {
        try {
            $shell = New-Object -ComObject WScript.Shell
            [void] $shell.AppActivate($appId)
        } catch {}
        [void][StartupProbe]::SetForegroundWindow($window)
        Start-Sleep -Milliseconds 80
        $foreground = ([StartupProbe]::GetForegroundWindow() -eq $window)
        $clicked = $false
        if (!$foreground) {
            # Never click or type into another user window.
            $inputUnavailable = $true
            Emit @{ event = 'focus'; foreground = $false; focused = ''; clicked = $false; unavailable = $true }
        } else {
            # The contenteditable reports IsKeyboardFocusable=false through UI
            # Automation, so place a real pointer click in the document area and
            # then type through the normal keyboard path.
            $bounds = [StartupProbe]::Bounds($window)
            try {
                $rect = $editor.Current.BoundingRectangle
                if ($rect.Width -gt 40 -and $rect.Height -gt 40) {
                    if ([StartupProbe]::GetForegroundWindow() -eq $window) {
                        [StartupProbe]::Click([int]($rect.X + $rect.Width / 2), [int]($rect.Y + $rect.Height / 2))
                        $clicked = $true
                    }
                }
            } catch {}
            if (!$clicked -and $bounds.Length -eq 4 -and [StartupProbe]::GetForegroundWindow() -eq $window) {
                [StartupProbe]::Click($bounds[0] + [int]($bounds[2] / 2), $bounds[1] + [int]($bounds[3] / 2))
                $clicked = $true
            }
            Start-Sleep -Milliseconds 120
            $foreground = ([StartupProbe]::GetForegroundWindow() -eq $window)
            $focusedName = ''
            try { $focusedName = [System.Windows.Automation.AutomationElement]::FocusedElement.Current.Name } catch {}
            Emit @{ event = 'focus'; foreground = $foreground; focused = $focusedName; clicked = $clicked }
            if (!$foreground) {
                $inputUnavailable = $true
            } elseif ([StartupProbe]::GetForegroundWindow() -eq $window) {
                [StartupProbe]::TypeCharacter([char]'x')
                $inputDeadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 2500
                while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $inputDeadline) {
                    if ([StartupProbe]::Title($window).Contains([string][char]0x25CF)) {
                        $inputAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                        $dirty = $true
                        break
                    }
                    Start-Sleep -Milliseconds 5
                }
                if ($dirty -and [StartupProbe]::GetForegroundWindow() -eq $window) {
                    [StartupProbe]::PressControl([System.UInt16]0x5A)
                    Start-Sleep -Milliseconds 150
                }
            } else {
                $inputUnavailable = $true
            }
        }
    } catch {
        Emit @{ event = 'input-error'; message = $_.Exception.Message }
        $inputUnavailable = $true
    }
    if ($dirty) { Emit @{ event = 'input'; title = [StartupProbe]::Title($window) } }
    elseif ($inputUnavailable) { Emit @{ event = 'input'; dirty = $false; unavailable = $true } }
    else { Emit @{ event = 'input'; dirty = $false } }
}

Start-Sleep -Milliseconds $SettleMs
if (!$NoClose) {
    Emit @{ event = 'closing' }
    [StartupProbe]::Close($window)
}
Emit @{ event = 'done'; windowAt = $windowAt; visibleAt = $visibleAt; titleAt = $titleAt; editorAt = $editorAt; statusAt = $statusAt; inputAt = $inputAt }
