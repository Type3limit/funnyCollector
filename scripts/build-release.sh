#!/usr/bin/env bash
# 打 Windows x64 一键运行包:bash scripts/build-release.sh [版本号,默认读 package.json]
# 产物在 release-build/funnyCollector-win-x64.zip,用 gh release create 上传。
# 依赖已经在这台机器上 npm install 过(win32-x64 原生二进制 sharp/@roamhq/wrtc 直接拷贝)。
set -euo pipefail
cd "$(dirname "$0")/.."
VER=${1:-$(node -p "require('./package.json').version")}
NODE_VER=$(node -p "process.version")
OUT=release-build
rm -rf "$OUT"
mkdir -p "$OUT/funnyCollector"

echo "==> 下载 Node.js $NODE_VER win-x64"
curl -sL -o "$OUT/node-dist.zip" "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-win-x64.zip"
unzip -q "$OUT/node-dist.zip" -d "$OUT/node-extract"
cp "$OUT/node-extract/node-${NODE_VER}-win-x64/node.exe" "$OUT/funnyCollector/"
rm -rf "$OUT/node-dist.zip" "$OUT/node-extract"

echo "==> 拷贝应用"
for p in src web scripts config package.json README.md; do cp -r "$p" "$OUT/funnyCollector/"; done
rm -f "$OUT/funnyCollector/config/collector.json"
cp -r node_modules "$OUT/funnyCollector/"

cat > "$OUT/funnyCollector/启动管理面板.bat" <<'EOF'
@echo off
chcp 65001 >nul
title 乐子收集器 · 管理面板
cd /d "%~dp0"
curl -s -m 2 http://127.0.0.1:8877/api/status >nul 2>&1
if %errorlevel%==0 goto open
echo 正在启动管理面板...
start "funnyCollector-manager" /min "%~dp0node.exe" "%~dp0src\manager\index.js"
set /a tries=0
:wait
curl -s -m 2 http://127.0.0.1:8877/api/status >nul 2>&1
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
echo 手动排查:在这个目录打开终端跑  node.exe src\manager\index.js 看报错。
pause
exit /b 1
EOF

echo "==> 打包"
cd "$OUT"
rm -f funnyCollector-win-x64.zip
tar -a -cf funnyCollector-win-x64.zip funnyCollector
echo "完成: $OUT/funnyCollector-win-x64.zip ($(du -m funnyCollector-win-x64.zip | cut -f1) MB)"
echo "上传: gh release create v$VER release-build/funnyCollector-win-x64.zip --repo Type3limit/funnyCollector"
