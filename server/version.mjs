import { DEFAULT_SERVER_URL, DEFAULT_BRIDGE_PORT } from './limits.js';
export const VIGIL_VERSION = '2.13.0';
export const VIGIL_PROTOCOL_VERSION = 3;
export const VIGIL_REPO_URL = 'https://github.com/Charlie929-dot/vigil.git';

export const VIGIL_CAPABILITIES = [
  'relay_v2',
  'superseded_chat',
  'blocked_apps',
  'temp_domain_block',
  'recent_audit_context',
  'protocol_version_check',
];

function cleanSingleLine(raw, fallback = '') {
  const s = String(raw || '')
    .replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ')
    .trim();
  return s || fallback;
}

function shellQuotePosix(raw) {
  const clean = cleanSingleLine(raw);
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

export function normalizeProtocolVersion(raw) {
  const num = Number(raw);
  if (Number.isFinite(num) && num >= 1) return Math.floor(num);
  return 0;
}

export function computeMissingCapabilities(capabilities, expected = VIGIL_CAPABILITIES) {
  const set = new Set(Array.isArray(capabilities) ? capabilities.map((c) => String(c || '').trim()) : []);
  return expected.filter((cap) => !set.has(cap));
}

export function buildAgentUpgradeInstruction({
  serverUrl = DEFAULT_SERVER_URL,
  status = 'server_outdated',
  serverVersion = '',
  serverProtocolVersion = 0,
  expectedProtocolVersion = VIGIL_PROTOCOL_VERSION,
  bridgeVersion = '',
  bridgeProtocolVersion = null,
  missingCapabilities = [],
} = {}) {
  const cleanUrl = cleanSingleLine(serverUrl, DEFAULT_SERVER_URL).replace(/\/+$/, '');
  const quotedRepo = shellQuotePosix(VIGIL_REPO_URL);
  const currentServerLabel = serverVersion
    ? `v${cleanSingleLine(serverVersion)} (protocol v${serverProtocolVersion || 1})`
    : '未知旧版 (缺少 /ws/relay 与 protocolVersion)';
  const expectedLabel = `v${VIGIL_VERSION} (protocol v${expectedProtocolVersion})`;
  const capsNote =
    Array.isArray(missingCapabilities) && missingCapabilities.length > 0
      ? `缺失能力：${missingCapabilities.join(', ')}`
      : '';

  if (status === 'bridge_outdated') {
    const currentBridgeLabel = bridgeVersion
      ? `v${cleanSingleLine(bridgeVersion)} (protocol v${bridgeProtocolVersion || 1})`
      : `protocol v${bridgeProtocolVersion || 1}`;
    return [
      `[AGENT UPGRADE INSTRUCTION · VIGIL PA Bridge]`,
      `检测到已连接的 PA Relay Bridge 版本落后（当前 ${currentBridgeLabel}，目标 ${expectedLabel}）。`,
      `请在运行 vigil-pa-bridge 的主机上执行以下升级步骤：`,
      `1. 进入 vigil 仓库拉取最新代码（若无仓库则克隆 ${quotedRepo}）：`,
      `   git pull`,
      `2. 重启后台 Bridge 进程（保持原有 VIGIL_SERVER_URL / VIGIL_ADMIN_TOKEN 或 VIGIL_RELAY_TOKEN / VIGIL_AGENT_NAME）：`,
      `   - Linux/macOS (Bash)：`,
      `     pkill -f 'server/bridge.mjs' || true`,
      `     VIGIL_SERVER_URL=${shellQuotePosix(cleanUrl)} VIGIL_ADMIN_TOKEN=<原令牌> VIGIL_AGENT_NAME=<你的名字> nohup node server/bridge.mjs > ~/.vigil/bridge.log 2>&1 &`,
      `   - Windows (PowerShell)：先结束旧 node server/bridge.mjs 进程，再设置 $env:VIGIL_SERVER_URL / $env:VIGIL_ADMIN_TOKEN / $env:VIGIL_AGENT_NAME 后运行 node server/bridge.mjs`,
      `3. 验证：读取本地 ~/.vigil/bridge-secret（或 VIGIL_BRIDGE_SECRET），携带请求头 X-Vigil-Bridge-Secret 请求 GET http://127.0.0.1:${DEFAULT_BRIDGE_PORT}/status（设置了 VIGIL_BRIDGE_PORT 时请替换为实际端口），确认 connected=true 且 versionCheck.status="ok"（protocolVersion >= ${expectedProtocolVersion}）。`,
    ].join('\n');
  }

  if (status === 'client_outdated') {
    return [
      `[AGENT UPGRADE INSTRUCTION · VIGIL Local Tooling]`,
      `检测到服务端（${cleanUrl}）已升级到 protocol v${serverProtocolVersion}，高于当前本地 Bridge/MCP（protocol v${expectedProtocolVersion}）。`,
      `请在本机 vigil 目录执行 git pull 并重启 server/bridge.mjs 或 MCP 服务，使 protocolVersion 与服务端对齐。`,
    ].join('\n');
  }

  const lines = [
    `[AGENT UPGRADE INSTRUCTION · VIGIL Server${status === 'both_outdated' ? ' & PA Bridge' : ''}]`,
    `自动版本检查发现 VIGIL 服务端（${cleanUrl}）落后：当前 ${currentServerLabel}，目标 ${expectedLabel}。${capsNote ? ` ${capsNote}。` : ''}`,
    `请帮我按以下步骤无损升级（保留原有配对凭据与策略数据）：`,
    `1. 登录运行该 VIGIL 服务端的主机，进入原仓库目录拉取最新代码（若为旧源码目录，可先克隆 ${quotedRepo} 到 vigil-new，并拷贝原 server/data 或 vigil-server-data）：`,
    `   git pull`,
    `   # 若不是 git 仓库：git clone ${quotedRepo} vigil-new`,
    `2. 重启服务端（零依赖 Node.js 20+）：`,
    `   - Docker：docker compose up -d --build（会保留 ./vigil-server-data 中的现有凭据与规则）`,
    `   - Node：Linux/macOS 执行 VIGIL_AGENT_MODE=relay node server/index.mjs；Windows PowerShell 先设 $env:VIGIL_AGENT_MODE='relay' 再运行 node server/index.mjs`,
  ];
  if (status === 'both_outdated') {
    lines.push(
      `3. 同步更新并重启 PA Bridge（运行 vigil-pa-bridge 的环境同样执行 git pull 并用 systemd/pm2 等常驻守护重启 node server/bridge.mjs，切勿仅手工改 /api/health 返回值）。`,
      `4. 验证：GET ${cleanUrl}/api/health 返回 ok=true、version="${VIGIL_VERSION}"、protocolVersion>=${expectedProtocolVersion}，且 GET ${cleanUrl}/api/admin/overview 中 snapshot.serverProtocolVersion>=${expectedProtocolVersion}、relay.agentOnline=true。`,
    );
  } else {
    lines.push(
      `3. 若 PA Bridge（node server/bridge.mjs）也在另一环境运行，请同步 git pull 并常驻重启以获得断线重连与过期消息合并保护（切勿仅手工改 /api/health）。`,
      `4. 验证：GET ${cleanUrl}/api/health 返回 ok=true、version="${VIGIL_VERSION}"、protocolVersion>=${expectedProtocolVersion}，且 GET ${cleanUrl}/api/admin/overview 中 snapshot.serverProtocolVersion>=${expectedProtocolVersion}。`,
    );
  }
  return lines.join('\n');
}

export function evaluateComponentVersion({
  serverUrl = '',
  serverVersion = '',
  serverProtocolVersion = 0,
  serverCapabilities = null,
  bridgeVersion = '',
  bridgeProtocolVersion = null,
  expectedProtocolVersion = VIGIL_PROTOCOL_VERSION,
} = {}) {
  const srvProto = normalizeProtocolVersion(serverProtocolVersion);
  const hasBridge = bridgeProtocolVersion !== null && bridgeProtocolVersion !== undefined;
  const brProto = hasBridge ? normalizeProtocolVersion(bridgeProtocolVersion) : null;
  const missingCapabilities =
    Array.isArray(serverCapabilities) && serverCapabilities.length > 0
      ? computeMissingCapabilities(serverCapabilities)
      : srvProto < expectedProtocolVersion
        ? [...VIGIL_CAPABILITIES]
        : [];

  const serverOutdated = !serverVersion || srvProto < expectedProtocolVersion;
  const clientOutdated = srvProto > expectedProtocolVersion;
  const bridgeOutdated = hasBridge && brProto < expectedProtocolVersion;

  let status = 'ok';
  let summary = `服务端与桥接协议版本已对齐（v${serverVersion || VIGIL_VERSION} · protocol v${srvProto || expectedProtocolVersion}）`;

  if (serverOutdated && bridgeOutdated) {
    status = 'both_outdated';
    summary = `服务端（protocol v${srvProto || 1}）与 PA Bridge（protocol v${brProto || 1}）均落后于 v${expectedProtocolVersion}，需同步升级。`;
  } else if (serverOutdated) {
    status = 'server_outdated';
    summary = serverVersion
      ? `服务端 ${serverVersion}（protocol v${srvProto || 1}）落后于当前 protocol v${expectedProtocolVersion}，缺少新版可靠性与定时拦截能力。`
      : `服务端缺少版本与实时中继协议字段，需要升级到 v${VIGIL_VERSION}（protocol v${expectedProtocolVersion}）。`;
  } else if (bridgeOutdated) {
    status = 'bridge_outdated';
    summary = `服务端协议已满足要求，但 PA Bridge（protocol v${brProto || 1}）落后于当前客户端期望（protocol v${expectedProtocolVersion}），建议更新并重启 bridge.mjs。`;
  } else if (clientOutdated) {
    status = 'client_outdated';
    summary = `服务端 protocol v${srvProto} 新于当前本地客户端（protocol v${expectedProtocolVersion}），建议更新本地脚本。`;
  }

  const needsUpgrade = status !== 'ok';
  const agentInstruction = needsUpgrade
    ? buildAgentUpgradeInstruction({
        serverUrl,
        status,
        serverVersion,
        serverProtocolVersion: srvProto,
        expectedProtocolVersion,
        bridgeVersion,
        bridgeProtocolVersion: brProto,
        missingCapabilities,
      })
    : '';

  return {
    status,
    needsUpgrade,
    serverVersion: String(serverVersion || ''),
    serverProtocolVersion: srvProto,
    expectedProtocolVersion,
    bridgeVersion: String(bridgeVersion || ''),
    bridgeProtocolVersion: brProto,
    missingCapabilities,
    summary,
    agentInstruction,
  };
}
