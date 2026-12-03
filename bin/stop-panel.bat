@echo off
setlocal
cd /d "%~dp0.."

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] node not found. Install Node.js and add it to PATH.
  pause
  exit /b 1
)

echo Stopping panel relay...
node "%~dp0relay.mjs" --stop

echo Stopping local LLM / ComfyUI (ports 8080 and 8188)...
powershell -NoProfile -Command "foreach ($p in 8080,8188) { $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue; foreach ($x in $c) { try { Stop-Process -Id $x.OwningProcess -Force -ErrorAction Stop; Write-Host ('  stopped pid ' + $x.OwningProcess + ' on port ' + $p) } catch { } } }"

echo Done.
timeout /t 2 >nul
exit /b 0