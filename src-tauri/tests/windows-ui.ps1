[CmdletBinding(DefaultParameterSetName='Window')]
param(
    [Parameter(Mandatory=$true, ParameterSetName='Window')][int] $AppId,
    [Parameter(Mandatory=$true, ParameterSetName='Startup')][string] $StartupExecutable
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

$step = ConvertFrom-Json $env:INKSTONE_UI_STEP
$elementType = [System.Windows.Automation.AutomationElement]
$scopes = [System.Windows.Automation.TreeScope]

# Keep the original process open for the lifetime of this UI operation. In
# release acceptance the image is a uniquely named, hash-checked test copy.
$testProcess = $null
if ($PSCmdlet.ParameterSetName -eq 'Window' -and $step.isolatedExecutable) {
    $testProcess = [Diagnostics.Process]::GetProcessById($AppId)
    $null = $testProcess.Handle
    if ($testProcess.HasExited -or $testProcess.MainModule.FileName -ine [IO.Path]::GetFullPath($step.isolatedExecutable)) {
        throw 'Target is not the isolated application'
    }
}
function Assert-TestWindow([IntPtr] $handle) {
    if (($testProcess -and $testProcess.HasExited) -or $handle -eq [IntPtr]::Zero -or
        [InkstoneWindows]::ProcessFor($handle) -ne $AppId -or [InkstoneWindows]::FindMainWindow($AppId) -ne $handle) {
        throw 'Target main window changed'
    }
}
function Wait-ForElement($find, $description) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (($testProcess -and $testProcess.HasExited) -or !(Get-Process -Id $AppId -ErrorAction SilentlyContinue)) { throw "Application $AppId exited" }
        try {
            $result = & $find
            if ($null -ne $result) { return $result }
        } catch [System.Windows.Automation.ElementNotAvailableException] {
            # WebView2 can replace elements between finding and inspecting them.
        }
        Start-Sleep -Milliseconds 140
    } while ($watch.Elapsed.TotalSeconds -lt 25)
    throw "Timed out waiting for $description in application $AppId"
}

function Main-Window {
    $handle = [InkstoneWindows]::FindMainWindow($AppId)
    if ($handle -ne [IntPtr]::Zero) {
        Assert-TestWindow $handle
        return $elementType::FromHandle($handle)
    }
}

function Window-Title($handle) {
    $title = [Text.StringBuilder]::new(256)
    [void] [InkstoneWindows]::GetWindowText($handle, $title, $title.Capacity)
    return $title.ToString()
}

