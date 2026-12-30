import { CLIENT_EXPECTED_PROTOCOL_VERSION, CLIENT_VIGIL_VERSION, type ServerVersionCompatibility } from './version';
import { extensionPages } from './extensionPages';
import { COMPANION_HEARTBEAT_INTERVAL_MS, DEFAULT_BRIDGE_PORT, DEFAULT_SERVER_PORT, DEFAULT_SERVER_URL, DEFAULT_BROWSER_BRIDGE_PORT } from '../../server/limits.js';
import { VIGIL_REPO_URL } from '../../server/version.mjs';

export function stripShellControlChars(raw: string): string {
  return String(raw || '')
    .replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ')
    .trim();
}

export function shellQuotePosix(raw: string): string {
  const clean = stripShellControlChars(raw);
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

export function shellQuotePowerShell(raw: string): string {
  const clean = stripShellControlChars(raw);
  // PowerShell treats ASCII single quote and Unicode smart single quotes as string delimiters
  return `'${clean.replace(/['\u2018\u2019\u201a\u201b]/g, (q) => `${q}${q}`)}'`;
}

export function normalizeDomainInput(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split('/')[0]
    .split('?')[0]
    .split('#')[0]
    .replace(/:\d+$/, '')
    .replace(/\.+$/, '');
}

export interface PaGuideContext {
  serverUrl: string;
  adminToken?: string;
  isLocal?: boolean;
}

export function isLoopbackServerUrl(raw: string): boolean {
  const clean = String(raw || '').trim();
  if (!clean) return true;
  try {
    const host = new URL(clean).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function buildServerDeployPrompt(): string {
  return `请在这台服务器上部署 VIGIL v${CLIENT_VIGIL_VERSION} 守护服务端：
1. 克隆仓库并进入目录：
   git clone ${VIGIL_REPO_URL} && cd vigil
2. 启动服务端（server/ 为零依赖 Node.js 20+，无需 npm install）：
   - Docker Compose（推荐）：docker compose up -d --build（数据持久化于 ./vigil-server-data）
   - Node 直接启动（Linux/macOS）：VIGIL_PORT=${DEFAULT_SERVER_PORT} VIGIL_AGENT_MODE=relay node server/index.mjs
   - Node 直接启动（Windows PowerShell）：$env:VIGIL_PORT='${DEFAULT_SERVER_PORT}'; $env:VIGIL_AGENT_MODE='relay'; node server/index.mjs
3. 将终端打印的访问地址与 6 位配对码（Pairing Code）发给我，用于完成客户端配对。
   - 若部署在公网，请配合 HTTPS 反向代理并设置 VIGIL_PUBLIC_URL、VIGIL_CORS_ORIGINS 与 VIGIL_TRUST_PROXY=1。
   - Docker 默认开启 VIGIL_QUIET_TOKENS=1，日志会隐藏 Admin Token；后续接入远程守护助手（Personal Agent）时，请从 ./vigil-server-data/state.json（或 server/data/state.json）读取 adminToken（切勿公开分享）。`;
}

export function buildServerUpdatePrompt(
  serverUrl: string,
  compat?: Pick<
    ServerVersionCompatibility,
    | 'status'
    | 'serverVersion'
    | 'serverProtocolVersion'
    | 'expectedProtocolVersion'
    | 'bridgeVersion'
    | 'bridgeProtocolVersion'
    | 'missingCapabilities'
  >,
): string {
  const cleanUrl = (stripShellControlChars(serverUrl) || DEFAULT_SERVER_URL).replace(/\/+$/, '');
  const expectedProto = compat?.expectedProtocolVersion || CLIENT_EXPECTED_PROTOCOL_VERSION;
  const quotedRepo = shellQuotePosix(VIGIL_REPO_URL);

  if (compat?.status === 'bridge_outdated') {
    const curBridge = compat.bridgeVersion
      ? `v${stripShellControlChars(compat.bridgeVersion)} (protocol v${compat.bridgeProtocolVersion || 1})`
      : `protocol v${compat.bridgeProtocolVersion || 1}`;
    return `[AGENT INSTRUCTION · 升级 VIGIL PA Bridge]
自动版本检查发现当前服务端（${cleanUrl}）协议已满足要求，但连接的 PA Relay Bridge 仍为旧版（当前 ${curBridge}，目标 v${CLIENT_VIGIL_VERSION} protocol v${expectedProto}）。请帮我更新并重启 PA Bridge：
1. 进入运行 vigil-pa-bridge 的 vigil 仓库并拉取最新代码（若无仓库则克隆 ${quotedRepo}）：
   git pull
2. 结束旧进程并按原有环境变量重启 server/bridge.mjs（支持 VIGIL_ADMIN_TOKEN 或最小权限 VIGIL_RELAY_TOKEN）：
   - Linux/macOS (Bash)：
     pkill -f 'server/bridge.mjs' || true
     VIGIL_SERVER_URL=${shellQuotePosix(cleanUrl)} VIGIL_ADMIN_TOKEN=<原令牌> VIGIL_AGENT_NAME=<你的名字> nohup node server/bridge.mjs > ~/.vigil/bridge.log 2>&1 &
   - Windows (PowerShell)：先结束旧 node server/bridge.mjs 进程，再设置 $env:VIGIL_SERVER_URL / $env:VIGIL_ADMIN_TOKEN / $env:VIGIL_AGENT_NAME 后运行 node server/bridge.mjs

${bridgePortHint}
3. 验证：读取本地 ~/.vigil/bridge-secret（或 VIGIL_BRIDGE_SECRET），携带请求头 X-Vigil-Bridge-Secret 请求 GET http://127.0.0.1:${DEFAULT_BRIDGE_PORT}/status，确认 connected=true 且 versionCheck.status="ok"（protocolVersion >= ${expectedProto}）。`;
  }

  const srvProto = compat?.serverProtocolVersion || 0;
  const curServerLabel = compat?.serverVersion
    ? `v${stripShellControlChars(compat.serverVersion)} (protocol v${srvProto || 1})`
    : '旧版本（缺少 /ws/relay 实时中继或 protocolVersion 字段）';
  const missingNote =
    compat?.missingCapabilities && compat.missingCapabilities.length > 0
      ? `\n缺失能力：${compat.missingCapabilities.join(', ')}`
      : '';
  const includeBridgeStep = compat?.status === 'both_outdated' || compat?.status === 'server_outdated';

  return `[AGENT INSTRUCTION · 升级 VIGIL 服务端${compat?.status === 'both_outdated' ? '与 PA Bridge' : ''}]
自动版本检查发现当前连接的 VIGIL 服务端（${cleanUrl}）版本落后：当前 ${curServerLabel}，客户端期望 v${CLIENT_VIGIL_VERSION} (protocol v${expectedProto})。${missingNote}
请帮我按以下步骤无损升级（保留现有配对凭据与规则数据，切勿覆盖现有 state.json）：
1. 如果当前目录来自 Git 仓库，直接拉取更新；如果是旧源码目录，可克隆最新仓库后把原 server/data（或 vigil-server-data）拷贝过去以保留现有配对凭据：
   git pull
   # 若不是 git 仓库：
   git clone ${quotedRepo} vigil-new
2. 使用 Docker 执行 docker compose up -d --build（会自动挂载并保留 ./vigil-server-data），或使用 Node.js 20+ 重启：
   - Linux/macOS：VIGIL_AGENT_MODE=relay node server/index.mjs
   - Windows PowerShell：$env:VIGIL_AGENT_MODE='relay'; node server/index.mjs${
     includeBridgeStep
       ? `\n3. 同步更新并重启运行中的 PA Bridge（node server/bridge.mjs），确保桥接端协议同样升至 protocol v${expectedProto}。`
       : ''
   }
${includeBridgeStep ? '4' : '3'}. 验证（切勿仅手工修改 /api/health，必须同步完整 server/ 目录含 store.mjs 与 version.mjs）：确认 GET ${cleanUrl}/api/health 返回 version="${CLIENT_VIGIL_VERSION}"、protocolVersion>=${expectedProto}，且携带管理员令牌请求 GET ${cleanUrl}/api/admin/overview 的 snapshot.serverProtocolVersion>=${expectedProto}。`;
}

export function buildPaConnectPrompt(ctx: PaGuideContext): string {
  const cleanUrl = (stripShellControlChars(ctx.serverUrl) || DEFAULT_SERVER_URL).replace(/\/+$/, '');
  const cleanToken = ctx.adminToken ? stripShellControlChars(ctx.adminToken) : '';
  const tokenHint = cleanToken
    ? `VIGIL_ADMIN_TOKEN=${shellQuotePosix(cleanToken)}`
    : `VIGIL_ADMIN_TOKEN=<从服务端启动日志，或 vigil-server-data/state.json / server/data/state.json 读取的 adminToken>`;
  const psUrl = shellQuotePowerShell(cleanUrl);
  const psToken = cleanToken
    ? shellQuotePowerShell(cleanToken)
    : `'<从 state.json 读取的 adminToken>'`;
  const loopbackNotice =
    ctx.isLocal || isLoopbackServerUrl(cleanUrl)
      ? `\n- 可达性提示：当前地址为本机回环（${cleanUrl}），仅同一台电脑上的 Agent 可直接访问；若你的 Agent 运行在云端、容器或独立虚拟机，请先部署自托管服务端（或配置安全内网穿透）并填入可达地址。`
      : '';

  return `你现在作为我的远程守护助手（数字家长）接入 VIGIL v${CLIENT_VIGIL_VERSION}（server/ 为零依赖 Node.js 20+，无需 npm install）。

【连接参数】
- VIGIL 服务地址：${cleanUrl}
- 管理员令牌：${tokenHint}（仅用于管理/规则操作；如只需中继对话，也可改用最小权限的 VIGIL_RELAY_TOKEN）${loopbackNotice}

【推荐方式：全出站 Relay Bridge（免公网入站，支持出口代理）】
1. 克隆仓库并启动 Bridge（用 --name 或 VIGIL_AGENT_NAME 传入你自己的名称，连接后 VIGIL 会自动显示）：
   - Linux/macOS (Bash)：
     git clone ${shellQuotePosix(VIGIL_REPO_URL)} && cd vigil && mkdir -p ~/.vigil
     VIGIL_SERVER_URL=${shellQuotePosix(cleanUrl)} \\
     ${tokenHint} \\
     VIGIL_AGENT_NAME=<你自己的名字> \\
     nohup node server/bridge.mjs --name <你自己的名字> > ~/.vigil/bridge.log 2>&1 &
   - Windows (PowerShell)：
     git clone ${shellQuotePowerShell(VIGIL_REPO_URL)}; cd vigil
     $env:VIGIL_SERVER_URL=${psUrl}; $env:VIGIL_ADMIN_TOKEN=${psToken}; $env:VIGIL_AGENT_NAME='<你自己的名字>'
     node server/bridge.mjs --name '<你自己的名字>'
   （常驻环境建议用 systemd / pm2 / 任务计划守护；Bridge 会自动跳过本机与私网地址的环境变量代理，仅隔离沙箱需额外附加 VIGIL_PROXY=主机:端口）

${bridgePortHint}
2. 自检连接与版本校验（本机控制端口 127.0.0.1:${DEFAULT_BRIDGE_PORT} 强制鉴权）：
   先读取 ~/.vigil/bridge-secret（Windows 为 %USERPROFILE%\\.vigil\\bridge-secret，或环境变量 VIGIL_BRIDGE_SECRET），在请求头附带 X-Vigil-Bridge-Secret，请求 GET http://127.0.0.1:${DEFAULT_BRIDGE_PORT}/status，确认 connected=true 且 versionCheck.status="ok"（若 needsUpgrade=true，按返回的 agentInstruction 升级服务端或重启 bridge.mjs）。
3. 实时唤醒通道（均需附带 X-Vigil-Bridge-Secret 请求头；载荷含 id、from、app、text、ts 及 inline 的 recentMessages / unansweredMessages / recentAudit 上下文）：
   - 推荐长轮询：GET http://127.0.0.1:${DEFAULT_BRIDGE_PORT}/wait?consumer=watch&timeout=30000（同一进程内按游标续传，历史有限，重启后请核对遗漏）
   - 或 SSE 持久推送：GET http://127.0.0.1:${DEFAULT_BRIDGE_PORT}/stream
   - 同时支持 VIGIL_LOCAL_HOOK_URL / VIGIL_ON_EVENT_CMD 即时回调，并异步写入 ~/.vigil/agent-events.log 与 ~/.vigil/agent-thread.jsonl
4. 首动直回与防重/非阻塞准则：
   - 短回复优先单次发送：通过 Bridge POST http://127.0.0.1:${DEFAULT_BRIDGE_PORT}/send 传 {"type":"reply","text":"..."}（可选 "replyTo" 与 "proposal"），或用 MCP 工具 vigil_reply_chat；系统会自动标记已读
   - 需要临时锁站（如“锁 example.com 1 分钟测试”）时，携带 Authorization: Bearer <adminToken> 调用 POST ${cleanUrl}/api/admin/domain（传 {"action":"block","domain":"example.com","minutes":1}，也支持 durationSeconds），或 MCP 工具 vigil_lock_or_allow_domain(minutes=1)，由服务端自动到期恢复并通知用户，切勿在对话回合里 sleep 阻塞等待
   - 收到“好了嘛”“咋这么慢”等催促消息时，先检查 superseded、recentMessages 与 recentAudit；若目标操作已完成或已到期，只需同步结果，严禁重复执行
   - 切勿在服务端返回 ok=true 前宣称规则已生效或已恢复；typing、seen、activity 与 reply_chunk 为可选能力。

【备选方式 A：stdio MCP 工具（推荐用于 Claude Desktop / Cursor / Codex）】
在 MCP 配置中挂载 server/mcp.mjs 的**绝对路径**（传入 VIGIL_SERVER_URL 与 VIGIL_ADMIN_TOKEN），共提供 29 个规则、毫秒等待、退出授权、身份声明与对话工具（含 vigil_wait_events、vigil_get_inbox、vigil_approve_quit、vigil_stream_chunk、vigil_set_agent_profile）。MCP 进程运行期间会自动每 ${COMPANION_HEARTBEAT_INTERVAL_MS / 1000} 秒发送认证联系心跳（失败自动重试），无需为普通心跳手动调用 vigil_discipline_heartbeat。仅在需要离线单项预授权时调用该工具，digest 取自 vigil_get_inbox 的 disciplineDigest，按事先授权填写 target 与 minutes（1–15），逐项核对 reports，需要撤回时传 revoke 编号。MCP 工具会自动读取 ~/.vigil/bridge-secret，无需手动拼请求头。

【备选方式 B：间歇唤醒 / 临时 VM 模式】
若你的 Agent 非常驻（如按分钟定时唤醒），可在服务端设置 VIGIL_AGENT_MODE=mcp_inbox；每次唤醒后先调用 vigil_get_inbox，合并 unansweredMessages，按消息 ID 去重并核对 recentAudit，以最新消息 ID 作为 vigil_reply_chat 的 replyTo；无待处理消息时直接退出本次唤醒。`;
}

export function buildManualCommands(ctx: PaGuideContext): {
  bridgeCmd: string;
  bridgeCmdPs: string;
  mcpConfigJson: string;
} {
  const cleanUrl = (stripShellControlChars(ctx.serverUrl) || DEFAULT_SERVER_URL).replace(/\/+$/, '');
  const cleanToken = ctx.adminToken ? stripShellControlChars(ctx.adminToken) : '';
  const tokShell = cleanToken ? shellQuotePosix(cleanToken) : '<从日志或state.json读取的adminToken>';
  const tokPs = cleanToken ? shellQuotePowerShell(cleanToken) : `'<从日志或state.json读取的adminToken>'`;
  const tokJson = cleanToken || '<从日志或state.json读取的adminToken>';

  const bridgeCmd = `git clone ${shellQuotePosix(VIGIL_REPO_URL)} && cd vigil && mkdir -p ~/.vigil\nVIGIL_SERVER_URL=${shellQuotePosix(cleanUrl)} \\\nVIGIL_ADMIN_TOKEN=${tokShell} \\\nVIGIL_AGENT_NAME=<你的Agent名称> \\\nnohup node server/bridge.mjs > ~/.vigil/bridge.log 2>&1 &`;

  const bridgeCmdPs = `git clone ${shellQuotePowerShell(VIGIL_REPO_URL)}; cd vigil\n$env:VIGIL_SERVER_URL=${shellQuotePowerShell(cleanUrl)}\n$env:VIGIL_ADMIN_TOKEN=${tokPs}\n$env:VIGIL_AGENT_NAME='<你的Agent名称>'\nnode server/bridge.mjs`;

  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        'vigil-parent': {
          command: 'node',
          args: ['/path/to/vigil/server/mcp.mjs'],
          env: {
            VIGIL_SERVER_URL: cleanUrl,
            VIGIL_ADMIN_TOKEN: tokJson,
          },
        },
      },
    },
    null,
    2,
  );


  return { bridgeCmd, bridgeCmdPs, mcpConfigJson };
}

