@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "D:\Anaconda\envs\pmp-quiz\python.exe" (
    echo 未找到 D:\Anaconda\envs\pmp-quiz\python.exe，请检查 pmp-quiz 环境。
    pause
    exit /b 1
)
echo 正在导出最新公开题库到 docs\（不包含个人做题记录与 API Key）...
"D:\Anaconda\envs\pmp-quiz\python.exe" scripts\export_static.py
if errorlevel 1 (
    echo 导出失败，请检查上方错误信息。
    pause
    exit /b 1
)
git add docs
if errorlevel 1 (
    echo git add 失败，请确认当前目录是 Git 仓库。
    pause
    exit /b 1
)
git diff --cached --quiet
if not errorlevel 1 (
    echo 题库无新增变化，无需推送。
    pause
    exit /b 0
)
git commit -m "Update question bank for GitHub Pages"
if errorlevel 1 (
    echo git commit 失败，请检查上方错误信息。
    pause
    exit /b 1
)
git push origin main
if errorlevel 1 (
    echo git push 失败，请检查网络或 GitHub 登录状态。
    pause
    exit /b 1
)
echo 已成功推送到 GitHub，GitHub Pages 通常会在 1 分钟内自动更新。
pause