function Find-ByName($root, $name, $patternAvailable = $null) {
    if (!$root) { return }
    $condition = [System.Windows.Automation.PropertyCondition]::new($elementType::NameProperty, $name)
    if ($patternAvailable) {
        $available = [System.Windows.Automation.PropertyCondition]::new($patternAvailable, $true)
        $condition = [System.Windows.Automation.AndCondition]::new([System.Windows.Automation.Condition[]] @($condition, $available))
    }
    foreach ($item in $root.FindAll($scopes::Descendants, $condition)) {
        if (!$item.Current.IsOffscreen -and $item.Current.IsEnabled) { return $item }
    }
}

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class InkstoneWindows {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    private delegate bool Callback(IntPtr window, IntPtr data);
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    public sealed class MenuEntry {
        public string Label { get; set; }
        public uint Id { get; set; }
        public bool Enabled { get; set; }
        public bool Checked { get; set; }
        public List<MenuEntry> Children { get; set; }
    }
    [DllImport("user32.dll")] private static extern bool EnumWindows(Callback callback, IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr window, Callback callback, IntPtr data);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
    [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr window);
    [DllImport("user32.dll")] private static extern IntPtr GetDlgItem(IntPtr window, int id);
    [DllImport("user32.dll")] private static extern IntPtr GetParent(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, string text, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetProp(IntPtr window, string name);
    [DllImport("user32.dll")] private static extern IntPtr GetLastActivePopup(IntPtr window);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder result, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, StringBuilder result, int maxCount);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr GetMenu(IntPtr window);
    [DllImport("user32.dll")] private static extern int GetMenuItemCount(IntPtr menu);
    [DllImport("user32.dll")] private static extern IntPtr GetSubMenu(IntPtr menu, int index);
    [DllImport("user32.dll")] private static extern uint GetMenuItemID(IntPtr menu, int index);
    [DllImport("user32.dll")] private static extern uint GetMenuState(IntPtr menu, int index, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetMenuString(IntPtr menu, int index, StringBuilder text, int max, uint flags);

    public static IntPtr FindMainWindow(int process) {
        return FindVisibleWindow(process, "Tauri Window");
    }

    public static IntPtr FindVisibleWindow(int process, string windowClass) {
        IntPtr match = IntPtr.Zero;
        EnumWindows((window, data) => {
            int pid;
            GetWindowThreadProcessId(window, out pid);
            if (pid != process || !IsWindowVisible(window)) return true;
            const int DWMWA_CLOAKED = 14;
            int cloaked;
            if (DwmGetWindowAttribute(window, DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0) return true;
            var name = new StringBuilder(256);
            GetClassName(window, name, name.Capacity);
            if (name.ToString() != windowClass) return true;
            match = window;
            return false;
        }, IntPtr.Zero);
        return match;
    }

    public static IntPtr FindDialog(int process, string[] titles, IntPtr owner) {
        IntPtr match = IntPtr.Zero;
        EnumWindows((window, data) => {
            int pid;
            GetWindowThreadProcessId(window, out pid);
            if (pid != process || !IsWindowVisible(window)) return true;
            const uint ownerWindow = 4;
            if (owner != IntPtr.Zero && GetWindow(window, ownerWindow) != owner) return true;
            var name = new StringBuilder(256);
            GetClassName(window, name, name.Capacity);
            if (name.ToString() != "#32770") return true;
            GetWindowText(window, name, name.Capacity);
            if (Array.IndexOf(titles, name.ToString()) < 0) return true;
            match = window;
            return false;
        }, IntPtr.Zero);
        return match;
    }

    public static int ProcessFor(IntPtr window) {
        int pid;
        return GetWindowThreadProcessId(window, out pid) != 0 ? pid : 0;
    }

    public static bool HasExternalPrintProxy(IntPtr owner, int expected) {
        if (ProcessFor(owner) != expected) return false;
        var frame = GetProp(owner, "ModalExperienceWindowProp");
        var proxy = GetLastActivePopup(owner);
        return (frame != IntPtr.Zero && ProcessFor(frame) != expected)
            || (proxy != IntPtr.Zero && GetWindow(proxy, 4) == owner && ProcessFor(proxy) != expected);
    }

    [DllImport("user32.dll")] private static extern bool IsChild(IntPtr parent, IntPtr child);
    public static bool SelectFile(IntPtr dialog, string path, IntPtr owner, int expected) {
        if (FindMainWindow(expected) != owner || owner == IntPtr.Zero || ProcessFor(dialog) != expected ||
            GetWindow(dialog, 4) != owner || IsWindowEnabled(owner) || !IsWindowVisible(dialog))
            throw new InvalidOperationException("File dialog no longer belongs to the test window.");
        var filenameEdits = new List<IntPtr>();
        EnumChildWindows(dialog, (window, data) => {
            var name = new StringBuilder(64);
            GetClassName(window, name, name.Capacity);
            if (name.ToString() != "Edit" || !IsWindowVisible(window)) return true;
            if (ProcessFor(window) != expected) return true;
            for (var ancestor = window; ancestor != IntPtr.Zero && ancestor != dialog; ancestor = GetParent(ancestor)) {
                int id = GetDlgCtrlID(ancestor);
                if (id == 1001 || id == 1148 || id == 1152) { filenameEdits.Add(window); break; }
            }
            return true;
        }, IntPtr.Zero);
        var edit = filenameEdits.Count == 1 ? filenameEdits[0] : IntPtr.Zero;
        var button = GetDlgItem(dialog, 1);
        if (edit == IntPtr.Zero || button == IntPtr.Zero || !IsChild(dialog, edit) || !IsChild(dialog, button) ||
            ProcessFor(edit) != expected || ProcessFor(button) != expected) return false;
        IntPtr result;
        if (SendMessageTimeout(edit, 0x000c, IntPtr.Zero, path, 2, 5000, out result) == IntPtr.Zero || result == IntPtr.Zero)
            throw new InvalidOperationException("Cannot set the Windows file name field.");
        if (ProcessFor(dialog) != expected || GetWindow(dialog, 4) != owner || FindMainWindow(expected) != owner ||
            !IsChild(dialog, button) || GetDlgItem(dialog, 1) != button || ProcessFor(button) != expected)
            throw new InvalidOperationException("File dialog identity changed before confirmation.");
        return PostMessage(dialog, 0x0111, (IntPtr)1, button);
    }

    public static List<MenuEntry> NativeMenu(IntPtr window) { return ReadMenu(GetMenu(window)); }
    private static List<MenuEntry> ReadMenu(IntPtr menu) {
        var entries = new List<MenuEntry>();
        int count = GetMenuItemCount(menu);
        for (int index = 0; index < count; index++) {
            const uint byPosition = 0x400;
            var label = new StringBuilder(256);
            GetMenuString(menu, index, label, label.Capacity, byPosition);
            uint flags = GetMenuState(menu, index, byPosition);
            entries.Add(new MenuEntry {
                Label = label.ToString(), Id = GetMenuItemID(menu, index),
                Enabled = (flags & 3) == 0, Checked = (flags & 8) != 0,
                Children = ReadMenu(GetSubMenu(menu, index))
            });
        }
        return entries;
    }
}
'@

if ($PSCmdlet.ParameterSetName -eq 'Startup') {
    $start = [Diagnostics.ProcessStartInfo]::new($StartupExecutable, '"' + $step.path + '"')
    $start.WorkingDirectory = $env:INKSTONE_WORKSPACE
    $start.UseShellExecute = $false
    foreach ($key in @('INKSTONE_STARTUP_MODE','INKSTONE_STARTUP_TRACE','INKSTONE_STARTUP_ACTIVATE_AFTER_REVEAL')) { $start.EnvironmentVariables.Remove($key) }
    $process = [Diagnostics.Process]::Start($start)
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $sent = $false
    try {
        while (!$process.HasExited -and $watch.Elapsed.TotalSeconds -lt 15) {
            if ([InkstoneWindows]::FindMainWindow($process.Id) -ne [IntPtr]::Zero) {
                throw 'The main window became visible before startup cancellation completed'
            }
            if (!$sent) {
                $startup = [InkstoneWindows]::FindVisibleWindow($process.Id, 'InkstoneStartupFrame')
                if ($startup -ne [IntPtr]::Zero) {
                    $sent = [InkstoneWindows]::PostMessage($startup, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
                }
            }
            Start-Sleep -Milliseconds 10
        }
        if (!$sent -or !$process.HasExited -or $process.ExitCode -ne 0) {
            throw "Startup cancellation failed (close sent: $sent, process exited: $($process.HasExited))"
        }
        'Startup close exited cleanly without showing the main window'
    } finally {
        if (!$process.HasExited) { $process.Kill(); $process.WaitForExit() }
        $process.Dispose()
    }
    return
}

# Only drive the pointer inside the isolated application on a hosted test desktop.
if ($step.action -eq 'click-setting') {
    if (!$testProcess -or $env:INKSTONE_TEST_RUNNER -ne 'github-hosted') { throw 'Expected an isolated CI window' }
    $target = Wait-ForElement {
        $window = Main-Window
        if ($step.name) { return Find-ByName $window $step.name }
        $combo = [System.Windows.Automation.ControlType]::ComboBox
        $condition = [System.Windows.Automation.PropertyCondition]::new($elementType::ControlTypeProperty, $combo)
        $window.FindFirst($scopes::Descendants, $condition)
    } 'settings picker or option'
    $rect = $target.Current.BoundingRectangle
    $handle = [InkstoneWindows]::GetForegroundWindow()
    Assert-TestWindow $handle
    if ($rect.IsEmpty -or ![InkstoneWindows]::SetCursorPos($rect.X + $rect.Width / 2, $rect.Y + $rect.Height / 2)) {
        throw 'Could not point at the settings control'
    }
    Start-Sleep -Milliseconds 100
    Assert-TestWindow ([InkstoneWindows]::GetForegroundWindow())
    [InkstoneWindows]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    [InkstoneWindows]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
    return
}

if ($step.action -eq 'window-title') {
    $handle = [InkstoneWindows]::FindMainWindow($AppId)
    if ($handle -ne [IntPtr]::Zero) { Window-Title $handle }
    return
}

if ($step.action -in 'cancel-dialog', 'select-file', 'native-menu', 'window', 'capture', 'close-window') {
    if ($step.action -in 'cancel-dialog', 'select-file') {
        $titles = [string[]] @($step.name)
        if ($step.alternateName) { $titles += [string] $step.alternateName }
        $owner = [InkstoneWindows]::FindMainWindow($AppId)
        Assert-TestWindow $owner
        $target = Wait-ForElement {
            Assert-TestWindow $owner
            $dialog = [InkstoneWindows]::FindDialog($AppId, $titles, $owner)
            if ($dialog -ne [IntPtr]::Zero) { return @{ handle = $dialog; modern = $false } }
            if ($step.requireOwner -and [InkstoneWindows]::HasExternalPrintProxy($owner, $AppId)) {
                return @{ external = $true }
            }
        } $step.name
        if ($target.external) {
            @{ cancelled = $false; executed = $false; reason = 'external-print-proxy' } | ConvertTo-Json -Compress
            return
        }
        $handle = $target.handle
        $dialogPid = [InkstoneWindows]::ProcessFor($handle)
        if ($dialogPid -ne $AppId) { throw 'Dialog identity changed' }
        if ($step.action -eq 'cancel-dialog') {
            $title = Window-Title $handle
            Assert-TestWindow $owner
            if ([InkstoneWindows]::IsWindowEnabled($owner)) { throw 'The dialog did not make the owner modal' }
            if ([InkstoneWindows]::FindDialog($AppId, $titles, $owner) -ne $handle) { throw 'Dialog no longer owned by test process' }
            if (![InkstoneWindows]::PostMessage($handle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) {
                throw 'Could not cancel the target dialog'
            }
            Wait-ForElement {
                if (![InkstoneWindows]::IsWindowVisible($handle) -and (!$step.requireOwner -or [InkstoneWindows]::IsWindowEnabled($owner))) { return $true }
            } 'dialog closed after cancellation' | Out-Null
            @{ title = $title; processId = $dialogPid; owner = $owner.ToInt64(); modern = $target.modern; cancelled = $true } | ConvertTo-Json -Compress
            return
        }
        Wait-ForElement {
            Assert-TestWindow $owner
            if ([InkstoneWindows]::FindDialog($AppId, $titles, $owner) -ne $handle) { throw 'File dialog identity changed' }
            if ([InkstoneWindows]::SelectFile($handle, [string] $step.path, $owner, $AppId)) { return $true }
        } 'file name editor and confirmation button' | Out-Null
        return
    }
    $handle = [InkstoneWindows]::FindMainWindow($AppId)
    Assert-TestWindow $handle
    if ($step.action -eq 'close-window') {
        if (![InkstoneWindows]::PostMessage($handle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'Could not close the target window' }
        return
    }
    if ($step.action -eq 'native-menu') {
        $items = [InkstoneWindows]::NativeMenu($handle)
        if ($step.menuPath) {
            foreach ($label in $step.menuPath) {
                $entry = @($items | Where-Object { (($_.Label -split "`t")[0] -replace '&', '') -eq $label })
                if ($entry.Count -ne 1) { throw "Could not identify menu entry $label" }
                $items = $entry[0].Children
            }
            if (!$entry[0].Enabled -or $entry[0].Id -ge 0xffff) { throw "Menu entry $($entry[0].Label) cannot be invoked" }
            Assert-TestWindow $handle
            if (![InkstoneWindows]::IsWindowEnabled($handle)) { throw 'The test menu is blocked by a modal dialog' }
            if (![InkstoneWindows]::PostMessage($handle, 0x0111, [IntPtr] $entry[0].Id, [IntPtr]::Zero)) { throw 'Could not dispatch the target menu entry' }
        } else { ConvertTo-Json -InputObject $items -Depth 16 -Compress }
        return
    }
    $previousDpi = [InkstoneWindows]::SetThreadDpiAwarenessContext([IntPtr] (-4))
    try {
        $bounds = New-Object InkstoneWindows+Rect
        if (![InkstoneWindows]::GetWindowRect($handle, [ref] $bounds)) { throw 'Could not read the target window dimensions' }
        $width = $bounds.Right - $bounds.Left
        $height = $bounds.Bottom - $bounds.Top
        if ($step.action -eq 'capture') {
            Add-Type -AssemblyName System.Drawing
            $bitmap = [Drawing.Bitmap]::new($width, $height)
            try {
                $graphics = [Drawing.Graphics]::FromImage($bitmap)
                try {
                    $dc = $graphics.GetHdc()
                    try {
                        Assert-TestWindow $handle
                        if (![InkstoneWindows]::PrintWindow($handle, $dc, 2)) { throw 'PrintWindow could not capture the target window' }
                        Assert-TestWindow $handle
                    } finally { $graphics.ReleaseHdc($dc) }
                } finally { $graphics.Dispose() }
                $bitmap.Save([string] $step.path, [Drawing.Imaging.ImageFormat]::Png)
            } finally { $bitmap.Dispose() }
        }
        @{ title = Window-Title $handle; dpi = [InkstoneWindows]::GetDpiForWindow($handle); width = $width; height = $height } | ConvertTo-Json -Compress
    } finally { if ($previousDpi -ne [IntPtr]::Zero) { [void] [InkstoneWindows]::SetThreadDpiAwarenessContext($previousDpi) } }
    return
}

if ($step.action -eq 'export') {
    $refresh = [Diagnostics.Stopwatch]::StartNew()
    $target = Wait-ForElement {
        $window = Main-Window
        $item = Find-ByName $window $step.name
        if ($item) { return $item }
        if ($refresh.ElapsedMilliseconds -lt 650 -or !(Find-ByName $window $step.ready)) { return }
        $summary = Find-ByName $window $step.menu
        if (!$summary) { return }
        $refresh.Restart()
        try {
            $pattern = $summary.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
            switch ($pattern.Current.ExpandCollapseState) {
                Collapsed { $pattern.Expand() }
                Expanded { $pattern.Collapse() }
            }
        } catch [System.Management.Automation.MethodInvocationException] {
            # The browser accessibility tree can change while the dialog closes.
            $reason = $_.Exception.InnerException
            if ($reason -isnot [InvalidOperationException] -and $reason -isnot [System.Windows.Automation.ElementNotAvailableException]) { throw }
        }
    } $step.name
    $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    return
}

if ($step.action -eq 'tree') {
    $window = Wait-ForElement { Main-Window } 'main window'
    $elements = foreach ($item in $window.FindAll($scopes::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) {
        if (!$item.Current.Name -or $item.Current.IsOffscreen) { continue }
        @{ name = $item.Current.Name; type = $item.Current.ControlType.ProgrammaticName; id = $item.Current.AutomationId; enabled = $item.Current.IsEnabled }
    }
    ConvertTo-Json -InputObject @($elements) -Depth 4 -Compress
    return
}

if ($step.action -eq 'measure-open') {
    $expectations = @{}
    foreach ($file in $step.files) {
        $expectations[$file.name] = [IO.File]::ReadAllText([string] $file.path, [Text.UTF8Encoding]::new($false)).Replace("`r`n", "`n")
    }
    $samples = foreach ($name in $step.order) {
        [void] (Wait-ForElement { Find-ByName (Main-Window) $step.ready } $step.ready)
        $invoke = Wait-ForElement {
            $row = Find-ByName (Main-Window) $name ($elementType::IsInvokePatternAvailableProperty)
            $pattern = $null
            if ($row -and $row.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref] $pattern)) { $pattern }
        } $name
        $watch = [Diagnostics.Stopwatch]::StartNew()
        $invoke.Invoke()
        do {
            try {
                $editor = Find-ByName (Main-Window) $step.editor ($elementType::IsValuePatternAvailableProperty)
                $pattern = $null
                if ($editor -and $editor.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref] $pattern)) {
                    $value = $pattern.Current
                    if (!$value.IsReadOnly -and $value.Value.Replace("`r`n", "`n") -ceq $expectations[$name]) {
                        break
                    }
                }
            } catch [System.Windows.Automation.ElementNotAvailableException] {}
            Start-Sleep -Milliseconds 10
        } while ($watch.Elapsed.TotalSeconds -lt 20)
        $watch.Stop()
        if ($watch.Elapsed.TotalSeconds -ge 20) { throw "Timed out measuring editable contents of $name" }
        @{ file = $name; milliseconds = [Math]::Round($watch.Elapsed.TotalMilliseconds, 2); characters = $expectations[$name].Length }
    }
    ConvertTo-Json -InputObject @($samples) -Compress
    return
}

$target = Wait-ForElement { Find-ByName (Main-Window) $step.name } $step.name
switch ($step.action) {
    'find' { Write-Output $target.Current.Name }
    'invoke' { $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
    'toggle' { $target.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle() }
    'value' {
        $value = $target.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current
        @{ text = $value.Value; readOnly = $value.IsReadOnly } | ConvertTo-Json -Compress
    }
    'edit' {
        $value = $target.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        if ($value.Current.IsReadOnly) { throw 'The document editor is read-only' }
        if (!$value.Current.Value.Contains([string] $step.before)) { throw 'The source editor did not load the fixture' }
        $value.SetValue($value.Current.Value.Replace([string] $step.before, [string] $step.after))
    }
    'set-value' {
        $value = $target.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        if ($value.Current.IsReadOnly) { throw 'The document editor is read-only' }
        $value.SetValue([IO.File]::ReadAllText([string] $step.path, [Text.UTF8Encoding]::new($false)))
    }
    'select-end' {
        $range = $target.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern).DocumentRange
        $endpoint = [System.Windows.Automation.Text.TextPatternRangeEndpoint]
        $range.MoveEndpointByRange($endpoint::Start, $range, $endpoint::End)
        $range.Select()
    }
    default { throw "Unknown UI Automation action $($step.action)" }
}
