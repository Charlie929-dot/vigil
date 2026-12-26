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
HOME_DIR="${HOME:-}"
case "$HOME_DIR" in
  /*) ;;
  *) echo "[vigil] 无法确定当前用户的 home 目录。" >&2; exit 1 ;;
esac
while [ "$HOME_DIR" != "/" ] && [ "${HOME_DIR%/}" != "$HOME_DIR" ]; do
  HOME_DIR=${HOME_DIR%/}
done
if [ "$HOME_DIR" = "/" ]; then
  DIR="/.vigil-companion"
else
  DIR="${HOME_DIR}/.vigil-companion"
fi
safe_root_mode() {
  mode=$1
  case "$mode" in
    ''|*[!0-7]*) return 1 ;;
  esac
  [ "$((0$mode & 022))" -eq 0 ]
}
safe_root_dir() {
  case "$1" in
    /*) ;;
    *) return 1 ;;
  esac
  p=$1
  while [ -n "$p" ] && [ "$p" != "/" ] && [ "$p" != "//" ]; do
    [ -L "$p" ] && return 1
    if [ -e "$p" ]; then
      [ -d "$p" ] || return 1
      info=$(stat -c '%u %a' "$p" 2>/dev/null) || return 1
      owner=${info%% *}
      mode=${info##* }
      [ "$owner" = "0" ] || return 1
      safe_root_mode "$mode" || return 1
    fi
    p=$(dirname -- "$p") || return 1
  done
  return 0
}
safe_root_file() {
  case "$1" in
    /*) ;;
    *) return 1 ;;
  esac
  [ -L "$1" ] && return 1
  [ -f "$1" ] || return 1
  info=$(stat -c '%u %a' "$1" 2>/dev/null) || return 1
  owner=${info%% *}
  mode=${info##* }
  [ "$owner" = "0" ] || return 1
  safe_root_mode "$mode"
}
CURRENT_UID=$(id -u 2>/dev/null) || {
  echo "[vigil] 无法确认当前用户身份，拒绝继续。" >&2
  exit 1
}
case "$CURRENT_UID" in
  ''|*[!0-9]*) echo "[vigil] 无法确认当前用户身份，拒绝继续。" >&2; exit 1 ;;
esac
if [ "$CURRENT_UID" = "0" ]; then
  if [ ! -d "$HOME_DIR" ] || ! safe_root_dir "$DIR"; then
    echo "[vigil] 拒绝以 root 在用户可写或来源不明的目录中运行引导脚本，请改用普通用户或用户级 systemd。" >&2
    exit 1
  fi
  RESOLVED_NODE=$(readlink -f -- "$NODE_BIN" 2>/dev/null) || {
    echo "[vigil] 无法确认 Node.js 可执行文件来源，拒绝以 root 继续。" >&2
    exit 1
  }
  NODE_DIR=$(dirname -- "$RESOLVED_NODE") || {
    echo "[vigil] 无法确认 Node.js 可执行文件路径，拒绝以 root 继续。" >&2
    exit 1
  }
  if ! safe_root_dir "$NODE_DIR" || ! safe_root_file "$RESOLVED_NODE" || [ ! -x "$RESOLVED_NODE" ]; then
    echo "[vigil] 拒绝以 root 运行位于用户可写目录或来源不明的 Node.js。" >&2
    exit 1
  fi
  NODE_BIN=$RESOLVED_NODE
fi
umask 077
mkdir -p "${DIR}/profile"
chmod 700 "${DIR}" "${DIR}/profile"
if [ "$CURRENT_UID" = "0" ] && ! safe_root_dir "$DIR"; then
  echo "[vigil] 拒绝以 root 在用户可写或来源不明的目录中运行引导脚本，请改用普通用户或用户级 systemd。" >&2
  exit 1
fi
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
for f in package.json companion-mcp.mjs companion-profile.mjs mcp-rpc.mjs assistant-catalog.mjs assistant-discovery.mjs assistant-dispatch.mjs version.mjs limits.js; do
  rm -f "${DIR}/${f}.tmp"
  fetch "${BASE}/api/companion/adapter/${f}" "${DIR}/${f}.tmp"
  mv "${DIR}/${f}.tmp" "${DIR}/${f}"
done
cat > "${DIR}/vigil.env" <<EOF
VIGIL_SERVER_URL='${BASE}'
VIGIL_COMPANION_INVITE='${INVITE}'
VIGIL_COMPANION_NAME='${NAME}'
VIGIL_COMPANION_PROFILE_KEY='${PROFILE_KEY}'
VIGIL_COMPANION_PROFILE_DIR='${DIR}/profile'
EOF
chmod 600 "${DIR}/vigil.env"
NODE_QUOTED=$(printf '%s' "$NODE_BIN" | sed "s/'/'\\\\''/g")
cat > "${DIR}/run.sh" <<EOF
#!/bin/sh
set -eu
DIR=\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)
unset VIGIL_COMPANION_TOKEN VIGIL_COMPANION_TOKEN_FILE VIGIL_COMPANION_JOIN
set -a
. "\$DIR/vigil.env"
set +a
exec '${NODE_QUOTED}' "\$DIR/companion-mcp.mjs" --heartbeat >> "\$DIR/heartbeat.log" 2>&1
EOF
cat > "${DIR}/vigil-call" <<EOF
#!/bin/sh
set -eu
DIR=\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)
unset VIGIL_COMPANION_TOKEN VIGIL_COMPANION_TOKEN_FILE VIGIL_COMPANION_JOIN
set -a
. "\$DIR/vigil.env"
set +a
exec '${NODE_QUOTED}' "\$DIR/companion-mcp.mjs" --call "\$1"
EOF
chmod 700 "${DIR}/run.sh" "${DIR}/vigil-call"
DIR_QUOTED=$(printf '%s' "$DIR" | sed "s/'/'\\\\''/g")
cat > "${DIR}/install-service.sh" <<EOF
#!/bin/sh
set -eu
DIR='${DIR_QUOTED}'
NODE_BIN='${NODE_QUOTED}'
safe_root_mode() {
  mode=\$1
  case "\$mode" in
    ''|*[!0-7]*) return 1 ;;
  esac
  [ "\$((0\$mode & 022))" -eq 0 ]
}
safe_root_dir() {
  case "\$1" in
    /*) ;;
    *) return 1 ;;
  esac
  p=\$1
  while [ -n "\$p" ] && [ "\$p" != "/" ] && [ "\$p" != "//" ]; do
    [ -L "\$p" ] && return 1
    [ -e "\$p" ] || return 1
    [ -d "\$p" ] || return 1
    info=\$(stat -c '%u %a' "\$p" 2>/dev/null) || return 1
    owner=\${info%% *}
    mode=\${info##* }
    [ "\$owner" = "0" ] || return 1
    safe_root_mode "\$mode" || return 1
    p=\$(dirname -- "\$p") || return 1
  done
  return 0
}
safe_root_file() {
  case "\$1" in
    /*) ;;
    *) return 1 ;;
  esac
  [ -L "\$1" ] && return 1
  [ -f "\$1" ] || return 1
  info=\$(stat -c '%u %a' "\$1" 2>/dev/null) || return 1
  owner=\${info%% *}
  mode=\${info##* }
  [ "\$owner" = "0" ] || return 1
  safe_root_mode "\$mode"
}
CURRENT_UID=\$(id -u 2>/dev/null) || {
  echo "[vigil] 无法确认当前用户身份，拒绝继续。" >&2
  exit 1
}
case "\$CURRENT_UID" in
  ''|*[!0-9]*) echo "[vigil] 无法确认当前用户身份，拒绝继续。" >&2; exit 1 ;;
esac
if [ "\$CURRENT_UID" = "0" ]; then
  if ! safe_root_dir "\$DIR"; then
    echo "[vigil] 拒绝以 root 运行用户可写目录中的脚本，请改用对应用户或用户级 systemd。" >&2
    exit 1
  fi
  NODE_DIR=\$(dirname -- "\$NODE_BIN") || {
    echo "[vigil] 无法确认 Node.js 可执行文件路径，拒绝以 root 继续。" >&2
    exit 1
  }
  if ! safe_root_dir "\$NODE_DIR" || ! safe_root_file "\$NODE_BIN" || [ ! -x "\$NODE_BIN" ]; then
    echo "[vigil] 拒绝以 root 运行位于用户可写目录或来源不明的 Node.js。" >&2
    exit 1
  fi
  for f in package.json companion-mcp.mjs companion-profile.mjs mcp-rpc.mjs assistant-catalog.mjs assistant-discovery.mjs assistant-dispatch.mjs version.mjs limits.js vigil.env run.sh vigil-call install-service.sh; do
    if ! safe_root_file "\$DIR/\$f"; then
      echo "[vigil] 拒绝以 root 运行用户可写或来源不明的脚本与配置，请改用对应用户或用户级 systemd。" >&2
      exit 1
    fi
  done
  if command -v systemctl >/dev/null 2>&1; then
    cat > /etc/systemd/system/vigil-companion.service <<'VIGIL_UNIT'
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
VIGIL_UNIT
    chmod 644 /etc/systemd/system/vigil-companion.service
    systemctl daemon-reload
    systemctl enable vigil-companion.service >/dev/null 2>&1 || true
    systemctl restart vigil-companion.service
    echo "[vigil] systemd 系统服务已安装并重启。"
    exit 0
  fi
fi
if [ "\$CURRENT_UID" != "0" ]; then
  if [ -z "\${HOME:-}" ] && command -v getent >/dev/null 2>&1; then
    HOME=\$(getent passwd "\$CURRENT_UID" | cut -d: -f6)
    export HOME
  fi
  if [ -n "\${HOME:-}" ] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    USER_UNIT="\$HOME/.config/systemd/user/vigil-companion.service"
    mkdir -p "\$HOME/.config/systemd/user"
    cat > "\$USER_UNIT" <<'VIGIL_UNIT'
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
WantedBy=default.target
VIGIL_UNIT
    chmod 644 "\$USER_UNIT"
    systemctl --user daemon-reload
    systemctl --user enable vigil-companion.service >/dev/null 2>&1 || true
    systemctl --user restart vigil-companion.service
    echo "[vigil] 已安装为当前用户的 systemd 服务；如需重启后自启，请确保已启用 loginctl enable-linger \$USER。"
    exit 0
  fi
fi
echo "[vigil] 无法无交互配置 systemd，改用后台守护循环；服务器重启后需重新运行 \$DIR/install-service.sh。" >&2
rm -f "\$DIR/watch.sh"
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
EOF
chmod 700 "${DIR}/install-service.sh"
: > "${DIR}/heartbeat.log"
chmod 600 "${DIR}/heartbeat.log"
if ! CLAIM=$(VIGIL_COMPANION_TOKEN='' VIGIL_COMPANION_TOKEN_FILE='' VIGIL_COMPANION_JOIN='' \
  sh -c 'set -a; . "$1"; set +a; exec "$2" "$3" --claim' sh \
  "${DIR}/vigil.env" "$NODE_BIN" "${DIR}/companion-mcp.mjs"); then
  echo "[vigil] 配对申请失败，请检查上方原因或重新生成连接提示词。" >&2
  exit 5
fi
case "$CLAIM" in
  '') ;;
  [0-9][0-9][0-9][0-9][0-9][0-9]) ;;
  *) echo "[vigil] 配对脚本返回了无效的核对码。" >&2; exit 5 ;;
esac
if [ -n "$CLAIM" ]; then
  echo "[vigil] 请在 VIGIL 电脑端核对并确认 6 位数字：${CLAIM}"
  echo "[vigil] 确认后服务会自动完成配对并保持在线，无需再次操作。"
else
  echo "[vigil] 服务端确认该助手已完成配对，无需再次确认。"
fi
if ! sh "${DIR}/install-service.sh"; then
  echo "[vigil] 后台常驻心跳未能安装；核对码已生成并保存在本地配对缓存，修好后运行 sh \"${DIR}/install-service.sh\" 即可。" >&2
  exit 6
fi
if [ -n "$CLAIM" ]; then
  echo "[vigil] 后台常驻心跳已启动。"
else
  echo "[vigil] 后台常驻心跳已启动，并会使用恢复密钥保持在线。"
fi
