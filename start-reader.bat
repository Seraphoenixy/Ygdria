@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
title Ygdria Reader
set "ELECTRON_RUN_AS_NODE="

if not exist "node_modules\" (
  echo [Ygdria Reader] Missing dependencies. Run "corepack pnpm install" in the project root.
  pause
  exit /b 1
)

call corepack pnpm dev:reader %*
set "result=%errorlevel%"
if not "%result%"=="0" (
  echo [Ygdria Reader] Startup or execution failed with exit code %result%.
  pause
)
exit /b %result%
