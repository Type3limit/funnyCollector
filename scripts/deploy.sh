#!/usr/bin/env bash
# 把服务端代码同步到 nasbridge.online 并重启服务：bash scripts/deploy.sh
# 一次性的服务器准备（Node 24、.env、systemd、nginx）见 README「部署」。
set -euo pipefail
HOST=${DEPLOY_HOST:-ubuntu@139.155.152.91}
KEY=${DEPLOY_KEY:-$HOME/.ssh/nasbridge.pem}
APP=/home/ubuntu/funny-collector
cd "$(dirname "$0")/.."
ssh_() { ssh -i "$KEY" -o BatchMode=yes -o ConnectTimeout=15 "$HOST" "$@"; }

tar -czf - package.json src/shared src/server web \
  | ssh_ "mkdir -p $APP && cd $APP && rm -rf src/shared src/server web && tar -xzf -"
ssh_ "sudo systemctl restart funny-collector && sleep 2 && systemctl is-active funny-collector"
