#!/usr/bin/env bash
# 打 Windows x64 一键运行包: bash scripts/build-release.sh [版本号,默认读 package.json]
# 产物在 release-build/funnyCollector-win-x64.zip,用 gh release create 上传。
# 依赖已经在这台机器上 npm install 过(win32-x64 原生二进制 sharp/@roamhq/wrtc 直接拷贝)。
set -euo pipefail
cd "$(dirname "$0")/.."
VER=${1:-$(node -p "require('./package.json').version")}
NODE_VER=$(node -p "process.version")
OUT=release-build
CACHE="$OUT/.cache"
STAGE="$OUT/funnyCollector"
ZIP="$OUT/funnyCollector-win-x64.zip"

echo "==> 校验本地 win32-x64 依赖"
for pkg in ws sharp telegram undici @roamhq/wrtc; do
  if [ ! -d "node_modules/$pkg" ]; then
    echo "缺少 node_modules/$pkg，请先运行 npm install" >&2
    exit 1
  fi
done
if ! find node_modules/@roamhq -name '*.node' -print -quit | grep -q .; then
  echo "未找到 @roamhq/wrtc 原生 .node 模块，请先在 Windows 下运行 npm install" >&2
  exit 1
fi
if ! find node_modules/@img -maxdepth 2 -name '*win32-x64*' -print -quit 2>/dev/null | grep -q .; then
  echo "未找到 sharp 的 win32-x64 原生模块，请先在 Windows 下运行 npm install" >&2
  exit 1
fi

rm -rf "$STAGE"
mkdir -p "$STAGE/scripts" "$STAGE/config" "$CACHE"

NODE_ZIP="$CACHE/node-${NODE_VER}-win-x64.zip"
if [ ! -s "$NODE_ZIP" ]; then
  echo "==> 下载 Node.js $NODE_VER win-x64"
  curl -fsSL -o "$NODE_ZIP" "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-win-x64.zip"
else
  echo "==> 复用缓存的 Node.js $NODE_VER win-x64"
fi

WIN_TAR="/c/Windows/System32/tar.exe"
rm -rf "$OUT/node-extract"
mkdir -p "$OUT/node-extract"
if [ -x "$WIN_TAR" ]; then
  "$WIN_TAR" -xf "$NODE_ZIP" -C "$OUT/node-extract"
elif command -v unzip >/dev/null 2>&1; then
  unzip -q "$NODE_ZIP" -d "$OUT/node-extract"
else
  echo "缺少 tar.exe 或 unzip，无法解压 Node.js 运行时" >&2
  exit 1
fi
cp "$OUT/node-extract/node-${NODE_VER}-win-x64/node.exe" "$STAGE/"
rm -rf "$OUT/node-extract"

echo "==> 拷贝运行时文件（白名单，排除本机配置/密钥/运维部署脚本）"
cp -r src web package.json README.md "$STAGE/"
cp config/collector.example.json "$STAGE/config/"
cp scripts/install-task.ps1 scripts/install-peer-task.ps1 scripts/tg-login.js "$STAGE/scripts/"
cp -r scripts/lib "$STAGE/scripts/"
cp -r node_modules "$STAGE/"

echo "==> 生成 Windows 启动/停止批处理（CRLF）"
node -e '
const { writeFileSync } = require("node:fs");
const stage = process.argv[1];
const toCrlf = (s) => s.replace(/\r?\n/g, "\r\n");

writeFileSync(stage + "/启动管理面板.bat", toCrlf(`@echo off
chcp 65001 >nul
title 乐子收集器 · 管理面板
cd /d "%~dp0"
if not exist "%~dp0data" mkdir "%~dp0data"
curl --noproxy "*" -s -m 2 http://127.0.0.1:8877/api/status >nul 2>&1
if %errorlevel%==0 goto open
echo 正在启动管理面板...
start "funnyCollector-manager" /min cmd /c ""%~dp0node.exe" "%~dp0src\\manager\\index.js" >> "%~dp0data\\manager.log" 2>&1"
set /a tries=0
:wait
curl --noproxy "*" -s -m 2 http://127.0.0.1:8877/api/status >nul 2>&1
if %errorlevel%==0 goto open
set /a tries+=1
if %tries% gtr 20 goto fail
timeout /t 1 /nobreak >nul
goto wait
:open
start "" "http://127.0.0.1:8877/"
echo 管理面板已打开。这个窗口可以关掉,面板在后台继续跑。
timeout /t 4 >nul
exit /b 0
:fail
echo 启动失败:管理面板 20 秒内没有响应。
if exist "%~dp0data\\manager.log" (
  echo --- 最近日志 data\\manager.log ---
  type "%~dp0data\\manager.log"
)
echo 手动排查:在这个目录打开终端运行  node.exe src\\manager\\index.js  查看报错。
pause
exit /b 1
`));

writeFileSync(stage + "/停止管理面板.bat", toCrlf(`@echo off
chcp 65001 >nul
title 乐子收集器 · 停止管理面板
curl --noproxy "*" -sf -m 3 -X POST http://127.0.0.1:8877/api/shutdown >nul 2>&1
if %errorlevel%==0 (
  echo 管理面板已优雅停止。
) else (
  echo 管理面板未在运行，或停止请求失败。
)
timeout /t 2 >nul
exit /b 0
`));
' "$STAGE"

echo "==> 打包 ZIP（UTF-8 文件名标记）"
rm -f "$ZIP"
if command -v powershell.exe >/dev/null 2>&1; then
  powershell.exe -NoProfile -Command "
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    \$src = (Resolve-Path '$STAGE').Path
    \$dst = Join-Path (Resolve-Path '$OUT').Path 'funnyCollector-win-x64.zip'
    [System.IO.Compression.ZipFile]::CreateFromDirectory(\$src, \$dst, [System.IO.Compression.CompressionLevel]::Optimal, \$true, [System.Text.Encoding]::UTF8)
  "
elif [ -x "$WIN_TAR" ]; then
  (cd "$OUT" && "$WIN_TAR" -a -cf funnyCollector-win-x64.zip funnyCollector)
elif command -v zip >/dev/null 2>&1; then
  (cd "$OUT" && zip -rq funnyCollector-win-x64.zip funnyCollector)
else
  echo "缺少打包工具" >&2
  exit 1
fi

if command -v unzip >/dev/null 2>&1; then
  unzip -tq "$ZIP"
fi
echo "完成: $ZIP ($(du -m "$ZIP" | cut -f1) MB)"
echo "上传: gh release create v$VER $ZIP --repo Type3limit/funnyCollector"
