#include <windows.h>
#include <strsafe.h>

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR arguments, int) {
  static wchar_t target[32768];
  static wchar_t command[32768];
  const DWORD length = GetModuleFileNameW(nullptr, target, ARRAYSIZE(target));
  if (!length || length == ARRAYSIZE(target)) return GetLastError();

  wchar_t* slash = wcsrchr(target, L'\\');
  if (!slash) return ERROR_BAD_PATHNAME;
  slash[1] = L'\0';
  if (FAILED(StringCchCatW(target, ARRAYSIZE(target), L"Ygdria.exe")))
    return ERROR_FILENAME_EXCED_RANGE;

  // Preserve the original quoting and inherit the caller's working directory.
  if (FAILED(StringCchPrintfW(command, ARRAYSIZE(command), L"\"%s\" --reader %s", target, arguments)))
    return ERROR_FILENAME_EXCED_RANGE;

  STARTUPINFOW startup = {};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION child = {};
  if (!CreateProcessW(target, command, nullptr, nullptr, FALSE, 0, nullptr, nullptr, &startup, &child))
    return GetLastError();

  CloseHandle(child.hThread);
  CloseHandle(child.hProcess);
  return 0;
}
