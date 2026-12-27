#!/bin/sh
# 把远端 usque 的 socks 端口经 ssh 长连接到本地，断了自动重连。
#   ./static-tunnel.sh 28150 root@你的服务器 29080
# 后台常驻：
#   setsid nohup ./static-tunnel.sh 28150 root@host 29080 >/tmp/static-tunnel-28150.log 2>&1 &
LP=${1:-28150}
HOST=${2:-}
RP=${3:-29080}

if [ -z "$HOST" ]; then
  echo "用法: $0 本地端口 user@host 远端socks端口" >&2
  exit 1
fi

while :; do
  ssh -N -T \
    -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=20 \
    -o ServerAliveCountMax=3 \
    -o StrictHostKeyChecking=accept-new \
    -L "127.0.0.1:${LP}:127.0.0.1:${RP}" "$HOST"
  echo "[static-tunnel] ssh exited, retry in 3s" >&2
  sleep 3
done
