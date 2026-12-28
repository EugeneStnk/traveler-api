@echo off
rem Usage: run.bat smoke | load | stress | spike | endurance
cd /d "%~dp0"
if "%~1"=="" (set "TEST=smoke") else (set "TEST=%~1")
set "K6_WEB_DASHBOARD=true"
set "K6_WEB_DASHBOARD_EXPORT=reports\%TEST%-report.html"
if "%TEST%"=="smoke" set "K6_WEB_DASHBOARD_PERIOD=1s"
if "%TEST%"=="spike" set "K6_WEB_DASHBOARD_PERIOD=2s"
k6 run "tests\%TEST%-test.js"