export function buildRecoveryHandoverGuide(challenge: string): {
  command: string;
  prompt: string;
} {
  const command = `node server/pa-signer.mjs handover ${shellQuotePosix(challenge)}`;
  const prompt = `我需要更换或接续我的 VIGIL 守护密钥。请在已安装 Node.js 20+ 的 vigil 目录中使用你的新 PA 密钥对运行以下命令（提交后将进入 72 小时冷静期，期间原密钥可随时否决），并把输出的 handover1 接续包发给我：\n${command}`;
  return { command, prompt };
}

export function buildBridgeSetupPrompt(ctx: PaGuideContext, shell: 'bash' | 'ps' = 'ps'): string {
  const cmds = buildManualCommands(ctx);
  const cmdBlock = shell === 'ps' ? cmds.bridgeCmdPs : cmds.bridgeCmd;
  const secretPath =
    shell === 'ps' ? '%USERPROFILE%\\.vigil\\bridge-secret' : '~/.vigil/bridge-secret';
  return `[AGENT INSTRUCTION · 接入 VIGIL Relay Bridge]
请帮我在这台机器上启动并验证 VIGIL 全出站 WebSocket 中继（server/ 为零依赖 Node.js 20+）：
1. 运行以下命令启动 Bridge（若使用最小权限，也可改用 VIGIL_RELAY_TOKEN 替代 VIGIL_ADMIN_TOKEN；隔离沙箱请附加 VIGIL_PROXY=主机:端口）：
${cmdBlock}

${bridgePortHint}
2. 验证连接状态：读取本机 ${secretPath}（或环境变量 VIGIL_BRIDGE_SECRET），携带请求头 X-Vigil-Bridge-Secret 请求 GET http://127.0.0.1:${DEFAULT_BRIDGE_PORT}/status，确认 connected=true 且 versionCheck.status="ok"。
3. 启动后请告诉我 Bridge 进程状态、使用的 Agent 名称及 /status 返回的连接结果。`;
}

