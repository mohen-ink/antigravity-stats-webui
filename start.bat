@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js ^>= 22.4.0
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [提示] 首次运行，正在安装依赖...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo [错误] 依赖安装失败
    pause
    exit /b 1
  )
)

if not exist "web\dist\index.html" (
  echo [提示] 正在构建前端静态资源...
  call npm run build
  if errorlevel 1 (
    echo [错误] 前端构建失败
    pause
    exit /b 1
  )
)

echo [启动] 正在启动 Antigravity Stats WebUI (127.0.0.1)...
node server\index.js
pause
