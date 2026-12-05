#!/bin/sh
set -eu
# 自建部署：默认把数据放到持久目录；可通过环境变量覆盖
export CHAT_DATA_DIR="${CHAT_DATA_DIR:-/data/team-chat-data}"
export PORT="${PORT:-9527}"
exec node server.js 2>&1 &
