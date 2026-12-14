# One diagnostic round, direct launch by default. This script does not move focus.
# Examples (run only when the desktop is available):
# powershell -NoProfile -File startup-diagnostic-round.ps1 -Exe C:\path\Inkstone.exe -CaptureExe C:\path\startup-desktop-capture.exe -Fixture txt-10mib -Theme paper
# Add -ShellExe for ShellExecuteEx(EXE, arguments); neither mode is a physical click.
# powershell -NoProfile -File startup-diagnostic-round.ps1 -Exe C:\path\Inkstone.exe -CaptureExe C:\path\startup-desktop-capture.exe -NoArgs -ProfileSeed C:\seed\profile -WorkspaceSeed C:\seed\workspace
# AuthorityMaxAgeMs defaults to 1000; 0 accepts an older transition while
# still requiring current natural UIA focus/read-write evidence. The trace may
# stop after that transition, so age 0 cannot exclude later unseen changes.
param(
    [string] $Exe = '',
    [string] $CaptureExe = '',
    [string] $Output = '',
    [ValidateSet('md', 'txt-10mib')] [string] $Fixture = 'md',
    [string] $FixturePath = '',
    [string] $ExpectedMarker = '',
    [ValidateSet('auto', 'paper', 'light', 'night', 'dark')] [string] $Theme = 'auto',
    [switch] $ShellExe,
    [switch] $ReleaseExe,
    [switch] $NoArgs,
    [string] $ProfileSeed = '',
    [string] $WorkspaceSeed = '',
    [string] $Roi = '',
    [ValidateRange(4000, 12000)] [int] $CaptureDurationMs = 8000,
    [int] $ReadyTimeoutMs = 10000,
    [int] $SampleIntervalMs = 200,
    [int] $CloseTimeoutMs = 6000,
    [int] $AuthorityMaxAgeMs = 1000,
    [switch] $SkipInput,
    [switch] $UndoFirstInput,
    [switch] $VerifyHistorySave,
    [switch] $SelfTest
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$Utf8 = [System.Text.UTF8Encoding]::new($false)

function Quote-Argument([string] $Value) {
    # CommandLineToArgvW / MSVC quoting, including empty args and trailing slashes.
    $builder = [System.Text.StringBuilder]::new()
    [void]$builder.Append('"')
    $slashes = 0
    foreach ($character in $Value.ToCharArray()) {
        if ($character -eq [char]0x5c) { $slashes++; continue }
        if ($character -eq [char]0x22) {
            [void]$builder.Append([char]0x5c, 2 * $slashes + 1)
            [void]$builder.Append($character)
        } else {
            [void]$builder.Append([char]0x5c, $slashes)
            [void]$builder.Append($character)
        }
        $slashes = 0
    }
    [void]$builder.Append([char]0x5c, 2 * $slashes)
    [void]$builder.Append('"')
    return $builder.ToString()
}

function Join-Arguments([string[]] $Values) {
    return (($Values | ForEach-Object { Quote-Argument $_ }) -join ' ')
}

function Hash-Text([string] $Value) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Utf8.GetBytes($Value)))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Read-JsonLines([string] $Path) {
    $records = [System.Collections.Generic.List[object]]::new()
    $invalid = 0
    if (-not [System.IO.File]::Exists($Path)) {
        return [pscustomobject]@{ status = 'missing'; records = @(); invalid_lines = 0 }
    }
    try {
        $stream = [System.IO.FileStream]::new($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete)
        $reader = [System.IO.StreamReader]::new($stream, $Utf8, $true)
        try {
            while ($null -ne ($line = $reader.ReadLine())) {
                if (-not $line.Trim()) { continue }
                try { $records.Add(($line | ConvertFrom-Json -ErrorAction Stop)) }
                catch { $invalid++ }
            }
        } finally { $reader.Dispose() }
        return [pscustomobject]@{ status = if ($invalid) { 'partial_or_invalid' } else { 'read' }; records = @($records.ToArray()); invalid_lines = $invalid }
    } catch {
        return [pscustomobject]@{ status = 'unreadable'; records = @(); invalid_lines = $invalid; error = $_.Exception.Message }
    }
}

function Get-EventQpcBounds($Batch, $Event, [long] $Frequency) {
    if ($null -eq $Batch.anchor_qpc -or $null -eq $Batch.before_ms -or $null -eq $Batch.after_ms -or $null -eq $Event.time_ms) { return $null }
    $anchor = [long]$Batch.anchor_qpc
    $before = [double]$Batch.before_ms
    $after = [double]$Batch.after_ms
    $eventTime = [double]$Event.time_ms
    if ($anchor -le 0 -or $Frequency -le 0 -or $before -lt 0 -or $after -lt $before -or $eventTime -lt 0) { return $null }
    return [pscustomobject]@{
        lower = $anchor + [long][Math]::Floor(($eventTime - $after) * $Frequency / 1000.0)
        upper = $anchor + [long][Math]::Ceiling(($eventTime - $before) * $Frequency / 1000.0)
    }
}

function Test-GateDetail($Detail, [bool] $NeedFocus) {
    if ($null -eq $Detail) { return $false }
    $positive = @('current_committed', 'matches_startup_target', 'has_document_path', 'revision_present', 'startup_content_ready', 'accepts_edits', 'editor_connected')
    if ($NeedFocus) { $positive += @('editor_focused', 'document_has_focus') }
    foreach ($name in $positive) { if ($Detail.$name -isnot [bool] -or $Detail.$name -ne $true) { return $false } }
    foreach ($name in @('preview_active', 'transition_pending', 'transition_render_pending', 'editor_locked', 'closing', 'dialog_pending', 'editor_read_only')) {
        if ($Detail.$name -isnot [bool] -or $Detail.$name -ne $false) { return $false }
    }
    if ($null -eq $Detail.committed_generation -or [long]$Detail.committed_generation -le 0) { return $false }
    if (@('textarea', 'contenteditable') -notcontains [string]$Detail.editor_kind) { return $false }
    return $true
}

function Get-StartupEnvironment {
    $values = [ordered]@{}
    foreach ($name in @('INKSTONE_USER_DATA', 'INKSTONE_WORKSPACE', 'INKSTONE_STARTUP_TRACE')) {
        $values[$name] = [Environment]::GetEnvironmentVariable($name, [EnvironmentVariableTarget]::Process)
    }
    return $values
}

function Set-StartupEnvironment($Values) {
    foreach ($name in @('INKSTONE_USER_DATA', 'INKSTONE_WORKSPACE', 'INKSTONE_STARTUP_TRACE')) {
        [Environment]::SetEnvironmentVariable($name, $Values[$name], [EnvironmentVariableTarget]::Process)
    }
}

function Get-ProcessIdSnapshot {
    $ids = [System.Collections.Generic.HashSet[int]]::new()
    $processes = [System.Diagnostics.Process]::GetProcesses()
    foreach ($process in $processes) {
        try { [void]$ids.Add($process.Id) } finally { $process.Dispose() }
    }
    return ,$ids
}

function Get-ShellCandidateStatus([int] $ReturnedPid, $PreviousPids, $CreationFileTime, $ClockFileTime, [string] $ImageStatus) {
    if ($ReturnedPid -le 0 -or $null -eq $PreviousPids) { return 'unknown' }
    if ($PreviousPids.Contains($ReturnedPid)) { return 'pid_existed_before_call' }
    if ($ImageStatus -ne 'verified') { return 'image_' + $ImageStatus }
    if ($null -eq $CreationFileTime -or $null -eq $ClockFileTime) { return 'creation_time_unknown' }
    if ([long]$CreationFileTime -lt [long]$ClockFileTime) { return 'creation_before_call' }
    return 'candidate'
}

function Get-ShellTraceIdentity($Trace, [int] $HostPid, [long] $Frequency) {
    if ($Trace.status -ne 'read') { return 'missing_or_partial' }
    $sessions = @($Trace.records | Where-Object { $_.kind -eq 'session' })
    if ($sessions.Count -eq 0) { return 'missing_session' }
    if ($sessions.Count -ne 1 -or [int]$sessions[0].pid -ne $HostPid -or [long]$sessions[0].qpc_hz -ne $Frequency) { return 'session_mismatch' }
    $claims = @($Trace.records | Where-Object { $_.kind -eq 'native' -and $_.phase -eq 'host.pipe.claimed' })
    if ($claims.Count -eq 0) { return 'missing_pipe_claim' }
    if ($claims.Count -ne 1) { return 'ambiguous_pipe_claim' }
    return 'verified'
}

function Test-LiveSnapshot($Snapshot) {
    $d = $Snapshot.data
    return $d.foreground_is_target -eq $true -and $d.focused_is_editor -eq $true -and $null -ne $d.focused -and $d.focused.has_keyboard_focus -eq $true -and $null -ne $d.editor -and $d.editor.enabled -eq $true -and $d.editor.read_only -is [bool] -and $d.editor.read_only -eq $false -and $d.modifier_held -eq $false
}

