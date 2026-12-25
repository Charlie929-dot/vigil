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
for f in package.json companion-mcp.mjs companion-profile.mjs mcp-rpc.mjs version.mjs limits.js; do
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
VIGIL_EMERGENCY_STATE_FILE='${DIR}/emergency-state.json'
# VIGIL_PROXY_FILE='${DIR}/proxy.url'
# VIGIL_EMERGENCY_HOOK=''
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
cat > "${DIR}/vigil-doctor" <<EOF
#!/bin/sh
set -eu
DIR=\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)
unset VIGIL_COMPANION_TOKEN VIGIL_COMPANION_TOKEN_FILE VIGIL_COMPANION_JOIN
set -a
. "\$DIR/vigil.env"
set +a
exec '${NODE_QUOTED}' "\$DIR/companion-mcp.mjs" --doctor
EOF
chmod 700 "${DIR}/run.sh" "${DIR}/vigil-call" "${DIR}/vigil-doctor"
DIR_QUOTED=$(printf '%s' "$DIR" | sed "s/'/'\\\\''/g")
cat > "${DIR}/install-service.sh" <<EOF
#!/bin/sh
set -eu
DIR='${DIR_QUOTED}'
NODE_BIN='${NODE_QUOTED}'
FORCE_RESTART=0
for arg in "\$@"; do
  case "\$arg" in
    --restart) FORCE_RESTART=1 ;;
    '') ;;
    *) echo "[vigil] 未知参数：\$arg（仅支持 --restart）。" >&2; exit 2 ;;
  esac
done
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
  for f in package.json companion-mcp.mjs companion-profile.mjs mcp-rpc.mjs version.mjs limits.js vigil.env run.sh vigil-call vigil-doctor install-service.sh watchdog.sh; do
    if ! safe_root_file "\$DIR/\$f"; then
      echo "[vigil] 拒绝以 root 运行用户可写或来源不明的脚本与配置，请改用对应用户或用户级 systemd。" >&2
      exit 1
    fi
  done
fi
HOME_DIR="\${HOME:-}"
if [ -z "\$HOME_DIR" ] && command -v getent >/dev/null 2>&1; then
  HOME_DIR=\$(getent passwd "\$CURRENT_UID" | cut -d: -f6 || true)
fi
if [ -z "\$HOME_DIR" ]; then
  HOME_DIR=\$(dirname -- "\$DIR")
fi
while [ "\$HOME_DIR" != "/" ] && [ "\${HOME_DIR%/}" != "\$HOME_DIR" ]; do
  HOME_DIR=\${HOME_DIR%/}
