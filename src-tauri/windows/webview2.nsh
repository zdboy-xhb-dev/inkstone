; SPDX-License-Identifier: MIT
!include "${__FILEDIR__}\markdown.nsh"
; Keep the product ID and executable stable for upgrades. Only the shell label
; is bilingual so Windows Search can find the reader under either name.
!define INKSTONE_LINK "墨页 Inkstone.lnk"
Var InkstoneInstalledExe

; Only touch links that target this installation, never another app's link.
!macro InkstoneRemoveOwned path exe
  !insertmacro IsShortcutTarget "${path}" "${exe}"
  Pop $0
  ${If} $0 = 1
    Delete "${path}"
  ${EndIf}
!macroend

!macro InkstoneInstallLink folder
  !insertmacro IsShortcutTarget "${folder}\${INKSTONE_LINK}" "$InkstoneInstalledExe"
  Pop $0
  ${If} $0 = 1
  ${OrIfNot} ${FileExists} "${folder}\${INKSTONE_LINK}"
    ClearErrors
    CreateShortcut "${folder}\${INKSTONE_LINK}" "$InkstoneInstalledExe" "" "$InkstoneInstalledExe" 0 SW_SHOWNORMAL "" "墨页 Inkstone"
    ${IfNot} ${Errors}
      !insertmacro SetLnkAppUserModelId "${folder}\${INKSTONE_LINK}"
      !insertmacro InkstoneRemoveOwned "${folder}\${PRODUCTNAME}.lnk" "$InkstoneInstalledExe"
    ${EndIf}
  ${EndIf}
!macroend

; Tauri creates the optional interactive desktop link on the finish page,
; after POSTINSTALL. Rename that link only if the user chose to create it.
Function .onGUIEnd
  ${If} $InkstoneInstalledExe != ""
    !insertmacro IsShortcutTarget "$DESKTOP\Inkstone.lnk" "$InkstoneInstalledExe"
    Pop $0
    ${If} $0 = 1
      ${If} ${FileExists} "$DESKTOP\${INKSTONE_LINK}"
        !insertmacro IsShortcutTarget "$DESKTOP\${INKSTONE_LINK}" "$InkstoneInstalledExe"
        Pop $0
        ${If} $0 = 1
          Delete "$DESKTOP\Inkstone.lnk"
        ${EndIf}
      ${Else}
        Rename "$DESKTOP\Inkstone.lnk" "$DESKTOP\${INKSTONE_LINK}"
      ${EndIf}
    ${EndIf}
  ${EndIf}
FunctionEnd

!macro NSIS_HOOK_POSTINSTALL
  ; Keep the registered uninstall.exe and provide the same uninstaller by
  ; its Chinese name for users browsing the installation directory.
  WriteUninstaller "$INSTDIR\卸载墨页.exe"
  !insertmacro InkstoneApplyGroup "md" "${INKSTONE_MD_CLASS}" $InkstoneMdChoice
  !insertmacro InkstoneApplyGroup "txt" "${INKSTONE_TXT_CLASS}" $InkstoneTxtChoice
  ${If} $NoShortcutMode != 1
    StrCpy $InkstoneInstalledExe "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro InkstoneInstallLink "$SMPROGRAMS"
    ${If} $UpdateMode = 1
    ${OrIf} $PassiveMode = 1
    ${OrIf} ${Silent}
      !insertmacro InkstoneInstallLink "$DESKTOP"
    ${EndIf}
    ClearErrors
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Delete "$INSTDIR\卸载墨页.exe"
  ; The template first attempts removal before this hook. Only remove if empty.
  RMDir "$INSTDIR"
  ${If} $UpdateMode != 1
    !insertmacro InkstoneRemoveGroup "md" "${INKSTONE_MD_CLASS}"
    !insertmacro InkstoneRemoveGroup "txt" "${INKSTONE_TXT_CLASS}"
    !insertmacro InkstoneRemoveOwned "$SMPROGRAMS\${INKSTONE_LINK}" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro InkstoneRemoveOwned "$DESKTOP\${INKSTONE_LINK}" "$INSTDIR\${MAINBINARYNAME}.exe"
    ClearErrors
  ${EndIf}
!macroend

; Input $R0, output $R1. Accept four decimal version fields, not all zero.
; https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution#detect-if-a-webview2-runtime-is-already-installed
Function InkstoneCheckWebView2PV
  StrCpy $R1 0
  StrCpy $R2 0 ; separators
  StrCpy $R3 0 ; digits in this field
  StrCpy $R4 0 ; field value
  StrCpy $R5 0 ; seen a nonzero digit
  next_digit:
    StrCpy $R6 $R0 1
    StrCpy $R0 $R0 "" 1
    StrCmp $R6 "" end_field
    StrCmp $R6 "." end_field
    ; A single decimal digit round-trips through integer conversion.
    IntOp $R7 $R6 + 0
    StrCmpS $R6 $R7 0 invalid
    IntOp $R3 $R3 + 1
    IntCmp $R3 5 0 0 invalid
    IntOp $R4 $R4 * 10
    IntOp $R4 $R4 + $R7
    IntCmp $R4 65535 0 0 invalid
    StrCmp $R7 0 next_digit
    StrCpy $R5 1
    Goto next_digit
  end_field:
    StrCmp $R3 0 invalid
    StrCmp $R6 "" finish_version
    IntOp $R2 $R2 + 1
    IntCmp $R2 3 0 0 invalid
    StrCpy $R3 0
    StrCpy $R4 0
    Goto next_digit
  finish_version:
    StrCmp $R2 3 0 invalid
    StrCpy $R1 $R5
  invalid:
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  !if "${INSTALLWEBVIEW2MODE}" != "embedBootstrapper"
    !error "Inkstone requires the embedded WebView2 bootstrapper"
  !endif
  ; Tauri CLI 2.12.6 runs Section WebView2 first. $4 holds the first nonempty
  ; machine/user pv. When both were empty Tauri already ran the bootstrapper.
  ${If} $UpdateMode <> 1
  ${AndIf} $4 != ""
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    Push $R6
    Push $R7
    StrCpy $R0 $4
    Call InkstoneCheckWebView2PV
    ${If} $R1 == 0
      ; A broken machine entry can mask a working per-user runtime.
      ReadRegStr $R0 HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
      Call InkstoneCheckWebView2PV
    ${EndIf}
    ${If} $R1 == 0
      InitPluginsDir
      File "/oname=$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe" "${WEBVIEW2BOOTSTRAPPERPATH}"
      DetailPrint "$(installingWebview2)"
      ClearErrors
      ExecWait '"$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe" ${WEBVIEW2INSTALLERARGS} /install' $R0
      ${If} ${Errors}
      ${OrIf} $R0 != 0
        DetailPrint "$(webview2InstallError)"
        Abort "$(webview2AbortError)"
      ${EndIf}
    ${EndIf}
    Pop $R7
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
    ClearErrors
  ${EndIf}
!macroend
