# Compile only the Markdown hook with a unique test key. Never run the installer.
$ErrorActionPreference = 'Stop'
$id = 'Inkstone-Markdown-Test-' + [guid]::NewGuid()
$fixture = Join-Path ([IO.Path]::GetTempPath()) $id
$prefix = "Software\$id"
$root = "HKCU:\$prefix"
if (Test-Path -LiteralPath $root) { throw 'Fixture key already exists' }
New-Item -ItemType Directory -Path $fixture | Out-Null
$hook = Get-Content "$PSScriptRoot\..\src-tauri\windows\markdown.nsh" -Raw
$hook = $hook.Replace('"Software\Classes"', '"' + $prefix + '"')
$hook = $hook -replace '(?m)^.*SHChangeNotify.*$', ''
if ($hook -match 'Software\\Classes|UserChoice\\|HKLM|SHCTX|HKCU (?!".{0,1}\{INKSTONE_CLASSES\})' -or !$hook.Contains($prefix)) {
  throw 'Unexpected association access'
}
Set-Content "$fixture\markdown.nsh" $hook -Encoding utf8BOM
@'
Unicode true
RequestExecutionLevel user
SilentInstall silent
OutFile "choice.exe"
!include LogicLib.nsh
!include FileFunc.nsh
!define MAINBINARYNAME "Inkstone"
!include "markdown.nsh"
Section
  StrCpy $INSTDIR "$EXEDIR"
  ${GetParameters} $0
  ${If} $0 == "remove"
    !insertmacro InkstoneRemoveMarkdown
  ${Else}
    StrCpy $InkstoneMdChoice $0
    !insertmacro InkstoneApplyMarkdown
  ${EndIf}
SectionEnd
'@ | Set-Content "$fixture\test.nsi" -Encoding utf8BOM
function Invoke-Choice([string]$Choice) {
  $params = @{ FilePath = "$fixture\choice.exe"; WindowStyle = 'Hidden'; Wait = $true; PassThru = $true }
  if ($Choice) { $params.ArgumentList = $Choice }
  if ((Start-Process @params).ExitCode) { throw "Fixture failed for $Choice" }
}
function Assert-Default([string]$Path, [string]$Expected) {
  $actual = if (Test-Path -LiteralPath "$root\$Path") { (Get-Item -LiteralPath "$root\$Path").GetValue('') }
  if (![string]::Equals("$actual", "$Expected", [StringComparison]::Ordinal)) {
    throw "$Path expected '$Expected', found '$actual' (length $("$actual".Length))"
  }
}
try {
  & "$env:LOCALAPPDATA\tauri\NSIS\Bin\makensis.exe" /V2 "$fixture\test.nsi"
  if ($LASTEXITCODE) { throw 'NSIS compile failed' }
  Invoke-Choice ''
  Invoke-Choice '0'
  if (Test-Path -LiteralPath $root) { throw 'Opt-out registered a file type' }
  New-Item -Path "$root\.md" -Value 'Prior.Editor' -Force | Out-Null
  Invoke-Choice '1'
  Invoke-Choice '1'
  Invoke-Choice ''
  foreach ($ext in '.md','.mdown','.markdown','.mkd') {
    Assert-Default $ext 'Markdown 文稿'
    if ('Markdown 文稿' -notin (Get-Item "$root\$ext\OpenWithProgids").GetValueNames()) { throw "Open With $ext" }
  }
  Assert-Default 'Markdown 文稿\shell\open\command' ('"' + $fixture + '\Inkstone.exe" "%1"')
  Set-Item "$root\.mkd" -Value 'New.Editor'
  Invoke-Choice '0'
  Assert-Default '.md' 'Prior.Editor'
  Assert-Default '.mkd' 'New.Editor'
  Assert-Default '.markdown' ''
  if (Test-Path "$root\Markdown 文稿") { throw 'Stale ProgID' }
  Invoke-Choice '1'
  Invoke-Choice 'remove'
  Assert-Default '.md' 'Prior.Editor'
  Assert-Default '.mkd' 'New.Editor'
  Invoke-Choice '1'
  Set-Item "$root\Markdown 文稿\shell\open\command" -Value 'Other.exe'
  Invoke-Choice 'remove'
  Assert-Default 'Markdown 文稿\shell\open\command' 'Other.exe'
  'PASS Markdown opt-in, opt-out, silent, reinstall, restoration, uninstall, ownership'
} finally {
  if ($id -match '^Inkstone-Markdown-Test-[a-f0-9-]{36}$' -and $root -eq "HKCU:\Software\$id" -and (Test-Path -LiteralPath $root)) {
    Remove-Item -LiteralPath $root -Recurse -Force
  }
  foreach ($file in 'choice.exe','markdown.nsh','test.nsi') {
    if (Test-Path -LiteralPath "$fixture\$file") { Remove-Item -LiteralPath "$fixture\$file" }
  }
  [IO.Directory]::Delete($fixture)
}