done
VIGIL_CAL_HOME="H:\$HOME_DIR" "\$NODE_BIN" - "\$DIR/vigil.env" <<'VIGIL_CAL_JS'
const fs = require('node:fs');
const envPath = process.argv[2];
const rawHome = process.env.VIGIL_CAL_HOME || '';
const homeDir = rawHome.startsWith('H:') ? rawHome.slice(2) : rawHome;
const targetKeys = new Set([
  'VIGIL_COMPANION_PROFILE_DIR',
  'VIGIL_EMERGENCY_STATE_FILE',
  'VIGIL_PROXY_FILE',
  'VIGIL_EMERGENCY_HOOK',
]);
function unquote(rhs) {
  const trimmed = rhs.trim();
  if (trimmed.length >= 2 && trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'") {
    return trimmed.slice(1, -1).replace(/'\\\\''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"') {
    return trimmed.slice(1, -1).replace(/\\\\(["\\\\\$\x60])/g, '\$1');
  }
  return trimmed;
}
function expandHome(val, home) {
  if (!home || home[0] !== '/') return val;
  const cleanHome = home === '/' ? '' : home.replace(/\/+$/, '');
  const prefixes = ['\${HOME}', '\$HOME'];
  for (const prefix of prefixes) {
    if (val === prefix) return cleanHome === '' ? '/' : cleanHome;
    if (val.startsWith(prefix + '/')) return cleanHome + val.slice(prefix.length);
  }
  return val;
}
function singleQuote(val) {
  return "'" + val.replace(/'/g, "'\\\\''") + "'";
}
const raw = fs.readFileSync(envPath, 'utf8');
const hadCrlf = raw.includes('\r');
const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
const lines = normalized.split('\n');
const changedKeys = [];
const outLines = lines.map((line) => {
  const match = /^(\s*)(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
  if (!match || !targetKeys.has(match[2])) return line;
  const key = match[2];
  const val = unquote(match[3]);
  const expanded = expandHome(val, homeDir);
  if (expanded !== val) {
    changedKeys.push(key);
    const exportPrefix = /^\s*export\s+/.test(line) ? 'export ' : '';
    return match[1] + exportPrefix + key + '=' + singleQuote(expanded);
  }
  return line;
});
if (hadCrlf || changedKeys.length > 0) {
  const tmpPath = envPath + '.tmp.' + process.pid;
  try {
    fs.writeFileSync(tmpPath, outLines.join('\n'), { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, envPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  if (hadCrlf) {
    console.error('[vigil] 已将 vigil.env 归一化为 LF 换行。');
  }
  if (changedKeys.length > 0) {
    console.error('[vigil] 已将 vigil.env 中的 \$HOME 展开为绝对路径：' + changedKeys.join(', '));
  }
}
VIGIL_CAL_JS
read_env_key() {
  "\$NODE_BIN" - "\$DIR/vigil.env" "\$1" <<'VIGIL_ENV_READ'
const fs = require('node:fs');
const envPath = process.argv[2];
const want = process.argv[3];
function unquote(rhs) {
  const trimmed = rhs.trim();
  if (trimmed.length >= 2 && trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'") {
    return trimmed.slice(1, -1).replace(/'\\\\''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"') {
    return trimmed.slice(1, -1).replace(/\\\\(["\\\\\$\x60])/g, '\$1');
  }
  return trimmed;
}
let result = '';
const lines = fs.readFileSync(envPath, 'utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
for (const line of lines) {
  const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
  if (match && match[1] === want) result = unquote(match[2]);
}
process.stdout.write(result);
VIGIL_ENV_READ
}
CFG_PROXY_FILE=\$(read_env_key VIGIL_PROXY_FILE)
CFG_EMERGENCY_HOOK=\$(read_env_key VIGIL_EMERGENCY_HOOK)
if [ "\$CURRENT_UID" = "0" ]; then
  for p in "\$CFG_PROXY_FILE" "\$CFG_EMERGENCY_HOOK"; do
    if [ -n "\$p" ] && { [ -e "\$p" ] || [ -L "\$p" ]; }; then
      p_dir=\$(dirname -- "\$p") || {
        echo "[vigil] 拒绝以 root 使用来源不明的可选文件。" >&2
        exit 1
      }
      if ! safe_root_dir "\$p_dir" || ! safe_root_file "\$p"; then
        echo "[vigil] 拒绝以 root 使用用户可写或非 root 所有的代理/钩子文件，请改用普通用户或收紧权限。" >&2
        exit 1
      fi
    fi
  done
fi
if [ -n "\$CFG_PROXY_FILE" ] && [ -f "\$CFG_PROXY_FILE" ]; then
  "\$NODE_BIN" - "\$CFG_PROXY_FILE" <<'VIGIL_PROXY_CHECK'
const fs = require('node:fs');
const proxyPath = process.argv[2];
let raw = '';
try {
  raw = fs.readFileSync(proxyPath, 'utf8');
} catch {
  console.error('[vigil] 警告：无法读取 VIGIL_PROXY_FILE。');
  process.exit(0);
}
if (raw.includes('\r')) {
  console.error('[vigil] 警告：VIGIL_PROXY_FILE 包含 CRLF 换行，请转为 LF。');
}
const lines = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
if (lines.length === 0) {
  console.error('[vigil] 警告：VIGIL_PROXY_FILE 为空，将无法使用代理。');
  process.exit(0);
}
if (lines.length > 1) {
  console.error('[vigil] 警告：VIGIL_PROXY_FILE 包含多行内容，应仅为单行代理地址。');
}
const first = lines[0];
let hasAuth = false;
let parseFailed = false;
try {
  const parsed = new URL(first);
  hasAuth = Boolean(parsed.username || parsed.password);
} catch {
  parseFailed = true;
  hasAuth = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s]*@/.test(first) || /^[^/\s]+:[^/\s]+@/.test(first);
}
if (hasAuth) {
  console.error('[vigil] 警告：VIGIL_PROXY_FILE 含认证凭据，凭据可能轮换过期，建议改用无认证固定入口（已隐藏凭据内容）。');
} else if (parseFailed) {
  console.error('[vigil] 警告：VIGIL_PROXY_FILE 内容格式异常（已隐藏内容）。');
}
VIGIL_PROXY_CHECK
fi
if [ "\$CURRENT_UID" = "0" ] && command -v systemctl >/dev/null 2>&1; then
  UNIT_PATH="/etc/systemd/system/vigil-companion.service"
  UNIT_TMP="\${UNIT_PATH}.tmp.\$\$"
  cat > "\$UNIT_TMP" <<'VIGIL_UNIT'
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
  UNIT_CHANGED=1
  if [ -f "\$UNIT_PATH" ] && cmp -s "\$UNIT_TMP" "\$UNIT_PATH"; then
    UNIT_CHANGED=0
  fi
  if [ "\$FORCE_RESTART" -eq 0 ] && [ "\$UNIT_CHANGED" -eq 0 ] && systemctl is-active --quiet vigil-companion.service; then
    rm -f "\$UNIT_TMP"
    echo "[vigil] 服务已在运行且配置未变更，跳过重启。"
    exit 0
  fi
  if [ "\$UNIT_CHANGED" -eq 1 ]; then
    chmod 644 "\$UNIT_TMP"
    mv "\$UNIT_TMP" "\$UNIT_PATH"
    systemctl daemon-reload
    systemctl enable vigil-companion.service >/dev/null 2>&1 || true
  else
    rm -f "\$UNIT_TMP"
  fi
  systemctl restart vigil-companion.service
  if ! systemctl is-active --quiet vigil-companion.service; then
    echo "[vigil] 错误：vigil-companion.service 启动后仍未处于 active 状态。" >&2
    exit 1
  fi
  echo "[vigil] systemd 系统服务已安装并运行。"
  exit 0
fi
if [ "\$CURRENT_UID" != "0" ]; then
  if [ -z "\${HOME:-}" ] && command -v getent >/dev/null 2>&1; then
    HOME=\$(getent passwd "\$CURRENT_UID" | cut -d: -f6)
    export HOME
  fi
  if [ -n "\${HOME:-}" ] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    USER_UNIT="\$HOME/.config/systemd/user/vigil-companion.service"
    mkdir -p "\$HOME/.config/systemd/user"
    UNIT_TMP="\${USER_UNIT}.tmp.\$\$"
    cat > "\$UNIT_TMP" <<'VIGIL_UNIT'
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
    UNIT_CHANGED=1
    if [ -f "\$USER_UNIT" ] && cmp -s "\$UNIT_TMP" "\$USER_UNIT"; then
      UNIT_CHANGED=0
    fi
    if [ "\$FORCE_RESTART" -eq 0 ] && [ "\$UNIT_CHANGED" -eq 0 ] && systemctl --user is-active --quiet vigil-companion.service; then
      rm -f "\$UNIT_TMP"
      echo "[vigil] 服务已在运行且配置未变更，跳过重启。"
      exit 0
    fi
    if [ "\$UNIT_CHANGED" -eq 1 ]; then
      chmod 644 "\$UNIT_TMP"
      mv "\$UNIT_TMP" "\$USER_UNIT"
      systemctl --user daemon-reload
      systemctl --user enable vigil-companion.service >/dev/null 2>&1 || true
    else
      rm -f "\$UNIT_TMP"
    fi
    systemctl --user restart vigil-companion.service
    if ! systemctl --user is-active --quiet vigil-companion.service; then
      echo "[vigil] 错误：vigil-companion.service 启动后仍未处于 active 状态。" >&2
      exit 1
    fi
    echo "[vigil] 已安装为当前用户的 systemd 服务；如需重启后自启，请确保已启用 loginctl enable-linger \${USER:-\$(id -un 2>/dev/null || printf '%s' \"\$CURRENT_UID\")}。"
    exit 0
  fi
fi
WATCH_PID=""
if [ -f "\$DIR/watch.pid" ]; then
  WATCH_PID=\$(cat "\$DIR/watch.pid" 2>/dev/null || true)
fi
case "\$WATCH_PID" in
  ''|*[!0-9]*) WATCH_PID="" ;;
esac
if [ -n "\$WATCH_PID" ] && kill -0 "\$WATCH_PID" 2>/dev/null; then
  if [ "\$FORCE_RESTART" -eq 0 ]; then
    echo "[vigil] 后台守护进程已在运行，跳过重启。"
    exit 0
  fi
  kill "\$WATCH_PID" 2>/dev/null || true
  sleep 1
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
nohup /bin/sh "\$DIR/watch.sh" >/dev/null 2>&1 </dev/null &
echo \$! > "\$DIR/watch.pid"
echo "[vigil] 已启动后台守护进程。"
EOF
cat > "${DIR}/watchdog.sh" <<EOF
#!/bin/sh
# Preferred: wire as a 5-second local polling hook (silent when healthy, no model call).
# Fallback: 5-minute cron job (default exit 0 prevents scheduler backoff).
set -eu
DIR=\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)
NODE_BIN='${NODE_QUOTED}'
STRICT_EXIT=0
for arg in "\$@"; do
  case "\$arg" in
    --strict-exit) STRICT_EXIT=1 ;;
    '') ;;
  esac
done
CURRENT_UID=\$(id -u 2>/dev/null || echo 1000)
is_service_active() {
  if [ "\$CURRENT_UID" = "0" ] && command -v systemctl >/dev/null 2>&1; then
    systemctl is-active --quiet vigil-companion.service >/dev/null 2>&1
    return \$?
  fi
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user is-active --quiet vigil-companion.service >/dev/null 2>&1
    return \$?
  fi
  if [ -f "\$DIR/watch.pid" ]; then
    wpid=\$(cat "\$DIR/watch.pid" 2>/dev/null || true)
    case "\$wpid" in
      ''|*[!0-9]*) return 1 ;;
    esac
    kill -0 "\$wpid" 2>/dev/null
    return \$?
  fi
  return 1
}
append_replacement_log() {
  reason=\$1
  log_file="\${VIGIL_REPLACEMENT_LOG:-\$DIR/vm-replacement-log.md}"
  log_dir=\$(dirname -- "\$log_file")
  mkdir -p "\$log_dir" 2>/dev/null || true
  ts=\$(TZ=Asia/Shanghai date '+%Y-%m-%d %H:%M:%S %z' 2>/dev/null || true)
  case "\$ts" in
    *+0800) ;;
    *) ts=\$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || "\$NODE_BIN" -e 'console.log(new Date().toISOString())' 2>/dev/null || printf 'unknown') ;;
  esac
  host=\$(hostname 2>/dev/null || uname -n 2>/dev/null || printf 'unknown')
  boot=\$(uptime -s 2>/dev/null || true)
  if [ -z "\$boot" ] && [ -r /proc/stat ]; then
    btime=\$(awk '/^btime / { print \$2; exit }' /proc/stat 2>/dev/null || true)
    if [ -n "\$btime" ]; then
      boot="btime:\$btime"
    fi
  fi
  [ -n "\$boot" ] || boot="unknown"
  printf -- '- %s | host=%s | boot=%s | reason=%s\n' "\$ts" "\$host" "\$boot" "\$reason" >> "\$log_file" 2>/dev/null || true
}
RECOVERY_FAILED=0
if ! is_service_active; then
  TRIGGER_REASON="service_inactive"
  append_replacement_log "\$TRIGGER_REASON"
  if sh "\$DIR/install-service.sh" >/dev/null 2>&1 && is_service_active; then
    echo "status=recovered reason=\$TRIGGER_REASON"
  else
    RECOVERY_FAILED=1
    echo "status=recovery_failed reason=\$TRIGGER_REASON"
  fi
fi
STATE_FILE="\${VIGIL_EMERGENCY_STATE_FILE:-\$DIR/emergency-state.json}"
"\$NODE_BIN" - "\$DIR" "\$STATE_FILE" "\$DIR/vigil-call" "\$DIR/.last-inbox-probe" <<'VIGIL_WATCHDOG_JS' || true
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const baseDir = process.argv[2];
let stateFile = process.argv[3];
const vigilCallPath = process.argv[4];
const throttleFile = process.argv[5];
const STALE_MS = 90000;
const PROBE_COOLDOWN_MS = 30000;
const PROBE_TIMEOUT_MS = 4000;
function cleanField(val, maxLen) {
  const s = String(val === undefined || val === null ? '' : val).replace(/[\r\n]+/g, ' ').trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}
function formatPending(p) {
  const requestId = cleanField(p.requestId, 128);
  const target = cleanField(p.target, 256);
  const reason = cleanField(p.reason, 300);
  const receivedAt = Number.isFinite(Number(p.receivedAt)) ? Number(p.receivedAt) : 0;
  const ackedAt = Number.isFinite(Number(p.ackedAt)) ? Number(p.ackedAt) : 0;
  return 'status=emergency_pending requestId=' + requestId +
    ' target=' + target +
    ' reason=' + reason +
    ' receivedAt=' + receivedAt +
    ' ackedAt=' + ackedAt;
}
if (!process.env.VIGIL_EMERGENCY_STATE_FILE) {
  const envPath = path.join(baseDir, 'vigil.env');
  try {
    const lines = fs.readFileSync(envPath, 'utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    for (const line of lines) {
      const m = /^\s*(?:export\s+)?VIGIL_EMERGENCY_STATE_FILE=(.*)$/.exec(line);
      if (!m) continue;
      let v = m[1].trim();
      if (v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'") {
        v = v.slice(1, -1).replace(/'\\\\''/g, "'");
      } else if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') {
        v = v.slice(1, -1).replace(/\\\\(["\\\\\$\x60])/g, '\$1');
      }
      if (v && !v.includes('\$HOME')) stateFile = v;
    }
  } catch {}
}
const now = Date.now();
let state = null;
try {
  state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
} catch {
  state = null;
}
if (state && typeof state === 'object' && state.pending && typeof state.pending === 'object') {
  console.log(formatPending(state.pending));
  process.exit(0);
}
const updatedAt = state && typeof state.updatedAt === 'number' && Number.isFinite(state.updatedAt) ? state.updatedAt : NaN;
const healthy = Boolean(
  state &&
  state.streamState === 'connected' &&
  state.pending === null &&
  Number.isFinite(updatedAt) &&
  (now - updatedAt) <= STALE_MS
);
if (healthy) {
  process.exit(0);
}
let lastProbeMs = 0;
try {
  const rawTs = fs.readFileSync(throttleFile, 'utf8').trim();
  const parsedTs = Number(rawTs);
  if (Number.isFinite(parsedTs) && parsedTs > 0) {
    lastProbeMs = parsedTs < 1e12 ? parsedTs * 1000 : parsedTs;
  }
} catch {}
if (lastProbeMs > 0 && (now - lastProbeMs) < PROBE_COOLDOWN_MS) {
  process.exit(0);
}
try {
  const tmp = throttleFile + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, String(now) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, throttleFile);
} catch {}
let probe;
try {
  probe = spawnSync('sh', [vigilCallPath, '{"action":"emergency_inbox"}'], {
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: 65536,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch {
  console.log('status=emergency_unknown reason=probe_error');
  process.exit(0);
}
if (!probe || (probe.error && probe.error.code === 'ETIMEDOUT')) {
  console.log('status=emergency_unknown reason=timeout');
  process.exit(0);
}
if (probe.error || probe.status !== 0) {
  console.log('status=emergency_unknown reason=probe_failed');
  process.exit(0);
}
let parsed;
try {
  parsed = JSON.parse((probe.stdout || '').trim());
} catch {
  console.log('status=emergency_unknown reason=invalid_response');
  process.exit(0);
}
if (!parsed || typeof parsed !== 'object' || parsed.ok === false) {
  console.log('status=emergency_unknown reason=probe_rejected');
  process.exit(0);
}
const item = parsed.result && typeof parsed.result === 'object' ? parsed.result : parsed;
if (item && item.requestId && item.target) {
  console.log(formatPending(item));
}
VIGIL_WATCHDOG_JS
if [ "\$RECOVERY_FAILED" -eq 1 ] && [ "\$STRICT_EXIT" -eq 1 ]; then
  exit 1
fi
exit 0
EOF
chmod 700 "${DIR}/install-service.sh" "${DIR}/watchdog.sh"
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