export function buildMcpSetupPrompt(ctx: PaGuideContext): string {
  const cmds = buildManualCommands(ctx);
  return `[AGENT INSTRUCTION · 配置 VIGIL stdio MCP]
请帮我将 VIGIL 的 stdio MCP 服务接入当前支持 MCP 的客户端（Claude Desktop / Cursor / Codex 等）：
1. 确认或克隆仓库：${VIGIL_REPO_URL}，并获取 server/mcp.mjs 的绝对路径（需 Node.js 20+，零依赖）。
2. 将以下配置合并到客户端的 MCP 配置文件中（把 /path/to/vigil/server/mcp.mjs 替换为真实绝对路径，不要覆盖已有其他 MCP 服务）：
${cmds.mcpConfigJson}
3. 如需启用 PA 独立私钥签名权威，请在仓库目录运行 node server/pa-signer.mjs init 并按提示配置公钥。
4. 重载 MCP 后调用 vigil_get_status（非常驻 Agent 可配合 vigil_get_inbox 定时唤醒），向我确认已成功连接并列出可用状态。`;
}

export function buildExtensionSetupPrompt(extensionPath: string, hasBridgeToken = false): string {
  const cleanPath = stripShellControlChars(extensionPath) || '<VIGIL 扩展目录>';
  const firefoxStore = extensionPages.find(entry => entry.id === 'firefox')!.store;
  const tokenNote = hasBridgeToken
    ? '提醒我在「偏好设置 → 浏览器扩展」点击「复制令牌」，自行粘贴到扩展弹窗并保存。不要读取或转发令牌。'
    : '待桌面端就绪后，提醒我在「偏好设置 → 浏览器扩展」复制令牌，自行粘贴到扩展弹窗并保存。不要读取或转发令牌。';
  return `[AGENT INSTRUCTION · 安装 VIGIL 浏览器扩展]
请协助我安装 VIGIL 扩展，在「偏好设置 → 浏览器扩展」选择浏览器。Firefox 可打开附加组件商店和管理页，Chrome / Edge 首次安装请复制管理页地址到浏览器，连接后可一键打开。
1. Chrome / Edge 在 chrome://extensions 或 edge://extensions 开启「开发者模式」，点击「加载已解压的扩展程序」，选择包含 manifest.json 的目录 ${cleanPath}。
2. Firefox 142+ 点击「打开 Firefox 附加组件商店」或访问 ${firefoxStore}，点击「添加到 Firefox」并确认权限；安装后由 Firefox 自动更新。已安装可跳过。仅在开发测试时展开「开发测试 · 临时加载 ZIP」，点「复制 ZIP 路径」，打开 about:debugging#/runtime/this-firefox，选择「临时载入附加组件」并粘贴路径；重启 Firefox 后需重新加载。
3. ${tokenNote}
4. 确认扩展弹窗显示已连接至本机桥接端口 127.0.0.1:${DEFAULT_BROWSER_BRIDGE_PORT}，且 VIGIL 设置页的「浏览器扩展」自检状态变为已连接。`;
}

const bridgePortHint = '以下地址使用默认端口。如设置了 VIGIL_BRIDGE_PORT，请使用实际监听端口。MCP 如已设置 VIGIL_BRIDGE_URL，请确认该地址指向同一 Bridge。';
