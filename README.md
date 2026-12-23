# PMP 刷题工坊

本地 **PDF 题目 + 图片答案** 解析入库工具，支持两种使用模式：

1. **GitHub Pages 外网手机版**：无需服务器，打开即刷，按**用户 ID** 隔离各自的错题本、收藏、笔记与模考记录（保存在各自浏览器本地），并支持**进度同步码**导入导出实现跨设备同步。
2. **本地完整版（Flask + SQLite + RapidOCR + DeepSeek）**：导入新试卷、提取图表/矢量图、离线 OCR 核对答案、调用 DeepSeek 一键生成 PMP 解析（生成后缓存在本地，导出静态版即可分享给朋友查看）。

## 外网手机版访问

- 在线地址：`https://1Myles981.github.io/pmp-quiz-studio/`
- 专属用户 ID 链接示例：`https://1Myles981.github.io/pmp-quiz-studio/?u=alice`
  - 发给朋友时让他们在右上角点击用户 ID 切换成自己的昵称，或直接打开带 `?u=昵称` 的链接。
  - 每个 ID 的错题本、收藏、笔记、模考成绩完全独立，不会相互覆盖。
  - 换手机/电脑时点击右上角用户 ID → 「生成并复制同步码」，在新设备粘贴导入即可。

## 本地完整版启动

1. 使用专用 Conda 环境 `pmp-quiz`（Python 3.12）：
   ```powershell
   conda create -y -n pmp-quiz python=3.12
   D:\Anaconda\envs\pmp-quiz\Scripts\pip.exe install -r requirements.txt
   ```
2. （可选）配置 DeepSeek API Key：
   ```powershell
   [Environment]::SetEnvironmentVariable("DEEPSEEK_API_KEY", "sk-你的密钥", "User")
   ```
3. 双击 `start.bat`，浏览器打开 `http://127.0.0.1:5050`。

## 更新题库并同步到 GitHub Pages

在本地版导入新试卷（以及按需批量生成 DeepSeek AI 解析）后，双击运行 **`publish_github.bat`**：
- 自动运行 `scripts/export_static.py` 导出脱敏题库与配图到 `docs/`（**不会**导出 `data/quiz.db`、个人做题记录、笔记或任何 API Key）。
- 自动提交并推送到 GitHub，GitHub Pages 会自动更新。

## 隐私与安全边界

- `.gitignore` 已忽略 `data/quiz.db`、`data/media/` 和 `.env`。
- 公开仓库仅包含应用代码与导出的公开题库/预生成解析；你的个人刷题记录与 `DEEPSEEK_API_KEY` 永远只留在本机。