function Get-Authority($Trace, [int] $HostPid, [long] $Frequency, [long] $NowQpc, [int] $MaxAgeMs) {
    $result = [ordered]@{ status = 'missing'; reason = 'trace_or_authoritative_focused_event_missing'; event = $null }
    if ($Trace.status -notin @('read', 'missing')) { $result.status = 'unknown'; $result.reason = 'trace_unreadable_or_partial'; return [pscustomobject]$result }
    $sessions = @($Trace.records | Where-Object { $_.kind -eq 'session' })
    if ($sessions.Count -ne 1) { $result.reason = 'trace_session_missing_or_ambiguous'; return [pscustomobject]$result }
    if ([int]$sessions[0].pid -ne $HostPid -or [long]$sessions[0].qpc_hz -ne $Frequency) {
        $result.status = 'mismatch'; $result.reason = 'trace_pid_or_frequency_mismatch'; return [pscustomobject]$result
    }
    if (@($Trace.records | Where-Object { $_.kind -eq 'native' -and $_.phase -eq 'host.pipe.claimed' }).Count -ne 1) {
        $result.reason = 'independent_host_pipe_claim_not_observed'; return [pscustomobject]$result
    }
    $events = [System.Collections.Generic.List[object]]::new()
    foreach ($record in $Trace.records) {
        if ($record.kind -ne 'renderer' -or $null -eq $record.batch) { continue }
        foreach ($event in @($record.batch.events)) {
            if (@('document_gate_state', 'authoritative_editor_unlocked', 'authoritative_writable_focused') -notcontains [string]$event.phase) { continue }
            $bounds = Get-EventQpcBounds $record.batch $event $Frequency
            if ($null -ne $bounds) { $events.Add([pscustomobject]@{ event = $event; bounds = $bounds }) }
        }
    }
    $focused = @($events.ToArray() | Where-Object { $_.event.phase -eq 'authoritative_writable_focused' -and (Test-GateDetail $_.event.detail $true) } | Sort-Object { [double]$_.event.time_ms } -Descending)
    if ($focused.Count -eq 0) { $result.reason = 'authoritative_focused_event_missing_or_incomplete'; return [pscustomobject]$result }
    $chosen = $focused[0]
    $later = @($events.ToArray() | Where-Object { [double]$_.event.time_ms -gt [double]$chosen.event.time_ms } | Sort-Object { [double]$_.event.time_ms } -Descending)
    if ($later.Count -gt 0 -and -not (Test-GateDetail $later[0].event.detail $true)) {
        $result.status = 'unknown'; $result.reason = 'later_gate_not_authoritatively_writable_and_focused'; return [pscustomobject]$result
    }
    $result.event = [ordered]@{ phase = $chosen.event.phase; renderer_time_ms = $chosen.event.time_ms; qpc_lower = $chosen.bounds.lower; qpc_upper = $chosen.bounds.upper; detail = $chosen.event.detail }
    if ($chosen.bounds.upper -gt $NowQpc) {
        $result.status = 'unknown'; $result.reason = 'authoritative_event_in_future'; return [pscustomobject]$result
    }
    if ($MaxAgeMs -gt 0 -and ($NowQpc - $chosen.bounds.lower) * 1000.0 / $Frequency -gt $MaxAgeMs) {
        $result.status = 'stale'; $result.reason = 'authoritative_state_outside_freshness_window'; return [pscustomobject]$result
    }
    $result.status = 'observed'; $result.reason = $null
    return [pscustomobject]$result
}

function Get-InsertedCharacterIndex([string] $Before, [string] $After, [char] $Character) {
    if ($After.Length -ne $Before.Length + 1) { return -1 }
    # Binary-search the common prefix in native code for large history fixtures.
    $low = 0; $high = $Before.Length
    while ($low -lt $high) {
        $mid = [int][Math]::Ceiling(($low + $high) / 2.0)
        if ([string]::CompareOrdinal($Before, 0, $After, 0, $mid) -eq 0) { $low = $mid } else { $high = $mid - 1 }
    }
    if ($After[$low] -eq $Character -and [string]::CompareOrdinal($Before, $low, $After, $low + 1, $Before.Length - $low) -eq 0) { return $low }
    return -1
}

function Compare-InsertedCharacter([string] $Before, [string] $After, [char] $Character) {
    return (Get-InsertedCharacterIndex $Before $After $Character) -ge 0
}

function Test-CaptureReady($Ready, [string] $CaptureDir, [long] $Frequency, [long] $ObservedQpc) {
    if ([long]$Ready.qpc_hz -ne $Frequency -or [long]$Ready.ready_qpc -le 0 -or [long]$Ready.ready_qpc -gt $ObservedQpc -or $null -eq $Ready.PSObject.Properties['first_present_qpc']) { throw 'ready QPC/frequency missing or mismatched' }
    $firstPresent = [long]$Ready.first_present_qpc
    if ($firstPresent -lt 0 -or $firstPresent -gt [long]$Ready.ready_qpc) { throw 'ready first present QPC is invalid' }
    # A pointer-only first acquisition is a valid baseline snapshot, but its
    # zero present QPC must never become a display latency measurement.
    if ($firstPresent -eq 0 -and ([string]$Ready.first_frame_kind -ne 'initial_snapshot' -or [long]$Ready.first_acquired_qpc -le 0 -or [long]$Ready.first_acquired_qpc -gt [long]$Ready.ready_qpc)) { throw 'zero-present baseline lacks acquisition evidence' }
    $frameName = [string]$Ready.first_frame
    if (-not $frameName -or [System.IO.Path]::GetFileName($frameName) -ne $frameName -or -not [System.IO.File]::Exists((Join-Path $CaptureDir $frameName))) { throw 'ready first frame missing or invalid' }
}

function Get-FramePair([object[]] $Frames, [long] $Qpc, [string] $CaptureDir) {
    $saved = @($Frames | Where-Object { $_.event -eq 'frame' -and $_.status -eq 'saved' -and $null -ne $_.file -and [long]$_.present_qpc -gt 0 } | Sort-Object { [long]$_.present_qpc })
    $prior = $null; $following = $null
    foreach ($frame in $saved) {
        if ([long]$frame.present_qpc -le $Qpc) { $prior = $frame }
        elseif ($null -eq $following) { $following = $frame; break }
    }
    $pair = [ordered]@{ qpc = $Qpc; before_or_at = $null; after = $null }
    foreach ($entry in @(@('before_or_at', $prior), @('after', $following))) {
        $frame = $entry[1]
        if ($null -eq $frame) { continue }
        $name = [string]$frame.file
        if ([System.IO.Path]::GetFileName($name) -ne $name) { continue }
        $path = Join-Path $CaptureDir $name
        $pair[$entry[0]] = [ordered]@{ present_qpc = [long]$frame.present_qpc; sequence = $frame.sequence; accumulated_frames = $frame.accumulated_frames; missed_image_updates = $frame.missed_image_updates; path = $path; file_exists = [System.IO.File]::Exists($path); deduplicated = $frame.deduplicated; bitmap_sequence = $frame.bitmap_sequence; foreground_hwnd = $frame.foreground_hwnd; foreground_pid = $frame.foreground_pid }
    }
    return [pscustomobject]$pair
}

function Copy-TreeWithoutLinks([string] $Source, [string] $Destination) {
    $sourceItem = Get-Item -LiteralPath $Source -Force
    if (-not $sourceItem.PSIsContainer -or ($sourceItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw "Seed directory is missing or is a reparse point: $Source" }
    [void][System.IO.Directory]::CreateDirectory($Destination)
    foreach ($item in @(Get-ChildItem -LiteralPath $Source -Force)) {
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "Seed contains a reparse point: $($item.FullName)" }
        $dest = Join-Path $Destination $item.Name
        if ($item.PSIsContainer) { Copy-TreeWithoutLinks $item.FullName $dest }
        else {
            [System.IO.File]::Copy($item.FullName, $dest, $false)
            [System.IO.File]::SetLastWriteTimeUtc($dest, [System.IO.File]::GetLastWriteTimeUtc($item.FullName))
        }
    }
}

function Resolve-CanonicalFilePath([string] $Path) {
    # Rust's dunce::canonicalize stores actual on-disk component casing in the
    # view-state hash. Resolve each component and reject links, like Storage.
    $full = [System.IO.Path]::GetFullPath($Path)
    $root = [System.IO.Path]::GetPathRoot($full)
    if ($root -notmatch '^[A-Za-z]:\\$') { throw 'History seed remapping requires a local drive path.' }
    $current = $root.Substring(0, 1).ToUpperInvariant() + $root.Substring(1)
    foreach ($part in $full.Substring($root.Length).Split([char]0x5c)) {
        if (-not $part) { continue }
        $resolvedEntries = @([System.IO.Directory]::GetFileSystemEntries($current, $part) | Where-Object { [string]::Equals([System.IO.Path]::GetFileName($_), $part, [StringComparison]::OrdinalIgnoreCase) })
        if ($resolvedEntries.Count -ne 1) { throw "Cannot resolve canonical path component: $part" }
        $current = $resolvedEntries[0]
        if ([System.IO.File]::GetAttributes($current) -band [System.IO.FileAttributes]::ReparsePoint) { throw "History path contains a reparse point: $current" }
    }
    return $current
}

function Rebase-Document([string] $Path, [string] $SourceRoot, [string] $DestinationRoot) {
    if (-not $Path) { return $null }
    $source = [System.IO.Path]::GetFullPath($SourceRoot).TrimEnd([char]0x5c) + '\'
    $old = [System.IO.Path]::GetFullPath($Path)
    if (-not $old.StartsWith($source, [StringComparison]::OrdinalIgnoreCase)) { throw "Seed references a document outside its workspace: $Path" }
    $new = [System.IO.Path]::GetFullPath((Join-Path $DestinationRoot $old.Substring($source.Length)))
    if (-not [System.IO.File]::Exists($new)) { throw "Seed document was not copied: $Path" }
    return (Resolve-CanonicalFilePath $new)
}

