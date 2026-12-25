!define READER_NAME "Ygdria Reader"
!define READER_ID "com.ygdria.reader"
!define READER_PROGID "Ygdria.Reader.Markdown"
!define READER_EXE "YgdriaReader.exe"
!define APP_PATHS_KEY "Software\Microsoft\Windows\CurrentVersion\App Paths"

!macro addReaderLink folder
  CreateShortCut "${folder}\${READER_NAME}.lnk" "$INSTDIR\${READER_EXE}" "" "$INSTDIR\${READER_EXE}" 0
  WinShell::SetLnkAUMI "${folder}\${READER_NAME}.lnk" "${READER_ID}"
!macroend

!macro customInstall
  ; Remove the two links created by previous installers.
  Delete "$INSTDIR\Ygdria.lnk"
  Delete "$INSTDIR\${READER_NAME}.lnk"
  WriteRegStr SHELL_CONTEXT "${APP_PATHS_KEY}\${APP_EXECUTABLE_FILENAME}" "" "$appExe"
  WriteRegStr SHELL_CONTEXT "${APP_PATHS_KEY}\${READER_EXE}" "" "$INSTDIR\${READER_EXE}"
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    !insertmacro addReaderLink "$SMPROGRAMS"
  !endif
  !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
    ${ifNot} ${isNoDesktopShortcut}
      !insertmacro addReaderLink "$DESKTOP"
    ${endIf}
  !endif

  ; Register an Open With choice without replacing the user's default editor.
  WriteRegStr SHELL_CONTEXT "Software\Classes\${READER_PROGID}" "" "Markdown"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${READER_PROGID}\Application" "ApplicationName" "${READER_NAME}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${READER_PROGID}" "AppUserModelID" "${READER_ID}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${READER_PROGID}\DefaultIcon" "" '"$INSTDIR\${READER_EXE}",0'
  WriteRegStr SHELL_CONTEXT "Software\Classes\${READER_PROGID}\shell\open\command" "" '"$INSTDIR\${READER_EXE}" "%1"'
  WriteRegNone SHELL_CONTEXT "Software\Classes\.md\OpenWithProgids" "${READER_PROGID}"
  WriteRegNone SHELL_CONTEXT "Software\Classes\.markdown\OpenWithProgids" "${READER_PROGID}"
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  DeleteRegKey SHELL_CONTEXT "${APP_PATHS_KEY}\${APP_EXECUTABLE_FILENAME}"
  DeleteRegKey SHELL_CONTEXT "${APP_PATHS_KEY}\${READER_EXE}"
  Delete "$SMPROGRAMS\${READER_NAME}.lnk"
  Delete "$DESKTOP\${READER_NAME}.lnk"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.md\OpenWithProgids" "${READER_PROGID}"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.markdown\OpenWithProgids" "${READER_PROGID}"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\${READER_PROGID}"
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend
