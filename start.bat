@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "D:\Anaconda\envs\pmp-quiz\python.exe" (
    echo 未找到 D:\Anaconda\envs\pmp-quiz\python.exe，请检查 pmp-quiz 环境。
    pause
    exit /b 1
)
"D:\Anaconda\envs\pmp-quiz\python.exe" app.py
pause
