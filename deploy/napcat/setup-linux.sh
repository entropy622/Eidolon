#!/usr/bin/env bash
set -euo pipefail

echo "=== Eidolon · NapCat Docker (OneBot v11) 一键初始化 ==="

if ! command -v docker >/dev/null 2>&1; then
  echo "[1/4] 正在安装 Docker Engine & Compose..."
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER" || true
else
  echo "[1/4] Docker 已安装，跳过。"
fi

mkdir -p data/qq data/config data/plugins

if [ ! -f .env ]; then
  ONEBOT_TOKEN="$(openssl rand -hex 24)"
  cat > .env <<EOF
NAPCAT_UID=$(id -u)
NAPCAT_GID=$(id -g)
ONEBOT_TOKEN=${ONEBOT_TOKEN}
EOF
  echo "[2/4] 已生成随机 OneBot Access Token 并写入 .env"
else
  # shellcheck disable=SC1091
  source .env
  echo "[2/4] 检测到已有 .env，复用原配置。"
fi

echo "[3/4] 启动 NapCat v4.18.38 容器..."
if docker compose version >/dev/null 2>&1; then
  sudo docker compose up -d
else
  sudo docker-compose up -d
fi

sleep 4
echo ""
echo "=== [4/4] 启动完成！请按以下 3 步完成扫码与连接 ==="
echo "1. 查看 NapCat WebUI 登录 Token（日志中会打印 WebUI Token 和二维码）："
echo "     sudo docker logs -n 40 eidolon-napcat"
echo ""
echo "2. 在你的 Windows 电脑打开 SSH 隧道访问 NapCat WebUI（安全不暴露 6099 到公网）："
echo "     ssh -L 6099:127.0.0.1:6099 $USER@<你的GCP公网IP>"
echo "   然后本机浏览器打开: http://127.0.0.1:6099/webui"
echo "   → 用你的 QQ 小号扫码登录"
echo "   → 在「网络配置 → 新建 → WebSocket 服务器」中填写："
echo "       Host:  0.0.0.0"
echo "       Port:  3001"
echo "       Token: $(grep '^ONEBOT_TOKEN=' .env | cut -d= -f2)"
echo ""
echo "3. 在 Windows 的 Eidolon「世界与QQ → OneBot v11」中填写："
echo "     WebSocket 地址: ws://<你的GCP公网IP>:3001"
echo "     Access Token:   $(grep '^ONEBOT_TOKEN=' .env | cut -d= -f2)"
echo "   点击「保存并连接 QQ」即可全设备共用！"
