; Native DWM dark title bar & updater guard hooks for HGhubX Windows installer/uninstaller.
; Included near the top of src-tauri/nsis/installer.nsi before MUI2 pages.

!define MUI_CUSTOMFUNCTION_GUIINIT HGhubXOnGuiInit
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.HGhubXOnGuiInit

; Follow the Windows 10/11 system dark theme for the window title bar using built-in dwmapi.
!macro HGHUBX_APPLY_DWM_THEME
  ClearErrors
  ReadRegDWORD $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Themes\Personalize" "AppsUseLightTheme"
  ${IfNot} ${Errors}
    ${If} $0 = 0
      System::Call "dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 20, *i 1, i 4) i .r1"
      ${If} $1 != 0
        System::Call "dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 19, *i 1, i 4)"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

Function HGhubXOnGuiInit
  !insertmacro HGHUBX_APPLY_DWM_THEME
FunctionEnd

Function un.HGhubXOnGuiInit
  !insertmacro HGHUBX_APPLY_DWM_THEME
FunctionEnd

; Tauri's passive /UPDATE mode skips its maintenance-page downgrade choice.
; Check the actual registered version immediately before it copies any files.
; Manual installs and the portable executable continue down their old paths.
Var HGhubXInstalledVersion
Var HGhubXUpdateOrder

!macro NSIS_HOOK_PREINSTALL
  ${If} $UpdateMode = 1
    ReadRegStr $HGhubXInstalledVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
    StrCpy $HGhubXUpdateOrder 0
    ${If} $HGhubXInstalledVersion != ""
      nsis_tauri_utils::SemverCompare "${VERSION}" $HGhubXInstalledVersion
      Pop $HGhubXUpdateOrder
    ${EndIf}
    ${If} $HGhubXUpdateOrder != 1
      MessageBox MB_ICONSTOP|MB_OK "$(hgUpdateVersionChanged)" /SD IDOK
      SetErrorLevel 1
      Quit
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Register HGhubX as an optional "Open with" candidate for .json files without
  ; replacing the user's default .json editor ProgID.
  WriteRegStr SHCTX "Software\Classes\.json\OpenWithProgids" "HGhubX.Source" ""
  !insertmacro UPDATEFILEASSOC
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue SHCTX "Software\Classes\.json\OpenWithProgids" "HGhubX.Source"
  !insertmacro UPDATEFILEASSOC
!macroend
