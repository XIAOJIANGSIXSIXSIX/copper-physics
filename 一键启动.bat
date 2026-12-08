@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul 2>&1

REM ============================================================
REM  Copper Physics - PCB Copper Electrical Analysis
REM
REM  Usage:
REM    start.bat                        interactive menu
REM    start.bat analyze <file>         diagnostics
REM    start.bat ir <file> <net> <amp>  IR drop
REM    start.bat ir-multi <file> <net> <amp>
REM    start.bat density <file> <net> <amp>
REM    start.bat budget <file>          current budget
REM    start.bat info <file>            board stats
REM    start.bat test                   run all tests
REM ============================================================

cd /d "%~dp0"

set "NODE="
set "NPM="
if exist "C:\Users\32745\.workbuddy\binaries\node\versions\22.23.4-6\node.exe" (
    set "NODE=C:\Users\32745\.workbuddy\binaries\node\versions\22.23.4-6\node.exe"
    set "NPM=C:\Users\32745\.workbuddy\binaries\node\versions\22.23.4-6\npm.cmd"
)
if not defined NODE (
    where node >nul 2>&1
    if not errorlevel 1 (
        set "NODE=node"
        set "NPM=npm"
    )
)
if not defined NODE (
    echo [ERROR] Node.js not found. Install Node.js 20.17+ from https://nodejs.org/
    pause
    exit /b 1
)

if not exist "build\cli.mjs" (
    echo [BUILD] First run, building CLI...
    call "!NPM!" run build:cli
    if errorlevel 1 (
        echo [ERROR] Build failed.
        pause
        exit /b 1
    )
)

set "CMD=%~1"
set "TARGET=%~2"
set "NET=%~3"
set "CUR=%~4"

if not defined CMD goto menu
goto dispatch

:menu
echo.
echo ============================================================
echo   Copper Physics - PCB Copper Electrical Analysis
echo ============================================================
echo.
echo   Drag a .eprj3 project folder or .epcb2 file here.
echo.
echo     1  Diagnostics (decap / pour / layer / fragmentation)
echo     2  IR Drop (single layer)
echo     3  IR Drop (all layers in parallel)
echo     4  Current density + hotspots
echo     5  Current budget (auto-extract from part properties)
echo     6  Board statistics
echo     7  Run all tests
echo     q  Quit
echo.
set "TARGET="
set /p "TARGET=Drag file here or type a number: "
if not defined TARGET goto menu
if /i "!TARGET!"=="q" exit /b 0
if /i "!TARGET!"=="7" goto runtest

echo !TARGET!| findstr /r "^[1-6]$" >nul 2>&1
if not errorlevel 1 (
    set "CHOICE=!TARGET!"
    set "TARGET="
    set /p "TARGET=Path to .eprj3 or .epcb2: "
    goto runchoice
)

set "CHOICE="
echo.
echo   What to do?
echo     1 Diagnostics   2 IR Drop   3 All layers
echo     4 Density       5 Budget    6 Statistics
set /p "CHOICE=Number: "
goto runchoice

:runchoice
if not defined TARGET goto menu
if "!CHOICE!"=="1" goto analyze
if "!CHOICE!"=="2" goto ir
if "!CHOICE!"=="3" goto irmulti
if "!CHOICE!"=="4" goto density
if "!CHOICE!"=="5" goto budget
if "!CHOICE!"=="6" goto info
goto menu

:dispatch
if /i "%CMD%"=="analyze" goto analyze
if /i "%CMD%"=="ir" goto ir
if /i "%CMD%"=="ir-multi" goto irmulti
if /i "%CMD%"=="density" goto density
if /i "%CMD%"=="budget" goto budget
if /i "%CMD%"=="info" goto info
if /i "%CMD%"=="test" goto runtest
echo Unknown command: %CMD%
goto menu

:needtarget
if not defined TARGET (
    set /p "TARGET=Path to .eprj3 or .epcb2: "
)
if not defined TARGET (
    echo [ERROR] No input file.
    pause
    exit /b 1
)
exit /b 0

:analyze
call :needtarget
"!NODE!" build\cli.mjs analyze "!TARGET!"
echo.
echo Exit code: !errorlevel!
pause
exit /b 0

:ir
call :needtarget
if not defined NET set /p "NET=Power net name: "
if not defined CUR set /p "CUR=Current in amps: "
"!NODE!" build\cli.mjs ir "!TARGET!" -n "!NET!" -i "!CUR!"
echo.
pause
exit /b 0

:irmulti
call :needtarget
if not defined NET set /p "NET=Power net name: "
if not defined CUR set /p "CUR=Current in amps: "
"!NODE!" build\cli.mjs ir-multi "!TARGET!" -n "!NET!" -i "!CUR!"
echo.
pause
exit /b 0

:density
call :needtarget
if not defined NET set /p "NET=Power net name: "
if not defined CUR set /p "CUR=Current in amps: "
"!NODE!" build\cli.mjs density "!TARGET!" -n "!NET!" -i "!CUR!"
echo.
pause
exit /b 0

:budget
call :needtarget
"!NODE!" build\cli.mjs budget "!TARGET!"
echo.
pause
exit /b 0

:info
call :needtarget
"!NODE!" build\cli.mjs info "!TARGET!"
echo.
pause
exit /b 0

:runtest
echo.
echo Running all tests...
echo.
call "!NPM!" test
echo.
pause
exit /b 0
