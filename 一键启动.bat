@echo off
chcp 65001 >nul
setlocal

REM ============================================================
REM  Copper Physics 一键启动
REM
REM  用法：
REM    一键启动.bat            显示菜单
REM    一键启动.bat analyze    直接跑诊断
REM    一键启动.bat ir         跑 IR Drop
REM    一键启动.bat density    跑电流密度
REM    一键启动.bat budget     跑电流预算
REM    一键启动.bat test       跑测试
REM ============================================================

cd /d "%~dp0"

REM 找 Node
set NODE=
if exist "C:\Users\32745\.workbuddy\binaries\node\versions\22.23.4-6\node.exe" (
    set NODE=C:\Users\32745\.workbuddy\binaries\node\versions\22.23.4-6\node.exe
    set NPM=C:\Users\32745\.workbuddy\binaries\node\versions\22.23.4-6\npm.cmd
) else (
    where node >nul 2>nul
    if not errorlevel 1 (
        set NODE=node
        set NPM=npm
    )
)

if "%NODE%"=="" (
    echo [错误] 找不到 Node.js
    echo.
    echo 请安装 Node.js 20.17 或更高版本：https://nodejs.org/
    pause
    exit /b 1
)

REM 检查是否已构建
if not exist "build\cli.mjs" (
    echo [构建] 首次运行，正在构建 CLI...
    call "%NPM%" run build:cli
    if errorlevel 1 (
        echo [错误] 构建失败
        pause
        exit /b 1
    )
)

set CMD=%1
if "%CMD%"=="" goto menu

goto dispatch

:menu
echo.
echo ============================================================
echo   Copper Physics - PCB 铜箔电学分析
echo ============================================================
echo.
echo   请把 .eprj3 工程文件夹或 .epcb2 文件拖到这个窗口，
echo   然后按回车。
echo.
echo   或者直接输入命令：
echo.
echo     1  结构诊断（去耦距离 / 铺铜 / 层冲突 / 网络割裂）
echo     2  IR Drop 压降（只算一层）
echo     3  IR Drop 压降（全层并联）
echo     4  电流密度与热点
echo     5  电流预算（从器件属性自动提取）
echo     6  板级统计
echo     7  跑全部测试
echo     q  退出
echo.
set /p TARGET=请拖入文件或输入数字: 

if "%TARGET%"=="q" exit /b 0
if "%TARGET%"=="Q" exit /b 0
if "%TARGET%"=="7" goto runtest

REM 如果输入是数字，先问路径
echo %TARGET%| findstr /r "^[1-6]$" >nul
if not errorlevel 1 (
    set CHOICE=%TARGET%
    set /p TARGET=请拖入 .eprj3 工程或 .epcb2 文件: 
    goto runchoice
)

REM 否则认为 TARGET 是路径，问要做什么
set CHOICE=
echo.
echo   对 %TARGET% 要做什么？
echo     1  结构诊断   2  IR Drop   3  全层并联
echo     4  电流密度   5  电流预算   6  板级统计
set /p CHOICE=输入数字: 
goto runchoice

:runchoice
REM 去掉可能的引号
set TARGET=%TARGET:"=%

if "%CHOICE%"=="1" goto analyze
if "%CHOICE%"=="2" goto ir
if "%CHOICE%"=="3" goto irmulti
if "%CHOICE%"=="4" goto density
if "%CHOICE%"=="5" goto budget
if "%CHOICE%"=="6" goto info
goto menu

:dispatch
if "%CMD%"=="analyze" goto analyze
if "%CMD%"=="ir" goto ir
if "%CMD%"=="ir-multi" goto irmulti
if "%CMD%"=="density" goto density
if "%CMD%"=="budget" goto budget
if "%CMD%"=="info" goto info
if "%CMD%"=="test" goto runtest
echo 未知命令：%CMD%
goto menu

:analyze
if "%TARGET%"=="" set /p TARGET=请拖入 .eprj3 或 .epcb2 文件: 
set TARGET=%TARGET:"=%
"%NODE%" build\cli.mjs analyze "%TARGET%"
echo.
echo 退出码：%errorlevel%
pause
exit /b 0

:ir
if "%TARGET%"=="" set /p TARGET=请拖入 .eprj3 或 .epcb2 文件: 
set TARGET=%TARGET:"=%
set /p NET=电源网络名（如 3V3）: 
set /p CUR=总电流 A（如 0.5）: 
"%NODE%" build\cli.mjs ir "%TARGET%" -n "%NET%" -i %CUR%
echo.
pause
exit /b 0

:irmulti
if "%TARGET%"=="" set /p TARGET=请拖入 .eprj3 或 .epcb2 文件: 
set TARGET=%TARGET:"=%
set /p NET=电源网络名（如 3V3）: 
set /p CUR=总电流 A（如 0.5）: 
"%NODE%" build\cli.mjs ir-multi "%TARGET%" -n "%NET%" -i %CUR%
echo.
pause
exit /b 0

:density
if "%TARGET%"=="" set /p TARGET=请拖入 .eprj3 或 .epcb2 文件: 
set TARGET=%TARGET:"=%
set /p NET=电源网络名（如 3V3）: 
set /p CUR=总电流 A（如 0.5）: 
"%NODE%" build\cli.mjs density "%TARGET%" -n "%NET%" -i %CUR%
echo.
pause
exit /b 0

:budget
if "%TARGET%"=="" set /p TARGET=请拖入 .eprj3 或 .epcb2 文件: 
set TARGET=%TARGET:"=%
"%NODE%" build\cli.mjs budget "%TARGET%"
echo.
pause
exit /b 0

:info
if "%TARGET%"=="" set /p TARGET=请拖入 .eprj3 或 .epcb2 文件: 
set TARGET=%TARGET:"=%
"%NODE%" build\cli.mjs info "%TARGET%"
echo.
pause
exit /b 0

:runtest
echo.
echo 正在跑全部测试...
echo.
call "%NPM%" test
echo.
pause
exit /b 0
