#!/bin/sh
# One-time bootstrap for a VIGIL external assistant on a server with Node.js.
# VIGIL replaces the three placeholder values below for each invitation.
set -eu
BASE='__VIGIL_BASE__'
NAME='__VIGIL_NAME__'
PROFILE_KEY='__VIGIL_PROFILE_KEY__'
INVITE="${1:-}"
case "$INVITE" in
  ''|*[!A-Za-z0-9_-]*) echo "[vigil] 缺少一次性邀请参数。" >&2; exit 1 ;;
esac
if [ "${#INVITE}" -ne 43 ]; then
  echo "[vigil] 一次性邀请格式无效。" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "[vigil] 需要 Node.js 20.8+，请先在服务器安装 node 后重试。" >&2
  exit 2
fi
NODE_BIN=$(command -v node)
DIR="${HOME}/.vigil-companion"
umask 077
mkdir -p "${DIR}/profile"
chmod 700 "${DIR}" "${DIR}/profile"
if command -v curl >/dev/null 2>&1; then
  fetch() {
    # Same-tailnet assistants should not depend on a rotating egress proxy; fall back to it only if direct fails.
    curl -fsSL --noproxy '*' --connect-timeout 10 --max-time 60 -H "Authorization: Bearer ${INVITE}" "$1" -o "$2" && return 0
    curl -fsSL --connect-timeout 10 --max-time 60 -H "Authorization: Bearer ${INVITE}" "$1" -o "$2"
  }
elif command -v wget >/dev/null 2>&1; then
  fetch() {
    env http_proxy= https_proxy= HTTP_PROXY= HTTPS_PROXY= ALL_PROXY= all_proxy= wget -q --timeout=30 --header="Authorization: Bearer ${INVITE}" "$1" -O "$2" && return 0
    wget -q --timeout=30 --header="Authorization: Bearer ${INVITE}" "$1" -O "$2"
  }
else
  echo "[vigil] 需要 curl 或 wget 下载适配器。" >&2
  exit 3
fi
for f in package.json companion-mcp.mjs companion-profile.mjs mcp-rpc.mjs version.mjs limits.js; do
  fetch "${BASE}/api/companion/adapter/${f}" "${DIR}/${f}.tmp"
  mv "${DIR}/${f}.tmp" "${DIR}/${f}"
done
cat > "${DIR}/vigil.env" <<EOF
VIGIL_SERVER_URL='${BASE}'
VIGIL_COMPANION_INVITE='${INVITE}'
VIGIL_COMPANION_NAME='${NAME}'
VIGIL_COMPANION_PROFILE_KEY='${PROFILE_KEY}'
VIGIL_COMPANION_PROFILE_DIR="\$HOME/.vigil-companion/profile"
EOF
chmod 600 "${DIR}/vigil.env"
NODE_QUOTED=$(printf '%s' "$NODE_BIN" | sed "s/'/'\\\\''/g")
cat > "${DIR}/run.sh" <<EOF
#!/bin/sh
set -eu
DIR=\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)
set -a
. "\$DIR/vigil.env"
set +a
exec '${NODE_QUOTED}' "\$DIR/companion-mcp.mjs" --heartbeat >> "\$DIR/heartbeat.log" 2>&1
EOF
cat > "${DIR}/vigil-call" <<EOF
#!/bin/sh
set -eu
DIR=\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)
set -a
. "\$DIR/vigil.env"
set +a
exec '${NODE_QUOTED}' "\$DIR/companion-mcp.mjs" --call "\$1"
EOF
chmod 700 "${DIR}/run.sh" "${DIR}/vigil-call"
cat > "${DIR}/vigil-companion.service" <<EOF
[Unit]
Description=VIGIL external assistant heartbeat
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/bin/sh "${DIR}/run.sh"
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF
cat > "${DIR}/install-service.sh" <<EOF
#!/bin/sh
set -eu
DIR="${DIR}"
UNIT="\$DIR/vigil-companion.service"
USER_UNIT="\$HOME/.config/systemd/user/vigil-companion.service"
if command -v systemctl >/dev/null 2>&1 && [ "\$(id -u)" = "0" ]; then
  cp "\$UNIT" /etc/systemd/system/vigil-companion.service
  systemctl daemon-reload
  systemctl enable vigil-companion.service >/dev/null 2>&1 || true
  systemctl restart vigil-companion.service
  echo "[vigil] systemd 服务已安装并重启。"
elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1 && command -v systemctl >/dev/null 2>&1; then
  sudo -n cp "\$UNIT" /etc/systemd/system/vigil-companion.service
  sudo -n systemctl daemon-reload
  sudo -n systemctl enable vigil-companion.service >/dev/null 2>&1 || true
  sudo -n systemctl restart vigil-companion.service
  echo "[vigil] systemd 服务已安装并重启。"
elif command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "\$HOME/.config/systemd/user"
  sed 's/WantedBy=multi-user.target/WantedBy=default.target/' "\$UNIT" > "\$USER_UNIT"
  systemctl --user daemon-reload
  systemctl --user enable vigil-companion.service >/dev/null 2>&1 || true
  systemctl --user restart vigil-companion.service
  echo "[vigil] 已安装为当前用户的 systemd 服务；如需重启后自启，请确保已启用 loginctl enable-linger \$USER。"
else
  echo "[vigil] 无法无交互配置 systemd，改用后台守护循环；服务器重启后需重新运行 \$DIR/install-service.sh。" >&2
  cat > "\$DIR/watch.sh" <<'WATCH'
#!/bin/sh
DIR=\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)
while :; do
  /bin/sh "\$DIR/run.sh"
  sleep 2
done
WATCH
  chmod 700 "\$DIR/watch.sh"
  if [ -f "\$DIR/watch.pid" ] && kill -0 "\$(cat "\$DIR/watch.pid")" 2>/dev/null; then
    kill "\$(cat "\$DIR/watch.pid")" 2>/dev/null || true
    sleep 1
  fi
  nohup /bin/sh "\$DIR/watch.sh" >/dev/null 2>&1 </dev/null &
  echo \$! > "\$DIR/watch.pid"
  echo "[vigil] 已启动后台守护进程。"
fi
EOF
chmod 700 "${DIR}/install-service.sh"
: > "${DIR}/heartbeat.log"
chmod 600 "${DIR}/heartbeat.log"
sh "${DIR}/install-service.sh"
CODE=""
i=0
while [ "$i" -lt 20 ]; do
  if [ -s "${DIR}/heartbeat.log" ]; then
    CODE=$(sed -n 's/.*6 位数字：\([0-9][0-9]*\).*/\1/p' "${DIR}/heartbeat.log" | head -n 1 || true)
    [ -n "$CODE" ] && break
  fi
  i=$((i+1))
  sleep 1
done
if [ -n "$CODE" ]; then
  echo "[vigil] 已启动后台常驻心跳。请在 VIGIL 电脑端核对并确认 6 位数字：${CODE}"
  echo "[vigil] 确认后服务会自动完成配对并保持在线，无需再次操作。"
elif [ -s "${DIR}/heartbeat.log" ]; then
  echo "[vigil] 后台服务已启动，但尚未看到核对码。最近的日志：" >&2
  tail -n 10 "${DIR}/heartbeat.log" >&2 || true
  exit 4
else
  echo "[vigil] 后台服务已启动；如果此前已配对，会自动恢复心跳。"
fi
