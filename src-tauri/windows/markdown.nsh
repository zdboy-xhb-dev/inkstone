; SPDX-License-Identifier: MIT
; Loaded before Tauri's MUI welcome page. Silent and passive installs never
; show the page and leave the user's associations alone.
!include nsDialogs.nsh
!define INKSTONE_MD_CLASS "Markdown 文稿"
!define INKSTONE_CLASSES "Software\Classes"
!define INKSTONE_TXT_CLASS "纯文本文稿"
Var InkstoneMdChoice
Var InkstoneTxtChoice
Var InkstoneMdBox
Var InkstoneTxtBox

!macro InkstoneChoice ext class choice box y zh en
  ${If} ${choice} == ""
    StrCpy ${choice} 0
    ReadRegStr $R0 HKCU "${INKSTONE_CLASSES}\.${ext}" ""
    ReadRegStr $R1 HKCU "${INKSTONE_CLASSES}\${class}\shell\open\command" ""
    ${If} $R0 == "${class}"
    ${AndIf} $R1 == '$\"$INSTDIR\Inkstone.exe$\" $\"%1$\"'
      StrCpy ${choice} 1
    ${EndIf}
  ${EndIf}
  ${If} $LANGUAGE = 2052
    StrCpy $R0 "${zh}"
  ${Else}
    StrCpy $R0 "${en}"
  ${EndIf}
  ${NSD_CreateCheckbox} 120u ${y} 195u 14u "$R0"
  Pop ${box}
  SetCtlColors ${box} "" "FFFFFF"
  ${NSD_SetState} ${box} ${choice}
  ${NSD_OnClick} ${box} InkstoneAssociationClicked
!macroend

; Tauri includes hooks before MUI_PAGE_WELCOME. Declare the welcome page
; handles here so the callback can resize the existing localized label.
!define /redef MUI_PAGE_UNINSTALLER_PREFIX ""
!insertmacro MUI_WELCOMEPAGE_INTERFACE
!undef MUI_PAGE_UNINSTALLER_PREFIX
!undef MUI_WELCOMEFINISHPAGE_BITMAP

!define MUI_PAGE_CUSTOMFUNCTION_SHOW InkstoneShowAssociations
Function InkstoneShowAssociations
  ; MUI's body label extends from 45u to 175u and clips the first checkbox.
  ; Reserve the last two rows in dialog units, respecting the current font/DPI.
  Push $0
  Push $1
  Push $2
  System::Call '*(i 0, i 0, i 195, i 104) p.r0'
  System::Call 'user32::MapDialogRect(p $mui.WelcomePage, p r0)'
  System::Call '*$0(i, i, i.r1, i.r2)'
  System::Free $0
  ; SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE
  System::Call 'user32::SetWindowPos(p $mui.WelcomePage.Text, p 0, i 0, i 0, i r1, i r2, i 0x16)'
  Pop $2
  Pop $1
  Pop $0
  !insertmacro InkstoneChoice "md" "${INKSTONE_MD_CLASS}" $InkstoneMdChoice $InkstoneMdBox 157u "关联 Markdown 文件（.md 等）" "Associate Markdown files (.md, etc.)"
  !insertmacro InkstoneChoice "txt" "${INKSTONE_TXT_CLASS}" $InkstoneTxtChoice $InkstoneTxtBox 175u "关联纯文本文件（.txt）" "Associate plain text files (.txt)"
FunctionEnd

Function InkstoneAssociationClicked
  Pop $0
  ${NSD_GetState} $InkstoneMdBox $InkstoneMdChoice
  ${NSD_GetState} $InkstoneTxtBox $InkstoneTxtChoice
FunctionEnd

; Retain Tauri's previous ProgID and backup value so old installations can
; opt out too. Never edit Explorer's protected UserChoice.
!macro InkstoneExtension ext class action
  ReadRegStr $R0 HKCU "${INKSTONE_CLASSES}\.${ext}" ""
  !if "${action}" == "register"
    ${If} $R0 != "${class}"
      WriteRegStr HKCU "${INKSTONE_CLASSES}\.${ext}" "${class}_backup" "$R0"
      WriteRegStr HKCU "${INKSTONE_CLASSES}\.${ext}" "" "${class}"
    ${EndIf}
    WriteRegStr HKCU "${INKSTONE_CLASSES}\.${ext}\OpenWithProgids" "${class}" ""
  !else
    ${If} $R0 == "${class}"
      ReadRegStr $R1 HKCU "${INKSTONE_CLASSES}\.${ext}" "${class}_backup"
      ; Older installers sometimes backed up their own class on upgrade.
      ${If} $R1 == ""
      ${OrIf} $R1 == "${class}"
        DeleteRegValue HKCU "${INKSTONE_CLASSES}\.${ext}" ""
      ${Else}
        WriteRegStr HKCU "${INKSTONE_CLASSES}\.${ext}" "" "$R1"
      ${EndIf}
    ${EndIf}
    DeleteRegValue HKCU "${INKSTONE_CLASSES}\.${ext}" "${class}_backup"
    DeleteRegValue HKCU "${INKSTONE_CLASSES}\.${ext}\OpenWithProgids" "${class}"
    DeleteRegKey /ifempty HKCU "${INKSTONE_CLASSES}\.${ext}\OpenWithProgids"
    DeleteRegKey /ifempty HKCU "${INKSTONE_CLASSES}\.${ext}"
  !endif
!macroend

!macro InkstoneExtensions group action
  !if "${group}" == "md"
    !insertmacro InkstoneExtension "md" "${INKSTONE_MD_CLASS}" "${action}"
    !insertmacro InkstoneExtension "markdown" "${INKSTONE_MD_CLASS}" "${action}"
    !insertmacro InkstoneExtension "mdown" "${INKSTONE_MD_CLASS}" "${action}"
    !insertmacro InkstoneExtension "mkd" "${INKSTONE_MD_CLASS}" "${action}"
  !else
    !insertmacro InkstoneExtension "txt" "${INKSTONE_TXT_CLASS}" "${action}"
  !endif
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ClearErrors
!macroend

!macro InkstoneRemoveGroup group class
  ReadRegStr $R2 HKCU "${INKSTONE_CLASSES}\${class}\shell\open\command" ""
  ${If} $R2 == '$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\"'
    DeleteRegKey HKCU "${INKSTONE_CLASSES}\${class}"
    !insertmacro InkstoneExtensions "${group}" "remove"
  ${EndIf}
!macroend

!macro InkstoneApplyGroup group class choice
  ${If} ${choice} == "1"
    WriteRegStr HKCU "${INKSTONE_CLASSES}\${class}" "" "${class}"
    WriteRegStr HKCU "${INKSTONE_CLASSES}\${class}\DefaultIcon" "" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\",-32514'
    WriteRegStr HKCU "${INKSTONE_CLASSES}\${class}\shell\open\command" "" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\"'
    !insertmacro InkstoneExtensions "${group}" "register"
  ${ElseIf} ${choice} == "0"
    !insertmacro InkstoneRemoveGroup "${group}" "${class}"
  ${EndIf}
!macroend
