; SPDX-License-Identifier: MIT
; Tauri registers all Markdown extensions under the same file class.
; Use the document icon embedded by build.rs instead of the shortcut icon.
!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "Software\Classes\Markdown 文稿\DefaultIcon" "" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\",-32514'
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
