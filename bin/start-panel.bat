@echo off
setlocal EnableExtensions
cd /d "%~dp0.."

rem --- route dispatch: nothing / --open / --stop -------------------------
if "%~1"=="--stop" goto stop
if "%~1"=="" goto launch
if "%~1"=="--open" goto openonly
echo Unknown option: %~1
exit /b 2

rem --- launch: start the relay in its own window, log to data\relay.out.log -
:launch
node "%~dp0relay.mjs" --status >nul 2>&1
if not errorlevel 1 goto openonly

echo ==============================================================
echo   gpu-swap-image local image panel starting...
echo   panel : http://127.0.0.1:8099/api/gpu-swap-image/page
echo   stop  : bin\stop-panel.bat
echo ==============================================================
start "gpu-swap-relay" /min /d "%~dp0.." cmd /c "node bin\relay.mjs >> data\relay.out.log 2>&1"
timeout /t 4 >nul

:openonly
start "" "http://127.0.0.1:8099/api/gpu-swap-image/page"
exit /b 0

rem --- stop: relay first, then the local services -------------------------
:stop
echo Stopping panel relay...
node "%~dp0relay.mjs" --stop
echo Stopping local LLM / ComfyUI (ports 8080 and 8188)...
powershell -NoProfile -Command "foreach ($p in 8080,8188) { $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue; foreach ($x in $c) { try { Stop-Process -Id $x.OwningProcess -Force -ErrorAction Stop; Write-Host ('  stopped pid ' + $x.OwningProcess + ' on port ' + $p) } catch { } } }"
timeout /t 2 >nul
exit /b 0