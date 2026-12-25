# Windows PowerShell 5.1. Exercise the packaged launcher with an isolated argument recorder.
$ErrorActionPreference = "Stop"
# @case reader-package REQ-213
$unpacked = Join-Path $PSScriptRoot "..\dist\win-unpacked"
$reader = Get-Item -LiteralPath (Join-Path $unpacked "YgdriaReader.exe")
$notebook = Get-Item -LiteralPath (Join-Path $unpacked "Ygdria.exe")
if ($reader.VersionInfo.ProductName -ne "Ygdria Reader" -or
    $reader.VersionInfo.FileDescription -ne "Ygdria Reader" -or
    $notebook.VersionInfo.ProductName -ne "Ygdria") {
  throw "Unexpected executable metadata"
}
if (Get-ChildItem -LiteralPath $unpacked -Filter "*.lnk") {
  throw "Unexpected shortcuts in win-unpacked"
}

$temp = [IO.Path]::GetTempPath()
$work = New-Item -ItemType Directory -Path (Join-Path $temp ("Reader test " + [guid]::NewGuid()))
try {
  $bin = New-Item -ItemType Directory -Path (Join-Path $work.FullName ("App " + [char]0x4E2D))
  $launcher = Copy-Item -LiteralPath $reader.FullName -Destination $bin.FullName -PassThru
  $options = @{
    FilePath = $launcher.FullName
    WorkingDirectory = $work.FullName
    WindowStyle = "Hidden"
    Wait = $true
    PassThru = $true
  }
  if ((Start-Process @options).ExitCode -ne 2) { throw "Expected ERROR_FILE_NOT_FOUND" }
  Add-Type -OutputAssembly (Join-Path $bin.FullName "Ygdria.exe") -OutputType WindowsApplication -TypeDefinition @'
using System.IO;
class Recorder {
  static void Main(string[] args) { File.WriteAllLines("args.txt", args); }
}
'@
  $record = Join-Path $work.FullName "args.txt"
  if ((Start-Process @options).ExitCode -ne 0 -or [IO.File]::ReadAllText($record).Trim() -cne "--reader") {
    throw "Unexpected default entry"
  }
  # @case reader-arguments REQ-046 REQ-213
  $file = "docs\" + [char]0x4E2D + " & notes.md"
  $options.ArgumentList = '"' + $file + '" "sample folder\\" README.md'
  $expected = @("--reader", $file, "sample folder\", "README.md")
  if ((Start-Process @options).ExitCode -ne 0 -or
      ([IO.File]::ReadAllLines($record) -join "|") -cne ($expected -join "|")) {
    throw "Reader arguments or working directory changed"
  }
} finally {
  if ($work.Parent.FullName -eq (Get-Item -LiteralPath $temp).FullName.TrimEnd('\') -and
      $work.Name -like "Reader test *") {
    Remove-Item -LiteralPath $work.FullName -Recurse -Force
  }
}
