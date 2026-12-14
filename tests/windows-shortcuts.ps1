# Run after the x64 NSIS bundle build. Only the shell paths are redirected.
param([string]$ReleaseDir = "$PSScriptRoot\..\src-tauri\target\x86_64-pc-windows-msvc\release")
$ErrorActionPreference = 'Stop'
$nsis = "$env:LOCALAPPDATA\tauri\NSIS\Bin\makensis.exe"
$fixture = Join-Path ([IO.Path]::GetTempPath()) ("Inkstone-快捷方式-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path "$fixture\Desktop","$fixture\Programs" | Out-Null
Copy-Item -LiteralPath "$ReleaseDir\nsis\x64\utils.nsh","$ReleaseDir\Inkstone.exe" -Destination $fixture
$hook = Get-Content "$PSScriptRoot\..\src-tauri\windows\webview2.nsh" -Raw
$hook = $hook.Substring(0, $hook.IndexOf('; Input $R0'))
$hook = $hook -replace '(?m)^[ \t]*!(?:include .*markdown\.nsh"|insertmacro Inkstone(?:Apply|Remove)Markdown)\r?$', ''
# NSIS relaunches the uninstaller from TEMP. Only INSTDIR stays stable.
$hook = $hook.Replace('$DESKTOP', '$INSTDIR\Desktop').Replace('$SMPROGRAMS', '$INSTDIR\Programs')
$hook = $hook.Replace('Function .onGUIEnd', 'Function FinishDesktop')
$hook = $hook.Replace('${OrIf} ${Silent}', '${OrIf} $PassiveMode = 2')
$hook = $hook -replace '(?m)^\s*WriteRegStr .+$', ''
if ($hook -match 'WriteReg|DeleteReg|\$DESKTOP|\$SMPROGRAMS') { throw 'Unexpected shell access' }
$script = @'
Unicode true
Name "Inkstone shortcut test"
OutFile "check.exe"
RequestExecutionLevel user
SilentInstall silent
!include LogicLib.nsh
!include FileFunc.nsh
!include "utils.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!define PRODUCTNAME "Inkstone"
!define MAINBINARYNAME "Inkstone"
!define BUNDLEID "local.inkstone.tauri"
Var NoShortcutMode
Var PassiveMode
Var UpdateMode
!include "hooks.nsh"
Section
  StrCpy $INSTDIR "$EXEDIR"
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  ${GetParameters} $R9
  ${If} $R9 == "remove"
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  ${Else}
    ${If} $R9 == "update"
      StrCpy $UpdateMode 1
    ${ElseIf} $R9 == "none"
      StrCpy $NoShortcutMode 1
    ${Else}
      CreateShortcut "$EXEDIR\Programs\Inkstone.lnk" "$EXEDIR\Inkstone.exe"
    ${EndIf}
    !insertmacro NSIS_HOOK_POSTINSTALL
    ${If} $R9 == "checked"
      CreateShortcut "$EXEDIR\Desktop\Inkstone.lnk" "$EXEDIR\Inkstone.exe"
    ${EndIf}
    Call FinishDesktop
  ${EndIf}
SectionEnd
Section "Uninstall"
  Delete "$INSTDIR\uninstall.exe"
  !insertmacro NSIS_HOOK_POSTUNINSTALL
SectionEnd
'@
Set-Content "$fixture\hooks.nsh" $hook -Encoding utf8BOM
Set-Content "$fixture\test.nsi" $script -Encoding utf8BOM
& $nsis /V1 "$fixture\test.nsi"
if ($LASTEXITCODE) { throw "NSIS test compilation failed in $fixture" }
$shell = New-Object -ComObject WScript.Shell
function Test-InkstoneLinks([string]$Mode, [bool]$Desktop, [bool]$Programs) {
    $proc = Start-Process -FilePath "$fixture\check.exe" -ArgumentList $Mode -WindowStyle Hidden -PassThru -Wait
    if ($proc.ExitCode) { throw "Test process returned $($proc.ExitCode)" }
    foreach ($dir in 'Desktop','Programs') {
        $expected = if ($dir -eq 'Desktop') { $Desktop } else { $Programs }
        $file = "$fixture\$dir\墨页 Inkstone.lnk"
        if ((Test-Path -LiteralPath $file) -ne $expected) { throw "$Mode failed for $file" }
        if (Test-Path "$fixture\$dir\Inkstone.lnk") { throw "Duplicate $dir link" }
        if ($expected -and $shell.CreateShortcut($file).TargetPath -ne "$fixture\Inkstone.exe") { throw 'Wrong target' }
    }
    Write-Output "$Mode passed"
}
Test-InkstoneLinks none $false $false
Test-InkstoneLinks unchecked $false $true
Test-InkstoneLinks checked $true $true
Test-InkstoneLinks remove $false $false
Test-InkstoneLinks update $true $true
Test-InkstoneLinks update $true $true
foreach ($entry in '卸载墨页.exe','uninstall.exe') {
    $proc = Start-Process -FilePath "$fixture\$entry" -ArgumentList '/S' -WindowStyle Hidden -PassThru -Wait
    if ($proc.ExitCode) { throw "Uninstaller returned $($proc.ExitCode)" }
    foreach ($file in '卸载墨页.exe','uninstall.exe','Desktop\墨页 Inkstone.lnk','Programs\墨页 Inkstone.lnk') {
        if (Test-Path -LiteralPath "$fixture\$file") { throw "$entry left $file behind" }
    }
    Write-Output "$entry passed"
    Test-InkstoneLinks update $true $true
}
$other = $shell.CreateShortcut("$fixture\Desktop\墨页 Inkstone.lnk")
$other.TargetPath = "$fixture\check.exe"
$other.Save()
foreach ($mode in 'update','remove') {
    $proc = Start-Process -FilePath "$fixture\check.exe" -ArgumentList $mode -WindowStyle Hidden -PassThru -Wait
    if ($proc.ExitCode -or $shell.CreateShortcut($other.FullName).TargetPath -ne "$fixture\check.exe") {
        throw "Unrelated shortcut changed by $mode"
    }
}
Write-Output 'Unrelated shortcut preserved'
Remove-Item -LiteralPath "$fixture\Inkstone.exe","$fixture\check.exe"
