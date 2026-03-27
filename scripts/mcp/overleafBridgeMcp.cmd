@echo off
setlocal

set "SCRIPT_DIR=%~dp0"
set "SERVER_JS=%SCRIPT_DIR%..\..\out\mcp\overleafBridgeMcp.js"
set "NODE_EXE="

if exist "C:\PROGRA~2\Nodist\bin\node.exe" (
    set "NODE_EXE=C:\PROGRA~2\Nodist\bin\node.exe"
    goto run
)

if exist "C:\PROGRA~1\nodejs\node.exe" (
    set "NODE_EXE=C:\PROGRA~1\nodejs\node.exe"
    goto run
)

if exist "%ProgramFiles(x86)%\Nodist\bin\node.exe" (
    set "NODE_EXE=%ProgramFiles(x86)%\Nodist\bin\node.exe"
    goto run
)

if exist "%ProgramFiles%\nodejs\node.exe" (
    set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
    goto run
)

for /f "delims=" %%I in ('where node 2^>nul') do (
    set "NODE_EXE=%%I"
    goto run
)

echo Failed to locate node.exe 1>&2
exit /b 9009

:run
"%NODE_EXE%" "%SERVER_JS%" %*
