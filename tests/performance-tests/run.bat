@echo off
rem Usage: run.bat smoke | load | stress | spike | endurance | isolation [label]
rem The label is added to report names: "run.bat load cache" -> load-cache-summary.txt
cd /d "%~dp0"
if "%~1"=="" (set "TEST=smoke") else (set "TEST=%~1")
if "%~2"=="" (set "RESULT=%TEST%") else (set "RESULT=%TEST%-%~2")
set "K6_WEB_DASHBOARD=true"
set "K6_WEB_DASHBOARD_EXPORT=reports\%RESULT%-report.html"
if "%TEST%"=="smoke" set "K6_WEB_DASHBOARD_PERIOD=1s"
if "%TEST%"=="spike" set "K6_WEB_DASHBOARD_PERIOD=2s"
curl -s http://127.0.0.1:4567/health
echo.
k6 run "tests\%TEST%-test.js"
curl -s -o "reports\%RESULT%-health.json" http://127.0.0.1:4567/health
type "reports\%RESULT%-health.json"
echo.