function New-Fixture([string] $Workspace, [string] $Kind, [string] $SourcePath) {
    $stem = 'startup-' + [guid]::NewGuid().ToString('N')
    if ($SourcePath) {
        $source = (Resolve-Path -LiteralPath $SourcePath).ProviderPath
        $item = Get-Item -LiteralPath $source -Force
        if ($item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Fixture must be a regular file.' }
        if (@('.md', '.txt') -notcontains $item.Extension.ToLowerInvariant()) { throw 'Fixture must be an MD or TXT file.' }
        $destination = Join-Path $Workspace ($stem + $item.Extension.ToLowerInvariant())
        [System.IO.File]::Copy($source, $destination, $false)
        return $destination
    }
    if ($Kind -eq 'md') {
        $destination = Join-Path $Workspace ($stem + '.md')
        [System.IO.File]::WriteAllText($destination, "# INKSTONE-DIAGNOSTIC-MD`n`nAn isolated startup diagnostic document.`n", $Utf8)
        return $destination
    }
    $destination = Join-Path $Workspace ($stem + '-10mib.txt')
    $size = 10 * 1024 * 1024
    $prefix = $Utf8.GetBytes("INKSTONE-FIRST-TEXT`n" + ("Inkstone continuity fixture line.`n" * 3000) + "HISTORY-PAGE-MARKER`n")
    $row = $Utf8.GetBytes("Inkstone continuity fixture line.`n")
    $block = [byte[]]::new($row.Length * 1024)
    for ($index = 0; $index -lt 1024; $index++) { [Array]::Copy($row, 0, $block, $index * $row.Length, $row.Length) }
    $file = [System.IO.File]::Open($destination, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
    try {
        $file.Write($prefix, 0, $prefix.Length)
        while ($file.Position -lt $size) {
            $count = [int][Math]::Min($block.Length, $size - $file.Position)
            $file.Write($block, 0, $count)
        }
    } finally { $file.Dispose() }
    return $destination
}

function Initialize-Profile([string] $Profile, [string] $Workspace, [string] $SeedProfile, [string] $SeedWorkspace, [string] $ThemeName) {
    [void][System.IO.Directory]::CreateDirectory($Profile)
    $preferencesPath = Join-Path $Profile 'preferences.json'
    $lastDocument = $null
    $preferences = [pscustomobject]@{ version = 1; preferences = [pscustomobject]@{}; recent = @(); lastDocumentPath = $null }
    if ($SeedProfile) {
        $seedItem = Get-Item -LiteralPath $SeedProfile -Force
        if (-not $seedItem.PSIsContainer -or ($seedItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'ProfileSeed must be a regular directory.' }
        $sourcePreferences = Join-Path $SeedProfile 'preferences.json'
        if (-not [System.IO.File]::Exists($sourcePreferences)) { throw 'ProfileSeed must contain preferences.json.' }
        $preferences = [System.IO.File]::ReadAllText($sourcePreferences, $Utf8) | ConvertFrom-Json
        if ($null -eq $preferences.preferences) { throw 'Seed preferences are malformed.' }
        if ($preferences.lastDocumentPath) {
            $lastDocument = Rebase-Document ([string]$preferences.lastDocumentPath) $SeedWorkspace $Workspace
            $preferences.lastDocumentPath = $lastDocument
        }
        $rebasedRecent = @()
        foreach ($path in @($preferences.recent)) { if ($path) { $rebasedRecent += (Rebase-Document ([string]$path) $SeedWorkspace $Workspace) } }
        $preferences.recent = $rebasedRecent
        $sourceViews = Join-Path $SeedProfile 'view-states'
        if ([System.IO.Directory]::Exists($sourceViews)) {
            $viewDir = Join-Path $Profile 'view-states'
            [void][System.IO.Directory]::CreateDirectory($viewDir)
            $viewDirectoryItem = Get-Item -LiteralPath $sourceViews -Force
            if ($viewDirectoryItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Seed view-states is a reparse point.' }
            foreach ($viewFile in @(Get-ChildItem -LiteralPath $sourceViews -Force)) {
                if ($viewFile.PSIsContainer -or ($viewFile.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or $viewFile.Extension -ne '.json') { throw 'Seed view-states must contain only regular JSON files.' }
                $view = [System.IO.File]::ReadAllText($viewFile.FullName, $Utf8) | ConvertFrom-Json
                if (-not $view.path) { throw 'Seed view-state has no path.' }
                $view.path = Rebase-Document ([string]$view.path) $SeedWorkspace $Workspace
                $viewDestination = Join-Path $viewDir ((Hash-Text ([string]$view.path)) + '.json')
                if ([System.IO.File]::Exists($viewDestination)) { throw 'Duplicate rebased view-state.' }
                [System.IO.File]::WriteAllText($viewDestination, ($view | ConvertTo-Json -Depth 30 -Compress), $Utf8)
            }
        }
    }
    $themeValue = switch ($ThemeName) { 'light' { 'paper' } 'paper' { 'paper' } 'dark' { 'night' } 'night' { 'night' } default { '' } }
    if ($themeValue) {
        if ($null -eq $preferences.preferences.PSObject.Properties['theme']) { $preferences.preferences | Add-Member -NotePropertyName theme -NotePropertyValue $themeValue }
        else { $preferences.preferences.theme = $themeValue }
    }
    [System.IO.File]::WriteAllText($preferencesPath, ($preferences | ConvertTo-Json -Depth 30 -Compress), $Utf8)
    return $lastDocument
}

if ($SelfTest) {
    $checks = [System.Collections.Generic.List[string]]::new()
    if ((Quote-Argument '') -ne '""' -or (Quote-Argument 'C:\a b\') -ne '"C:\a b\\"' -or (Quote-Argument 'a"b') -ne '"a\"b"') { throw 'Argument quoting self-test failed.' }
    $checks.Add('windows_argument_quoting')
    if (-not (Compare-InsertedCharacter 'abca' 'abzca' 'z') -or (Compare-InsertedCharacter 'abca' 'abqca' 'z') -or (Compare-InsertedCharacter 'abca' 'abzzca' 'z')) { throw 'Echo comparison self-test failed.' }
    $checks.Add('single_character_echo')
    $bounds = Get-EventQpcBounds ([pscustomobject]@{ anchor_qpc = 100000; before_ms = 10; after_ms = 12 }) ([pscustomobject]@{ time_ms = 8 }) 1000
    if ($bounds.lower -ne 99996 -or $bounds.upper -ne 99998) { throw 'Renderer clock bounds self-test failed.' }
    $checks.Add('renderer_clock_interval')
    $d = [pscustomobject]@{ committed_generation = 1; current_committed = $true; matches_startup_target = $true; has_document_path = $true; revision_present = $true; preview_active = $false; transition_pending = $false; transition_render_pending = $false; startup_content_ready = $true; editor_locked = $false; accepts_edits = $true; closing = $false; dialog_pending = $false; editor_kind = 'textarea'; editor_connected = $true; editor_read_only = $false; editor_focused = $true; document_has_focus = $true }
    $trace = [pscustomobject]@{ status = 'read'; records = @([pscustomobject]@{ kind = 'session'; pid = 42; qpc_hz = 1000 }, [pscustomobject]@{ kind = 'native'; phase = 'host.pipe.claimed' }, [pscustomobject]@{ kind = 'renderer'; batch = [pscustomobject]@{ anchor_qpc = 100000; before_ms = 10; after_ms = 12; events = @([pscustomobject]@{ phase = 'authoritative_writable_focused'; time_ms = 8; detail = $d }) } }) }
    if ((Get-Authority $trace 42 1000 100000 100).status -ne 'observed' -or (Get-Authority $trace 41 1000 100000 100).status -ne 'mismatch' -or (Get-Authority $trace 42 1000 101000 100).status -ne 'stale' -or (Get-Authority $trace 42 1000 101000 0).status -ne 'observed' -or (Get-Authority $trace 42 1000 99990 0).status -ne 'unknown') { throw 'Authority/session/freshness self-test failed.' }
    $d.preview_active = $true
    if ((Get-Authority $trace 42 1000 100000 100).status -ne 'missing') { throw 'Read-only preview gate self-test failed.' }
    $d.preview_active = $false
    $d2 = ($d | ConvertTo-Json -Compress) | ConvertFrom-Json
    $d2.editor_focused = $false
    $laterTrace = [pscustomobject]@{ status='read'; records=@($trace.records) + @([pscustomobject]@{ kind='renderer'; batch=[pscustomobject]@{ anchor_qpc=100000; before_ms=10; after_ms=12; events=@([pscustomobject]@{ phase='document_gate_state'; time_ms=9; detail=$d2 }) } }) }
    if ((Get-Authority $laterTrace 42 1000 100000 0).status -ne 'unknown') { throw 'Later focus loss gate self-test failed.' }
    $d.matches_startup_target = $null
    if ((Get-Authority $trace 42 1000 100000 0).status -ne 'missing') { throw 'Unknown target gate self-test failed.' }
    $checks.Add('authority_pid_frequency_and_preview_gate')
    $processSnapshot = Get-ProcessIdSnapshot
    if (-not $processSnapshot.Contains($PID)) { throw 'Process snapshot self-test failed.' }
    $knownPids = [System.Collections.Generic.HashSet[int]]::new()
    [void]$knownPids.Add(41)
    if ((Get-ShellCandidateStatus 42 $knownPids 1001 1000 'verified') -ne 'candidate' -or (Get-ShellCandidateStatus 41 $knownPids 1001 1000 'verified') -ne 'pid_existed_before_call' -or (Get-ShellCandidateStatus 42 $knownPids 999 1000 'verified') -ne 'creation_before_call' -or (Get-ShellCandidateStatus 42 $knownPids 1001 1000 'mismatch') -ne 'image_mismatch' -or (Get-ShellCandidateStatus 42 $knownPids $null 1000 'verified') -ne 'creation_time_unknown') { throw 'Shell ownership candidate self-test failed.' }
    if ((Get-ShellTraceIdentity $trace 42 1000) -ne 'verified' -or (Get-ShellTraceIdentity $trace 41 1000) -ne 'session_mismatch') { throw 'Shell trace identity self-test failed.' }
    $checks.Add('shell_process_and_trace_identity_gate')
    $originalEnvironment = Get-StartupEnvironment
    try {
        $initialEnvironment = [ordered]@{ INKSTONE_USER_DATA='selftest-profile'; INKSTONE_WORKSPACE=$null; INKSTONE_STARTUP_TRACE='selftest-trace' }
        Set-StartupEnvironment $initialEnvironment
        $savedEnvironment = Get-StartupEnvironment
        try {
            Set-StartupEnvironment ([ordered]@{ INKSTONE_USER_DATA='changed-profile'; INKSTONE_WORKSPACE='changed-workspace'; INKSTONE_STARTUP_TRACE='changed-trace' })
            throw 'synthetic launch failure'
        } catch { } finally { Set-StartupEnvironment $savedEnvironment }
        $restoredEnvironment = Get-StartupEnvironment
        foreach ($name in $initialEnvironment.Keys) { if ($restoredEnvironment[$name] -cne $initialEnvironment[$name]) { throw 'Shell process environment restoration self-test failed.' } }
    } finally { Set-StartupEnvironment $originalEnvironment }
    $checks.Add('shell_process_environment_restored_on_failure')
    $live = [pscustomobject]@{ data=[pscustomobject]@{ foreground_is_target=$true; focused_is_editor=$true; focused=[pscustomobject]@{ has_keyboard_focus=$true }; editor=[pscustomobject]@{ enabled=$true; read_only=$false }; modifier_held=$false } }
    if (-not (Test-LiveSnapshot $live)) { throw 'Live natural-focus self-test failed.' }
    $live.data.foreground_is_target = $false
    if (Test-LiveSnapshot $live) { throw 'Background window was accepted.' }
    $live.data.foreground_is_target = $true; $live.data.editor.read_only = $null
    if (Test-LiveSnapshot $live) { throw 'Unknown read state was accepted.' }
    $live.data.editor.read_only = $false; $live.data.focused_is_editor = $false
    if (Test-LiveSnapshot $live) { throw 'Non-editor focus was accepted.' }
    $live.data.focused_is_editor = $true; $live.data.modifier_held = $true
    if (Test-LiveSnapshot $live) { throw 'Held modifier was accepted.' }
    $checks.Add('natural_foreground_focus_and_writable_gate')
    $frames = @([pscustomobject]@{ event='frame'; status='saved'; file='one.bmp'; present_qpc=90 }, [pscustomobject]@{ event='wait_timeout'; qpc=100 }, [pscustomobject]@{ event='frame'; status='queue_full'; file=$null; present_qpc=101 }, [pscustomobject]@{ event='frame'; status='saved'; file='two.bmp'; present_qpc=110 })
    $pair = Get-FramePair $frames 100 'C:\capture'
    if ($pair.before_or_at.present_qpc -ne 90 -or $pair.after.present_qpc -ne 110) { throw 'Frame pair self-test failed.' }
    $checks.Add('frame_event_filter_and_bracketing')
    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('inkstone-diagnostic-offline-' + [guid]::NewGuid().ToString('N'))
    try {
        $seedWorkspace = Join-Path $tempRoot 'seed-workspace'; $seedProfile = Join-Path $tempRoot 'seed-profile'
        $copyWorkspace = Join-Path $tempRoot 'copy-workspace'; $copyProfile = Join-Path $tempRoot 'copy-profile'
        [void][System.IO.Directory]::CreateDirectory($seedWorkspace)
        [void][System.IO.Directory]::CreateDirectory((Join-Path $seedProfile 'view-states'))
        $oldDocument = Join-Path $seedWorkspace 'history.txt'
        [System.IO.File]::WriteAllText($oldDocument, 'history sample', $Utf8)
        $prefs = [ordered]@{ version=1; preferences=@{ theme='night'; rememberRecent=$true; restoreLastFile=$true }; recent=@($oldDocument); lastDocumentPath=$oldDocument }
        [System.IO.File]::WriteAllText((Join-Path $seedProfile 'preferences.json'), ($prefs | ConvertTo-Json -Compress), $Utf8)
        $view = [ordered]@{ version=1; path=$oldDocument; fingerprint=@{ length=14; modifiedMs=1 }; state=@{ anchor=123; mode='source' } }
        [System.IO.File]::WriteAllText((Join-Path $seedProfile 'view-states\seed.json'), ($view | ConvertTo-Json -Depth 10 -Compress), $Utf8)
        Copy-TreeWithoutLinks $seedWorkspace $copyWorkspace
        $newDocument = Initialize-Profile $copyProfile $copyWorkspace $seedProfile $seedWorkspace 'auto'
        $newPrefs = [System.IO.File]::ReadAllText((Join-Path $copyProfile 'preferences.json'), $Utf8) | ConvertFrom-Json
        $newViewPath = Join-Path $copyProfile ('view-states\' + (Hash-Text $newDocument) + '.json')
        $newView = [System.IO.File]::ReadAllText($newViewPath, $Utf8) | ConvertFrom-Json
        if ($newDocument -ne (Join-Path $copyWorkspace 'history.txt') -or $newPrefs.lastDocumentPath -ne $newDocument -or $newPrefs.recent[0] -ne $newDocument -or $newPrefs.preferences.theme -ne 'night' -or $newView.path -ne $newDocument -or $newView.state.anchor -ne 123) { throw 'History clone or auto theme self-test failed.' }
        if ([System.IO.File]::GetLastWriteTimeUtc($oldDocument) -ne [System.IO.File]::GetLastWriteTimeUtc($newDocument)) { throw 'History fixture timestamp was not preserved.' }
        if ((Resolve-CanonicalFilePath $newDocument.ToUpperInvariant()) -cne $newDocument) { throw 'Canonical path casing self-test failed.' }
        $outsideRejected = $false
        try { [void](Rebase-Document (Join-Path $tempRoot 'outside.txt') $seedWorkspace $copyWorkspace) } catch { $outsideRejected = $true }
        if (-not $outsideRejected) { throw 'Outside seed path was not rejected.' }
        $checks.Add('isolated_history_path_view_and_theme')
        $fixtureFile = New-Fixture $copyWorkspace 'txt-10mib' ''
        if ((Get-Item -LiteralPath $fixtureFile).Length -ne 10485760) { throw '10 MiB fixture length self-test failed.' }
        $fixtureReader = [System.IO.StreamReader]::new($fixtureFile, $Utf8)
        try {
            if ($fixtureReader.ReadLine() -ne 'INKSTONE-FIRST-TEXT') { throw '10 MiB fixture marker self-test failed.' }
            $buffer = [char[]]::new(120000)
            $count = $fixtureReader.ReadBlock($buffer, 0, $buffer.Length)
            if (([string]::new($buffer, 0, $count)).IndexOf('HISTORY-PAGE-MARKER', [StringComparison]::Ordinal) -lt 0) { throw 'History marker self-test failed.' }
        } finally { $fixtureReader.Dispose() }
        $checks.Add('exact_10mib_fixture_and_markers')
        $captureTest = Join-Path $tempRoot 'capture'
        [void][System.IO.Directory]::CreateDirectory($captureTest)
        [System.IO.File]::WriteAllText((Join-Path $captureTest 'first.bmp'), 'fixture', $Utf8)
        $baselineReady = [pscustomobject]@{ qpc_hz=1000; ready_qpc=100; first_present_qpc=0; first_acquired_qpc=99; first_frame_kind='initial_snapshot'; first_frame='first.bmp' }
        Test-CaptureReady $baselineReady $captureTest 1000 101
        $baselineReady.first_frame_kind = 'image_update'
        $invalidReadyRejected = $false
        try { Test-CaptureReady $baselineReady $captureTest 1000 101 } catch { $invalidReadyRejected = $true }
        if (-not $invalidReadyRejected) { throw 'Invalid zero-present ready was accepted.' }
        $checks.Add('ready_accepts_baseline_without_inventing_present_time')
        $journalPath = Join-Path $tempRoot 'journal.jsonl'
        [System.IO.File]::WriteAllText($journalPath, "{`"kind`":`"session`",`"pid`":42}`n{`"partial`":`n", $Utf8)
        $journal = Read-JsonLines $journalPath
        if ($journal.status -ne 'partial_or_invalid' -or $journal.records.Count -ne 1 -or $journal.invalid_lines -ne 1 -or (Get-Authority $journal 42 1000 100000 100).status -ne 'unknown') { throw 'Partial trace handling self-test failed.' }
        $checks.Add('partial_jsonl_blocks_authority')
    } finally { if ([System.IO.Directory]::Exists($tempRoot)) { [System.IO.Directory]::Delete($tempRoot, $true) } }
    [Console]::Out.WriteLine(([ordered]@{ status='ok'; checks=@($checks.ToArray()); launches=0 } | ConvertTo-Json -Compress))
    exit 0
}

if (-not $Exe -or -not $CaptureExe) { throw 'Exe and CaptureExe are required.' }
if (($ProfileSeed -and -not $WorkspaceSeed) -or ($WorkspaceSeed -and -not $ProfileSeed)) { throw 'ProfileSeed and WorkspaceSeed must be supplied together.' }
if ($NoArgs -and $FixturePath) { throw 'FixturePath is incompatible with NoArgs; seed the workspace/profile for history.' }
if ($UndoFirstInput -and ($SkipInput -or $VerifyHistorySave -or -not $ReleaseExe)) { throw 'UndoFirstInput requires release input testing without VerifyHistorySave.' }
if ($VerifyHistorySave -and ($SkipInput -or -not $ReleaseExe -or -not $NoArgs -or -not $ProfileSeed -or -not $ExpectedMarker)) { throw 'VerifyHistorySave requires input enabled, ReleaseExe, NoArgs, paired history seeds and ExpectedMarker.' }
if ($ReadyTimeoutMs -lt 1000 -or $SampleIntervalMs -lt 100 -or $CloseTimeoutMs -lt 1000 -or $AuthorityMaxAgeMs -lt 0) { throw 'Timeouts are too small; SampleIntervalMs must be at least 100 and AuthorityMaxAgeMs must not be negative.' }
if ($Roi -and $Roi -notmatch '^-?\d+,-?\d+,\d+,\d+$') { throw 'Roi must be x,y,width,height in desktop pixels.' }
$exePath = (Resolve-Path -LiteralPath $Exe).ProviderPath
$captureExePath = (Resolve-Path -LiteralPath $CaptureExe).ProviderPath
if (-not [System.IO.File]::Exists($exePath) -or -not [System.IO.File]::Exists($captureExePath)) { throw 'Exe and CaptureExe must be existing files.' }
if ($ShellExe -and [System.IO.Path]::GetExtension($exePath).ToLowerInvariant() -ne '.exe') { throw 'ShellExe accepts an executable path only.' }
$runId = [guid]::NewGuid().ToString('N')
$repo = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$runRoot = if ($Output) { [System.IO.Path]::GetFullPath($Output) } else { Join-Path $repo ('test-results\startup-diagnostic-' + $runId) }
if (Test-Path -LiteralPath $runRoot) { throw 'Output must be a new path.' }
[void][System.IO.Directory]::CreateDirectory($runRoot)
# CreateNew prevents two concurrent invocations from sharing a single profile.
$claim = [System.IO.File]::Open((Join-Path $runRoot '.diagnostic-owner'), [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
try { $claimBytes = $Utf8.GetBytes($runId); $claim.Write($claimBytes, 0, $claimBytes.Length) } finally { $claim.Dispose() }
$profile = Join-Path $runRoot 'profile'
$workspace = Join-Path $runRoot 'workspace'
$captureDir = Join-Path $runRoot 'desktop-capture'
$tracePath = Join-Path $runRoot 'startup-trace.jsonl'
$resultPath = Join-Path $runRoot 'round.json'
$frequency = [Diagnostics.Stopwatch]::Frequency
$result = [ordered]@{
    schema = 'inkstone-startup-diagnostic-round/1'; run_id = $runId; status = 'incomplete'; started_utc = [DateTime]::UtcNow.ToString('o')
    mode = if ($ReleaseExe) { 'release_desktop_uia' } else { 'diagnostic_qpc' }
    executable = [ordered]@{ path = $exePath; sha256 = $null; running_path = $null; running_path_status = 'not_checked' }
    host_pid = $null; qpc_hz = $frequency; output = $runRoot; result_path = $resultPath
    process_creation = [ordered]@{ source = 'Process.StartTime (OS creation time; not ETW)'; status = 'missing'; utc = $null; filetime_utc = $null; error = $null }
    clock_correlation = [ordered]@{ source = 'DateTime.UtcNow sampled between Stopwatch.GetTimestamp calls'; utc = $null; filetime_utc = $null; qpc_before = $null; qpc_after = $null; limitation = 'Wall-clock resolution and adjustments prevent treating this as an exact ETW/QPC conversion.' }
    launch = [ordered]@{ kind = if ($ShellExe) { 'ShellExecuteEx(exe,args) via Process.Start' } else { 'Process.Start' }; physical_double_click = $false; args = @(); call_before_qpc = $null; call_after_qpc = $null; status = 'not_started'; environment_scope = if ($ShellExe) { 'temporary_powershell_process' } else { 'child_process' }; environment_restore_status = if ($ShellExe) { 'not_set' } else { 'not_applicable' }; prior_pid_count = $null; shell_candidate_status = if ($ShellExe) { 'not_checked' } else { 'not_applicable' }; shell_trace_identity = if ($ShellExe) { 'not_checked' } else { 'not_applicable' } }
    fixture = [ordered]@{ profile = $profile; workspace = $workspace; document = $null; document_sha256 = $null; expected_marker = $ExpectedMarker; no_args = $NoArgs.IsPresent; theme = $Theme; profile_seed = $ProfileSeed; workspace_seed = $WorkspaceSeed; seed_scope = 'preferences_and_view_states_only' }
    capture = [ordered]@{ executable = $captureExePath; output = $captureDir; ready_path = (Join-Path $captureDir 'ready.json'); frames_path = (Join-Path $captureDir 'frames.jsonl'); summary_path = (Join-Path $captureDir 'summary.json'); duration_ms = $CaptureDurationMs; roi_requested = $Roi; status = 'not_started'; pid = $null; ready = $null; ready_observed_qpc = $null; summary = $null; exit_code = $null; frame_pairings = @() }
    trace = [ordered]@{ path = $tracePath; status = 'missing'; session_status = 'missing'; native_events = @(); renderer_batches = @(); invalid_lines = 0 }
    natural_uia = [ordered]@{ status = 'missing'; reason = 'not_sampled'; interval_ms = $SampleIntervalMs; authority_max_age_ms = $AuthorityMaxAgeMs; observations = @(); authority = $null }
    input = [ordered]@{ status = 'not_attempted'; reason = 'not_observed'; character = 'z'; target_marker_status = 'not_requested'; send_before_qpc = $null; send_after_qpc = $null; sendinput_count = $null; sendinput_error = $null; echo = [ordered]@{ status = 'missing'; observed_qpc = $null; before_length = $null; before_sha256 = $null; after_length = $null; after_sha256 = $null } }
    first_input_undo = [ordered]@{ requested = $UndoFirstInput.IsPresent; status = 'not_run' }
    history_save = [ordered]@{ requested = $VerifyHistorySave.IsPresent; status = 'not_run'; undo_confirmed = $false; retype_confirmed = $false; insertion_utf16 = $null; saved_sha256 = $null }
    cleanup = [ordered]@{ host = [ordered]@{ status = 'not_started'; graceful_requested = $false; forced = $false; exit_code = $null; error = $null }; capture = [ordered]@{ status = 'not_started'; forced = $false; error = $null } }
    limitations = @('Direct or EXE ShellExecuteEx entry only; no physical double-click, document association open, or ETW process-start event.', 'Desktop frame records are acquisition evidence, not proof of every display refresh, window ownership, target content, or glyph echo.', 'UIA and renderer gates are sampled and may change between the final focus check and SendInput.', 'Renderer QPC values are bounded by the clock round trip; trace freshness does not prove continuous state.', 'No automatic target-page, visual stability, or screen-glyph classification is performed.')
    errors = [System.Collections.Generic.List[string]]::new(); finished_utc = $null
}
$app = $null; $appOwned = $false; $capture = $null; $captureStdout = $null; $captureStderr = $null
$appStdout = $null; $appStderr = $null; $observations = [System.Collections.Generic.List[object]]::new()

try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    if (-not ([System.Management.Automation.PSTypeName]'InkstoneDiagnosticNative').Type) {
        Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class InkstoneDiagnosticNative {
    private delegate bool EnumCallback(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumCallback callback, IntPtr l);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr h, StringBuilder text, int count);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll", SetLastError=true)] private static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [StructLayout(LayoutKind.Sequential)] private struct MOUSEINPUT { public int x,y; public uint data,flags,time; public IntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] private struct KEYBDINPUT { public ushort vk,scan; public uint flags,time; public IntPtr extra; }
    [StructLayout(LayoutKind.Explicit)] private struct UNION { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYBDINPUT keyboard; }
    [StructLayout(LayoutKind.Sequential)] private struct INPUT { public uint type; public UNION data; }
    public static string ClassName(IntPtr h) { var s = new StringBuilder(256); GetClassName(h,s,s.Capacity); return s.ToString(); }
    public static int Pid(IntPtr h) { int p=0; if (h != IntPtr.Zero) GetWindowThreadProcessId(h,out p); return p; }
    public static IntPtr FindMain(int pid) { IntPtr found=IntPtr.Zero; EnumWindows((h,l) => { if (Pid(h)==pid && IsWindowVisible(h) && ClassName(h)=="Tauri Window") { found=h; return false; } return true; },IntPtr.Zero); return found; }
    public static bool ModifierHeld() { return (GetAsyncKeyState(0x10)&0x8000)!=0 || (GetAsyncKeyState(0x11)&0x8000)!=0 || (GetAsyncKeyState(0x12)&0x8000)!=0 || (GetAsyncKeyState(0x5b)&0x8000)!=0 || (GetAsyncKeyState(0x5c)&0x8000)!=0; }
    public static int[] SendIfForeground(IntPtr window, int pid, char value) {
        if (window==IntPtr.Zero || GetForegroundWindow()!=window || Pid(window)!=pid || ModifierHeld()) return new int[]{-1,0};
        INPUT[] items=new INPUT[2]; items[0].type=1; items[0].data.keyboard.scan=value; items[0].data.keyboard.flags=4;
        items[1].type=1; items[1].data.keyboard.scan=value; items[1].data.keyboard.flags=6;
        uint sent=SendInput(2,items,Marshal.SizeOf(typeof(INPUT))); return new int[]{(int)sent, sent==2 ? 0 : Marshal.GetLastWin32Error()};
    }
    public static bool HistoryShortcutIfForeground(IntPtr window, int pid, ushort key) {
        if (key!=0x5a && key!=0x53) return false;
        if (window==IntPtr.Zero || GetForegroundWindow()!=window || Pid(window)!=pid || ModifierHeld()) return false;
        var items = new INPUT[4];
        items[0] = Key(0x11, false); items[1] = Key(key, false);
        items[2] = Key(key, true); items[3] = Key(0x11, true);
        int size = Marshal.SizeOf(typeof(INPUT));
        uint sent = SendInput(4, items, size);
        if (sent > 0 && sent < 4) {
            var release = sent == 2 ? new[] { items[2], items[3] } : new[] { items[3] };
            SendInput((uint)release.Length, release, size);
        }
        return sent == 4;
    }
    private static INPUT Key(ushort key, bool up) {
        var item = new INPUT();
        item.type = 1; item.data.keyboard.vk = key; item.data.keyboard.flags = up ? 2u : 0u;
        return item;
    }
}
'@
    }
    function Get-EditorSnapshot([int] $HostPid) {
        $begin = [Diagnostics.Stopwatch]::GetTimestamp()
        $foreground = [InkstoneDiagnosticNative]::GetForegroundWindow()
        $main = [InkstoneDiagnosticNative]::FindMain($HostPid)
        $foregroundPid = [InkstoneDiagnosticNative]::Pid($foreground)
        $data = [ordered]@{ qpc_begin = $begin; qpc_end = $null; foreground_hwnd = ('0x{0:X}' -f $foreground.ToInt64()); foreground_pid = $foregroundPid; foreground_class = [InkstoneDiagnosticNative]::ClassName($foreground); target_hwnd = ('0x{0:X}' -f $main.ToInt64()); foreground_is_target = ($main -ne [IntPtr]::Zero -and $foreground -eq $main -and $foregroundPid -eq $HostPid); focused = $null; focused_is_editor = $null; editor = $null; modifier_held = [InkstoneDiagnosticNative]::ModifierHeld(); error = $null }
        $focused = $null; $editor = $null
        try {
            $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
            if ($focused) {
                $current = $focused.Current
                $data.focused = [ordered]@{ name = $current.Name; control_type = $current.ControlType.ProgrammaticName; process_id = $current.ProcessId; native_hwnd = ('0x{0:X}' -f [long]$current.NativeWindowHandle); has_keyboard_focus = $current.HasKeyboardFocus }
            }
        } catch { $data.error = 'focused_element: ' + $_.Exception.Message }
        if ($main -ne [IntPtr]::Zero) {
            try {
                $root = [System.Windows.Automation.AutomationElement]::FromHandle($main)
                $names = @((-join @([char]0x6587,[char]0x7a3f,[char]0x7f16,[char]0x8f91,[char]0x5668)), (-join @([char]0x7eaf,[char]0x6587,[char]0x672c,[char]0x7f16,[char]0x8f91,[char]0x5668)), ('Markdown ' + (-join @([char]0x6e90,[char]0x7801))), 'Document editor', 'Plain text editor', 'Markdown source')
                foreach ($name in $names) {
                    $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $name)
                    $editor = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
                    if ($editor) { break }
                }
                if ($editor) {
                    $currentEditor = $editor.Current
                    $valueObject = $null; $textObject = $null; $readStates = [System.Collections.Generic.List[bool]]::new()
                    $hasValue = $editor.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valueObject)
                    $hasText = $editor.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$textObject)
                    if ($hasValue) { $readStates.Add([bool]$valueObject.Current.IsReadOnly) }
                    if ($hasText) {
                        $attribute = $textObject.DocumentRange.GetAttributeValue([System.Windows.Automation.TextPattern]::IsReadOnlyAttribute)
                        if ($attribute -is [bool]) { $readStates.Add($attribute) }
                    }
                    $readOnly = $null
                    if ($readStates.Count -gt 0 -and @($readStates | Where-Object { $_ -ne $readStates[0] }).Count -eq 0) { $readOnly = $readStates[0] }
                    $data.editor = [ordered]@{ name = $currentEditor.Name; control_type = $currentEditor.ControlType.ProgrammaticName; process_id = $currentEditor.ProcessId; native_hwnd = ('0x{0:X}' -f [long]$currentEditor.NativeWindowHandle); enabled = $currentEditor.IsEnabled; read_only = $readOnly; read_state = if ($null -eq $readOnly) { 'unknown' } elseif ($readOnly) { 'read_only' } else { 'writable' }; value_pattern = $hasValue; text_pattern = $hasText }
                    if ($focused) { $data.focused_is_editor = [System.Windows.Automation.Automation]::Compare($focused, $editor) }
                }
            } catch { $data.error = (($data.error + ' editor: ' + $_.Exception.Message).Trim()) }
        }
        $data.qpc_end = [Diagnostics.Stopwatch]::GetTimestamp()
        return [pscustomobject]@{ data = $data; element = $editor; hwnd = $main }
    }
    function Get-EditorText($Editor) {
        try {
            $value = $null; $text = $null
            if ($Editor.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$text)) { $content = $text.DocumentRange.GetText(12582913) }
            elseif ($Editor.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)) { $content = $value.Current.Value }
            else { return [pscustomobject]@{ status = 'missing'; text = $null } }
            if ($null -eq $content) { return [pscustomobject]@{ status = 'unknown'; text = $null } }
            if ($content.Length -gt 12582912) { return [pscustomobject]@{ status = 'too_large'; text = $null } }
            return [pscustomobject]@{ status = 'read'; text = [string]$content }
        } catch { return [pscustomobject]@{ status = 'unknown'; text = $null; error = $_.Exception.Message } }
    }
    function Get-InputAuthority {
        if ($ReleaseExe) { return [pscustomobject]@{ status = 'observed'; reason = 'natural_writable_uia'; event = $null } }
        return (Get-Authority (Read-JsonLines $tracePath) $app.Id $frequency ([Diagnostics.Stopwatch]::GetTimestamp()) $AuthorityMaxAgeMs)
    }
    function Undo-ObservedInput([string] $BeforeText, [string] $EditedText) {
        $target = Get-EditorSnapshot $app.Id
        if (-not (Test-LiveSnapshot $target) -or (Get-EditorText $target.element).text -cne $EditedText -or -not [InkstoneDiagnosticNative]::HistoryShortcutIfForeground($target.hwnd, $app.Id, 0x5a)) {
            throw 'Undo requires the original writable foreground editor and the verified edited text.'
        }
        $clock = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 100
            $value = Get-EditorText $target.element
        } until ($value.text -ceq $BeforeText -or $app.HasExited -or $clock.ElapsedMilliseconds -ge 2500)
        if ($value.text -cne $BeforeText) { throw 'Undo did not restore the original editor text.' }
    }

    $result.executable.sha256 = (Get-FileHash -LiteralPath $exePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($WorkspaceSeed) { Copy-TreeWithoutLinks ((Resolve-Path -LiteralPath $WorkspaceSeed).ProviderPath) $workspace }
    else { [void][System.IO.Directory]::CreateDirectory($workspace) }
    $lastDocument = Initialize-Profile $profile $workspace $ProfileSeed $WorkspaceSeed $Theme
    $document = if ($NoArgs) { $lastDocument } else { New-Fixture $workspace $Fixture $FixturePath }
    if (-not $ExpectedMarker -and -not $NoArgs -and -not $FixturePath) { $ExpectedMarker = if ($Fixture -eq 'md') { 'INKSTONE-DIAGNOSTIC-MD' } else { 'INKSTONE-FIRST-TEXT' } }
    if ($ReleaseExe -and -not $SkipInput -and -not $ExpectedMarker) { throw 'ReleaseExe requires the expected document marker for the natural input check.' }
    if ($ReleaseExe) { $result.limitations += 'Release input uses natural UIA focus, writable state and the expected text marker. Internal revision and QPC stage events are unavailable.' }
    $result.fixture.expected_marker = $ExpectedMarker
    $result.fixture.document = $document
    if ($document) { $result.fixture.document_sha256 = (Get-FileHash -LiteralPath $document -Algorithm SHA256).Hash.ToLowerInvariant() }
    $arguments = if ($NoArgs) { @() } else { @($document) }
    $result.launch.args = @($arguments)

    $captureStart = [System.Diagnostics.ProcessStartInfo]::new()
    $captureStart.FileName = $captureExePath; $captureStart.UseShellExecute = $false; $captureStart.CreateNoWindow = $true
    $captureArgs = @('--output', $captureDir, '--duration-ms', [string]$CaptureDurationMs)
    if ($Roi) { $captureArgs += @('--roi', $Roi) }
    $captureStart.Arguments = Join-Arguments $captureArgs
    $captureStart.RedirectStandardOutput = $true; $captureStart.RedirectStandardError = $true
    $result.capture.call_before_qpc = [Diagnostics.Stopwatch]::GetTimestamp()
    $capture = [System.Diagnostics.Process]::Start($captureStart)
    $result.capture.call_after_qpc = [Diagnostics.Stopwatch]::GetTimestamp()
    if ($null -eq $capture) { throw 'Capture Process.Start returned no process.' }
    $result.capture.pid = $capture.Id; $result.capture.status = 'waiting_ready'
    $captureStdout = $capture.StandardOutput.ReadToEndAsync(); $captureStderr = $capture.StandardError.ReadToEndAsync()
    $readyDeadline = [Diagnostics.Stopwatch]::GetTimestamp() + [long]($ReadyTimeoutMs * $frequency / 1000.0)
    $readyError = $null
    while ([Diagnostics.Stopwatch]::GetTimestamp() -lt $readyDeadline) {
        if ([System.IO.File]::Exists($result.capture.ready_path)) {
            try {
                $ready = [System.IO.File]::ReadAllText($result.capture.ready_path, $Utf8) | ConvertFrom-Json
                $readyObserved = [Diagnostics.Stopwatch]::GetTimestamp()
                Test-CaptureReady $ready $captureDir $frequency $readyObserved
                if ($capture.HasExited) { throw 'capture exited before app launch' }
                $result.capture.ready = $ready; $result.capture.ready_observed_qpc = $readyObserved; $result.capture.status = 'ready'
                break
            } catch { $readyError = $_.Exception.Message }
        }
        if ($capture.HasExited) { break }
        Start-Sleep -Milliseconds 50
    }
    if ($result.capture.status -ne 'ready') {
        $result.capture.status = if ($capture.HasExited) { 'exited_before_ready' } else { 'timed_out' }
        throw "Capture did not become ready: $readyError"
    }

    $appStart = [System.Diagnostics.ProcessStartInfo]::new()
    $appStart.FileName = $exePath; $appStart.Arguments = Join-Arguments $arguments
    $appStart.WorkingDirectory = $workspace
    $startupEnvironment = [ordered]@{ INKSTONE_USER_DATA = $profile; INKSTONE_WORKSPACE = $workspace; INKSTONE_STARTUP_TRACE = $tracePath }
    $previousPids = $null; $previousEnvironment = $null
    if ($ShellExe) {
        # A ShellExecuteEx result is not assumed to be a new process.
        $previousPids = Get-ProcessIdSnapshot
        $result.launch.prior_pid_count = $previousPids.Count
        $previousEnvironment = Get-StartupEnvironment
        $appStart.UseShellExecute = $true; $appStart.Verb = 'open'
    } else {
        $appStart.UseShellExecute = $false
        $appStart.RedirectStandardOutput = $true; $appStart.RedirectStandardError = $true
        foreach ($name in $startupEnvironment.Keys) { $appStart.EnvironmentVariables[$name] = $startupEnvironment[$name] }
    }
    try {
        if ($ShellExe) { Set-StartupEnvironment $startupEnvironment; $result.launch.environment_restore_status = 'pending' }
        $result.clock_correlation.qpc_before = [Diagnostics.Stopwatch]::GetTimestamp()
        $utcSample = [DateTime]::UtcNow
        $result.clock_correlation.qpc_after = [Diagnostics.Stopwatch]::GetTimestamp()
        $result.clock_correlation.utc = $utcSample.ToString('o')
        $result.clock_correlation.filetime_utc = $utcSample.ToFileTimeUtc().ToString()
        $result.launch.call_before_qpc = [Diagnostics.Stopwatch]::GetTimestamp()
        try {
            $app = [System.Diagnostics.Process]::Start($appStart)
            if ($app -and -not $ShellExe) { $appOwned = $true }
        } finally { $result.launch.call_after_qpc = [Diagnostics.Stopwatch]::GetTimestamp() }
    } finally {
        if ($ShellExe) {
            try { Set-StartupEnvironment $previousEnvironment; $result.launch.environment_restore_status = 'restored' }
            catch { $result.launch.environment_restore_status = 'failed'; $result.errors.Add('environment restoration: ' + $_.Exception.ToString()) }
        }
    }
    if ($result.launch.environment_restore_status -eq 'failed') { throw 'Could not restore the PowerShell process environment.' }
    if ($null -eq $app) { throw 'App Process.Start returned no process.' }
    $result.host_pid = $app.Id; $result.launch.status = 'started'
    if (-not $ShellExe) { $appStdout = $app.StandardOutput.ReadToEndAsync(); $appStderr = $app.StandardError.ReadToEndAsync() }
    try {
        $creationTime = $app.StartTime.ToUniversalTime()
        $result.process_creation.utc = $creationTime.ToString('o')
        $result.process_creation.filetime_utc = $creationTime.ToFileTimeUtc().ToString()
        $result.process_creation.status = 'observed'
    } catch { $result.process_creation.status = 'unknown'; $result.process_creation.error = $_.Exception.Message }
    try {
        $actual = [System.IO.Path]::GetFullPath($app.MainModule.FileName)
        $result.executable.running_path = $actual
        $result.executable.running_path_status = if ([string]::Equals($actual, $exePath, [StringComparison]::OrdinalIgnoreCase)) { 'verified' } else { 'mismatch' }
    } catch { $result.executable.running_path_status = 'unknown' }

    # Stop before the capture deadline. Do not extend the recording or force focus.
    $sampleDeadline = [long]$result.capture.ready.ready_qpc + [long](($CaptureDurationMs - 300) * $frequency / 1000.0)
    if ($ShellExe) {
        $result.launch.shell_candidate_status = Get-ShellCandidateStatus $app.Id $previousPids $result.process_creation.filetime_utc $result.clock_correlation.filetime_utc $result.executable.running_path_status
        if ($result.launch.shell_candidate_status -ne 'candidate') { $result.launch.status = 'identity_unverified'; throw 'Shell returned a process that cannot be confirmed as newly created; it will not be observed or closed.' }
        if ($ReleaseExe) {
            $result.launch.shell_trace_identity = 'not_expected'
        } else {
            while ([Diagnostics.Stopwatch]::GetTimestamp() -lt $sampleDeadline -and -not $app.HasExited -and -not $capture.HasExited) {
                $result.launch.shell_trace_identity = Get-ShellTraceIdentity (Read-JsonLines $tracePath) $app.Id $frequency
                if ($result.launch.shell_trace_identity -eq 'verified') { break }
                if (@('session_mismatch', 'ambiguous_pipe_claim') -contains $result.launch.shell_trace_identity) { break }
                Start-Sleep -Milliseconds $SampleIntervalMs
            }
            if ($result.launch.shell_trace_identity -ne 'verified') { $result.launch.status = 'identity_unverified'; throw 'Shell process trace identity was not verified; the process will not be observed or closed.' }
        }
        $appOwned = $true
    }
    $attempted = $false; $lastAuthority = $null; $lastSnapshot = $null; $sawTarget = $false; $sawEditor = $false; $sawForeground = $false
    while (-not $SkipInput -and [Diagnostics.Stopwatch]::GetTimestamp() -lt $sampleDeadline -and -not $app.HasExited -and -not $capture.HasExited) {
        $snapshot = Get-EditorSnapshot $app.Id
        $lastSnapshot = $snapshot.data
        $observations.Add($snapshot.data)
        if ($snapshot.hwnd -ne [IntPtr]::Zero) { $sawTarget = $true }
        if ($snapshot.data.editor) { $sawEditor = $true }
        if ($snapshot.data.foreground_is_target) { $sawForeground = $true }
        if (-not $attempted -and (Test-LiveSnapshot $snapshot) -and $result.executable.running_path_status -eq 'verified') {
            $lastAuthority = Get-InputAuthority
            if ($lastAuthority.status -eq 'observed') {
                $baseline = Get-EditorText $snapshot.element
                if ($baseline.status -eq 'read' -and $ExpectedMarker) {
                    if ($baseline.text.IndexOf($ExpectedMarker, [StringComparison]::Ordinal) -ge 0) { $result.input.target_marker_status = 'observed_uia_text' }
                    else { $result.input.target_marker_status = 'missing_uia_text'; $baseline.status = 'marker_missing' }
                } elseif ($ExpectedMarker) { $result.input.target_marker_status = 'unknown' }
                if ($baseline.status -eq 'read') {
                    $result.input.echo.before_length = $baseline.text.Length; $result.input.echo.before_sha256 = Hash-Text $baseline.text
                    # Recheck natural UIA and any diagnostic authority before the one attempt.
                    $finalSnapshot = Get-EditorSnapshot $app.Id
                    $lastSnapshot = $finalSnapshot.data
                    $observations.Add($finalSnapshot.data)
                    $lastAuthority = Get-InputAuthority
                    if ((Test-LiveSnapshot $finalSnapshot) -and $lastAuthority.status -eq 'observed' -and -not $app.HasExited -and -not $capture.HasExited -and [Diagnostics.Stopwatch]::GetTimestamp() -lt $sampleDeadline) {
                        $attempted = $true
                        $result.input.send_before_qpc = [Diagnostics.Stopwatch]::GetTimestamp()
                        $sent = [InkstoneDiagnosticNative]::SendIfForeground($finalSnapshot.hwnd, $app.Id, [char]'z')
                        $result.input.send_after_qpc = [Diagnostics.Stopwatch]::GetTimestamp()
                        $result.input.sendinput_count = $sent[0]; $result.input.sendinput_error = $sent[1]
                        if ($sent[0] -eq -1) { $result.input.status = 'not_attempted'; $result.input.reason = 'foreground_or_modifier_changed_at_send' }
                        elseif ($sent[0] -ne 2) { $result.input.status = 'send_failed_or_partial'; $result.input.reason = 'sendinput_returned_fewer_than_two_events' }
                        else {
                            $result.input.status = 'sent'; $result.input.reason = $null
                            $echoDeadline = [Diagnostics.Stopwatch]::GetTimestamp() + [long](1200 * $frequency / 1000.0)
                            $lastReadStatus = 'missing'
                            while ([Diagnostics.Stopwatch]::GetTimestamp() -lt $echoDeadline -and -not $app.HasExited) {
                                Start-Sleep -Milliseconds 100
                                $after = Get-EditorText $finalSnapshot.element
                                $lastReadStatus = $after.status
                                if ($after.status -eq 'read') {
                                    $result.input.echo.after_length = $after.text.Length; $result.input.echo.after_sha256 = Hash-Text $after.text
                                    if (Compare-InsertedCharacter $baseline.text $after.text 'z') {
                                        $result.input.echo.status = 'confirmed_uia_text_change'; $result.input.echo.observed_qpc = [Diagnostics.Stopwatch]::GetTimestamp(); break
                                    }
                                }
                            }
                            if ($result.input.echo.status -ne 'confirmed_uia_text_change') {
                                $result.input.echo.status = if ($lastReadStatus -eq 'read') { 'timed_out' } else { 'unknown' }
                            }
                        }
                    } else { $result.input.reason = 'final_natural_focus_or_authority_changed' }
                } else { $result.input.reason = 'editor_text_' + $baseline.status }
            } else { $result.input.reason = 'authority_' + $lastAuthority.status + '_' + $lastAuthority.reason }
        }
        if ($attempted) { break }
        Start-Sleep -Milliseconds $SampleIntervalMs
    }
    $result.natural_uia.authority = $lastAuthority
    $result.natural_uia.status = if ($SkipInput) { 'not_requested' } elseif ($attempted) { 'observed' } elseif ($app.HasExited) { 'process_exited' } elseif ($capture.HasExited) { 'capture_ended' } else { 'timed_out' }
    $result.natural_uia.reason = if ($SkipInput) { 'input_check_disabled' } elseif ($attempted) { $null }
        elseif (-not $sawTarget) { 'target_window_missing' }
        elseif (-not $sawForeground) { 'foreground_never_target' }
        elseif ($null -ne $lastSnapshot -and -not $lastSnapshot.foreground_is_target) { 'foreground_lost' }
        elseif (-not $sawEditor) { 'editor_missing' }
        elseif ($null -ne $lastSnapshot.editor -and $null -eq $lastSnapshot.editor.read_only) { 'read_state_unknown' }
        elseif ($null -ne $lastSnapshot.editor -and $lastSnapshot.editor.read_only -eq $true) { 'read_only' }
        elseif ($null -eq $lastAuthority) { 'focus_or_read_state_unknown_or_not_writable' }
        elseif ($lastAuthority.status -ne 'observed') { 'authority_' + $lastAuthority.status + '_' + $lastAuthority.reason }
        elseif ($result.input.reason -ne 'not_observed') { $result.input.reason }
        else { 'observation_window_ended_before_send' }
    if ($result.input.reason -eq 'not_observed') { $result.input.reason = $result.natural_uia.reason }
    # Leave the host running until the independent capture has flushed its evidence.
    if (-not $capture.WaitForExit(30000)) { $result.capture.status = 'timed_out'; throw 'Capture did not exit after its duration.' }
    $result.capture.exit_code = $capture.ExitCode
    $result.capture.status = if ($capture.ExitCode -eq 0) { 'finished' } else { 'incomplete' }
    if ($UndoFirstInput -and $result.input.echo.status -eq 'confirmed_uia_text_change') {
        $result.first_input_undo.status = 'checking'
        Undo-ObservedInput $baseline.text $after.text
        $result.first_input_undo.status = 'confirmed'
    }
    if ($VerifyHistorySave) {
        $result.history_save.status = 'checking'
        if ($result.input.echo.status -ne 'confirmed_uia_text_change') { throw 'History save verification requires the confirmed natural first key.' }
        $historyPath = $result.fixture.document
        if (-not $historyPath -or (Get-FileHash -LiteralPath $historyPath).Hash -ine $result.fixture.document_sha256) { throw 'The isolated history file changed before saving.' }
        $original = [IO.File]::ReadAllText($historyPath, $Utf8)
        $initialLength = (Get-Item -LiteralPath $historyPath).Length
        $normalized = $original.Replace("`r`n", "`n").Replace("`r", "`n")
        $beforePage = $baseline.text.Replace("`r`n", "`n")
        $afterPage = $after.text.Replace("`r`n", "`n")
        $diskMarker = $normalized.IndexOf($ExpectedMarker, [StringComparison]::Ordinal)
        $pageMarker = $beforePage.IndexOf($ExpectedMarker, [StringComparison]::Ordinal)
        $position = Get-InsertedCharacterIndex $beforePage $afterPage 'z'
        $pageOffset = $diskMarker - $pageMarker
        if ($position -lt 0 -or $pageMarker -lt 0 -or $pageOffset -lt 0 -or $diskMarker -ne $normalized.LastIndexOf($ExpectedMarker, [StringComparison]::Ordinal) -or $pageOffset + $beforePage.Length -gt $normalized.Length -or [string]::CompareOrdinal($normalized, $pageOffset, $beforePage, 0, $beforePage.Length) -ne 0) { throw 'Unable to identify the edited history page in the authoritative document.' }
        $result.history_save.insertion_utf16 = $pageOffset + $position

        Undo-ObservedInput $baseline.text $after.text
        $result.history_save.undo_confirmed = $true

        $retypeTarget = Get-EditorSnapshot $app.Id
        if (-not (Test-LiveSnapshot $retypeTarget) -or [InkstoneDiagnosticNative]::SendIfForeground($retypeTarget.hwnd, $app.Id, [char]'z')[0] -ne 2) { throw 'Retyping requires the original writable foreground editor.' }
        $retypeClock = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 100
            $value = Get-EditorText $retypeTarget.element
        } until ($value.text -ceq $after.text -or $app.HasExited -or $retypeClock.ElapsedMilliseconds -ge 2500)
        if ($value.text -cne $after.text) { throw 'Retyping did not restore the original edit.' }
        $result.history_save.retype_confirmed = $true

        $saveTarget = Get-EditorSnapshot $app.Id
        if (-not (Test-LiveSnapshot $saveTarget) -or -not [InkstoneDiagnosticNative]::HistoryShortcutIfForeground($saveTarget.hwnd, $app.Id, 0x53)) { throw 'Save requires the original writable foreground editor.' }
        $saveClock = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 150
            $writtenLength = (Get-Item -LiteralPath $historyPath).Length
        } until ($writtenLength -ne $initialLength -or $app.HasExited -or $saveClock.ElapsedMilliseconds -ge 6000)
        $saved = [IO.File]::ReadAllText($historyPath, $Utf8)
        $savedPosition = Get-InsertedCharacterIndex $original $saved 'z'
        if ($writtenLength -ne $initialLength + 1 -or $savedPosition -lt 0 -or $original.Substring(0, $savedPosition).Replace("`r`n", "`n").Replace("`r", "`n").Length -ne $result.history_save.insertion_utf16) { throw 'Saved history bytes differ from the expected one-character edit.' }
        $result.history_save.saved_sha256 = (Get-FileHash -LiteralPath $historyPath).Hash.ToLowerInvariant()
        $result.history_save.status = 'verified'
    }
} catch {
    $result.errors.Add($_.Exception.ToString())
} finally {
    if ($app) {
        try {
            if (-not $appOwned) {
                $result.cleanup.host.status = if ($app.HasExited) { 'unverified_already_exited' } else { 'ownership_unverified_not_touched' }
            } elseif ($app.HasExited) { $result.cleanup.host.status = 'already_exited' }
            else {
                $result.cleanup.host.graceful_requested = $app.CloseMainWindow()
                if ($app.WaitForExit($CloseTimeoutMs)) { $result.cleanup.host.status = 'closed' }
                else {
                    $result.cleanup.host.status = 'graceful_close_timed_out'
                    $app.Kill(); $result.cleanup.host.forced = $true
                    if ($app.WaitForExit(3000)) { $result.cleanup.host.status = 'forced_after_graceful_timeout' }
                    else { $result.cleanup.host.status = 'still_running' }
                }
            }
            if ($app.HasExited -and $appOwned) { $result.cleanup.host.exit_code = $app.ExitCode }
        } catch { $result.cleanup.host.status = 'unknown'; $result.cleanup.host.error = $_.Exception.ToString() }
    }
    if ($capture) {
        try {
            if (-not $capture.HasExited) {
                if (-not $capture.WaitForExit(12000)) { $capture.Kill(); $result.cleanup.capture.forced = $true; [void]$capture.WaitForExit(3000) }
            }
            $result.cleanup.capture.status = if ($capture.HasExited) { if ($result.cleanup.capture.forced) { 'forced' } else { 'exited' } } else { 'still_running' }
            if ($capture.HasExited) { $result.capture.exit_code = $capture.ExitCode }
        } catch { $result.cleanup.capture.status = 'unknown'; $result.cleanup.capture.error = $_.Exception.ToString() }
    }
    foreach ($log in @(@($capture, $captureStdout, 'capture-stdout.log'), @($capture, $captureStderr, 'capture-stderr.log'), @($app, $appStdout, 'host-stdout.log'), @($app, $appStderr, 'host-stderr.log'))) {
        if ($log[0] -and $log[1] -and $log[0].HasExited) {
            try {
                # Descendants can inherit a pipe; do not wait indefinitely for EOF.
                if ($log[1].Wait(1000)) { [System.IO.File]::WriteAllText((Join-Path $runRoot $log[2]), $log[1].GetAwaiter().GetResult(), $Utf8) }
                else { $result.errors.Add('log stream did not close: ' + $log[2]) }
            } catch { $result.errors.Add('log: ' + $_.Exception.Message) }
        }
    }
    $result.natural_uia.observations = @($observations.ToArray())
    $traceFinal = Read-JsonLines $tracePath
    $result.trace.status = $traceFinal.status; $result.trace.invalid_lines = $traceFinal.invalid_lines
    $sessions = @($traceFinal.records | Where-Object { $_.kind -eq 'session' })
    if ($sessions.Count -eq 1 -and $result.host_pid -and [int]$sessions[0].pid -eq $result.host_pid -and [long]$sessions[0].qpc_hz -eq $frequency) { $result.trace.session_status = 'verified' }
    elseif ($sessions.Count -gt 0) { $result.trace.session_status = 'mismatch_or_ambiguous' }
    $result.trace.native_events = @($traceFinal.records | Where-Object { $_.kind -eq 'native' })
    $result.trace.renderer_batches = @($traceFinal.records | Where-Object { $_.kind -eq 'renderer' })
    if ($ReleaseExe -and $sessions.Count -eq 0) { $result.trace.session_status = 'not_expected' }
    if ([System.IO.File]::Exists($result.capture.summary_path)) {
        try { $result.capture.summary = [System.IO.File]::ReadAllText($result.capture.summary_path, $Utf8) | ConvertFrom-Json }
        catch { $result.errors.Add('capture summary: ' + $_.Exception.Message) }
    }
    $framesFinal = Read-JsonLines $result.capture.frames_path
    $result.capture.frames_status = $framesFinal.status; $result.capture.invalid_lines = $framesFinal.invalid_lines
    $result.capture.frame_count = @($framesFinal.records | Where-Object { $_.event -eq 'frame' }).Count
    $result.capture.baseline_count = @($framesFinal.records | Where-Object { $_.event -eq 'baseline' }).Count
    $summaryValid = $null -ne $result.capture.summary -and [long]$result.capture.summary.qpc_hz -eq $frequency -and @('complete', 'no_reported_loss') -contains [string]$result.capture.summary.status
    $result.capture.summary_status = if ($null -eq $result.capture.summary) { 'missing_or_unreadable' } elseif (-not $summaryValid) { 'incomplete_or_mismatched' } else { 'verified' }
    $pairings = [System.Collections.Generic.List[object]]::new()
    if ($result.launch.call_before_qpc) { $pairings.Add([pscustomobject]@{ event = 'launch_call_before'; frames = Get-FramePair $framesFinal.records $result.launch.call_before_qpc $captureDir }) }
    if ($result.natural_uia.authority -and $result.natural_uia.authority.event) {
        $pairings.Add([pscustomobject]@{ event = 'authority_qpc_lower'; frames = Get-FramePair $framesFinal.records $result.natural_uia.authority.event.qpc_lower $captureDir })
        $pairings.Add([pscustomobject]@{ event = 'authority_qpc_upper'; frames = Get-FramePair $framesFinal.records $result.natural_uia.authority.event.qpc_upper $captureDir })
    }
    if ($result.input.send_before_qpc) { $pairings.Add([pscustomobject]@{ event = 'send_before'; frames = Get-FramePair $framesFinal.records $result.input.send_before_qpc $captureDir }) }
    if ($result.input.echo.observed_qpc) { $pairings.Add([pscustomobject]@{ event = 'uia_echo_observed'; frames = Get-FramePair $framesFinal.records $result.input.echo.observed_qpc $captureDir }) }
    $result.capture.frame_pairings = @($pairings.ToArray())
    $traceReady = ($ReleaseExe -and $result.trace.session_status -eq 'not_expected') -or ($result.trace.status -eq 'read' -and $result.trace.session_status -eq 'verified')
    $historyReady = (-not $VerifyHistorySave) -or ($result.history_save.status -eq 'verified' -and $result.cleanup.host.status -eq 'closed' -and $result.cleanup.host.exit_code -eq 0)
    if ($result.errors.Count -eq 0 -and $result.capture.status -eq 'finished' -and $result.capture.summary_status -eq 'verified' -and $result.capture.frames_status -eq 'read' -and $result.capture.frame_count -gt 0 -and $traceReady -and $historyReady -and $result.executable.running_path_status -eq 'verified') { $result.status = 'recorded' }
    $result.finished_utc = [DateTime]::UtcNow.ToString('o')
    [System.IO.File]::WriteAllText($resultPath, ($result | ConvertTo-Json -Depth 40), $Utf8)
    [Console]::Out.WriteLine(([ordered]@{ status = $result.status; run_id = $runId; result_path = $resultPath; host_pid = $result.host_pid; capture_status = $result.capture.status; trace_session = $result.trace.session_status; input_status = $result.input.status; echo_status = $result.input.echo.status } | ConvertTo-Json -Compress))
}
if ($result.status -ne 'recorded') { exit 2 }
