@echo off
rem Lean install: .\setup.cmd
rem Verify only:  .\setup.cmd -NoStart
rem Opt-in CLIs:   .\setup.cmd -NoStart -WithClis
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup.ps1" %*
exit /b %ERRORLEVEL%
