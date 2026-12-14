; SPDX-License-Identifier: MIT
; Loaded before Tauri's MUI welcome page. Silent and passive installs never
; show the page and leave the user's associations alone.
!include nsDialogs.nsh
!define INKSTONE_MD_CLASS "Markdown 文稿"
!define INKSTONE_CLASSES "Software\Classes"
Var InkstoneMdChoice
Var InkstoneMdBox

!define MUI_PAGE_CUSTOMFUNCTION_SHOW InkstoneShowMarkdownChoice
Function InkstoneShowMarkdownChoice
  ${If} $InkstoneMdChoice == ""
    StrCpy $InkstoneMdChoice 0
    ReadRegStr $R0 HKCU "${INKSTONE_CLASSES}\.md" ""
    ReadRegStr $R1 HKCU "${INKSTONE_CLASSES}\${INKSTONE_MD_CLASS}\shell\open\command" ""
    ${If} $R0 == "${INKSTONE_MD_CLASS}"
    ${AndIf} $R1 == '$\"$INSTDIR\Inkstone.exe$\" $\"%1$\"'
      StrCpy $InkstoneMdChoice 1
    ${EndIf}
  ${EndIf}
  ${If} $LANGUAGE = 2052
    StrCpy $R0 "关联 Markdown 文件（.md 等）"
  ${Else}
    StrCpy $R0 "Associate Markdown files (.md, etc.)"
  ${EndIf}
  ${NSD_CreateCheckbox} 120u 175u 195u 14u "$R0"
  Pop $InkstoneMdBox
  SetCtlColors $InkstoneMdBox "" "FFFFFF"
  ${NSD_SetState} $InkstoneMdBox $InkstoneMdChoice
  ${NSD_OnClick} $InkstoneMdBox InkstoneMarkdownClicked
FunctionEnd

Function InkstoneMarkdownClicked
  Pop $0
  ${NSD_GetState} $InkstoneMdBox $InkstoneMdChoice
FunctionEnd

; Retain Tauri's previous ProgID and backup value so old installations can
; opt out too. Never edit Explorer's protected UserChoice.
!macro InkstoneMarkdownExtension ext action
  ReadRegStr $R0 HKCU "${INKSTONE_CLASSES}\.${ext}" ""
  !if "${action}" == "register"
    ${If} $R0 != "${INKSTONE_MD_CLASS}"
      WriteRegStr HKCU "${INKSTONE_CLASSES}\.${ext}" "${INKSTONE_MD_CLASS}_backup" "$R0"
      WriteRegStr HKCU "${INKSTONE_CLASSES}\.${ext}" "" "${INKSTONE_MD_CLASS}"
    ${EndIf}
    WriteRegStr HKCU "${INKSTONE_CLASSES}\.${ext}\OpenWithProgids" "${INKSTONE_MD_CLASS}" ""
  !else
    ${If} $R0 == "${INKSTONE_MD_CLASS}"
      ReadRegStr $R1 HKCU "${INKSTONE_CLASSES}\.${ext}" "${INKSTONE_MD_CLASS}_backup"
      ; Older installers sometimes backed up their own class on upgrade.
      ${If} $R1 == ""
      ${OrIf} $R1 == "${INKSTONE_MD_CLASS}"
        DeleteRegValue HKCU "${INKSTONE_CLASSES}\.${ext}" ""
      ${Else}
        WriteRegStr HKCU "${INKSTONE_CLASSES}\.${ext}" "" "$R1"
      ${EndIf}
    ${EndIf}
    DeleteRegValue HKCU "${INKSTONE_CLASSES}\.${ext}" "${INKSTONE_MD_CLASS}_backup"
    DeleteRegValue HKCU "${INKSTONE_CLASSES}\.${ext}\OpenWithProgids" "${INKSTONE_MD_CLASS}"
    DeleteRegKey /ifempty HKCU "${INKSTONE_CLASSES}\.${ext}\OpenWithProgids"
    DeleteRegKey /ifempty HKCU "${INKSTONE_CLASSES}\.${ext}"
  !endif
!macroend

!macro InkstoneMarkdownExtensions action
  !insertmacro InkstoneMarkdownExtension "md" "${action}"
  !insertmacro InkstoneMarkdownExtension "markdown" "${action}"
  !insertmacro InkstoneMarkdownExtension "mdown" "${action}"
  !insertmacro InkstoneMarkdownExtension "mkd" "${action}"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ClearErrors
!macroend

!macro InkstoneRemoveMarkdown
  ReadRegStr $R2 HKCU "${INKSTONE_CLASSES}\${INKSTONE_MD_CLASS}\shell\open\command" ""
  ${If} $R2 == '$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\"'
    DeleteRegKey HKCU "${INKSTONE_CLASSES}\${INKSTONE_MD_CLASS}"
    !insertmacro InkstoneMarkdownExtensions "remove"
  ${EndIf}
!macroend

!macro InkstoneApplyMarkdown
  ${If} $InkstoneMdChoice == "1"
    WriteRegStr HKCU "${INKSTONE_CLASSES}\${INKSTONE_MD_CLASS}" "" "${INKSTONE_MD_CLASS}"
    WriteRegStr HKCU "${INKSTONE_CLASSES}\${INKSTONE_MD_CLASS}\DefaultIcon" "" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\",-32514'
    WriteRegStr HKCU "${INKSTONE_CLASSES}\${INKSTONE_MD_CLASS}\shell\open\command" "" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\"'
    !insertmacro InkstoneMarkdownExtensions "register"
  ${ElseIf} $InkstoneMdChoice == "0"
    !insertmacro InkstoneRemoveMarkdown
  ${EndIf}
!macroend
