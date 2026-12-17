export const VIGIL_REPO_URL = 'https://github.com/Charlie929-dot/vigil.git';

export type LlmProviderId = 'openai' | 'deepseek' | 'openrouter' | 'anthropic_compat' | 'ollama' | 'custom';

export type LlmPersonaId = 'gentle' | 'clear' | 'minimal';

export interface LlmProviderTemplate {
  id: LlmProviderId;
  label: string;
  baseUrl: string;
  defaultModel: string;
  apiKeyOptional?: boolean;
  keyPlaceholder: string;
  hint: string;
}

export const LLM_PROVIDER_TEMPLATES: LlmProviderTemplate[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    keyPlaceholder: 'sk-...',
    hint: 'OpenAI 官方接口',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    keyPlaceholder: 'sk-...',
    hint: 'DeepSeek OpenAI 兼容接口',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    keyPlaceholder: 'sk-or-...',
    hint: '聚合多模型路由网关',
  },
  {
    id: 'anthropic_compat',
    label: 'Anthropic 兼容网关',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-3-5-haiku-latest',
    keyPlaceholder: 'sk-ant-...',
    hint: '支持 OpenAI 兼容协议的 Anthropic 网关地址',
  },
  {
    id: 'ollama',
    label: 'Ollama 本机',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:7b',
    apiKeyOptional: true,
    keyPlaceholder: '本机 Ollama 可留空（默认 ollama）',
    hint: '纯本机运行，无需云端 API Key',
  },
  {
    id: 'custom',
    label: '自定义 Base URL',
    baseUrl: '',
    defaultModel: '',
    keyPlaceholder: '填入服务商 API Key',
    hint: '任意兼容 /chat/completions 的接口',
  },
];

export const LLM_PERSONA_OPTIONS: Array<{
  id: LlmPersonaId;
  label: string;
  desc: string;
}> = [
  { id: 'gentle', label: '温和陪伴', desc: '鼓励为主，提醒柔和' },
  { id: 'clear', label: '原则清晰', desc: '温和有边界，按约定审批' },
  { id: 'minimal', label: '极简高效', desc: '短句直达，不啰嗦' },
];

export function detectLlmProviderTemplate(baseUrl: string): LlmProviderId {
  const clean = String(baseUrl || '').trim().toLowerCase().replace(/\/+$/, '');
  if (!clean) return 'openai';
  if (clean.includes('api.openai.com')) return 'openai';
  if (clean.includes('api.deepseek.com')) return 'deepseek';
  if (clean.includes('openrouter.ai')) return 'openrouter';
  if (clean.includes('anthropic.com')) return 'anthropic_compat';
  if (clean.includes('127.0.0.1:11434') || clean.includes('localhost:11434')) return 'ollama';
  return 'custom';
}

export function getUrlOrigin(raw: string): string {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  try {
    return new URL(clean).origin.toLowerCase();
  } catch {
    return '';
  }
}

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

export function buildServerDeployPrompt(): string {
  return `请在这台服务器上部署 VIGIL v2.2.0 守护服务端：
1. 克隆仓库并进入目录：
   git clone ${VIGIL_REPO_URL} && cd vigil
2. 启动服务端（server/ 为零依赖 Node.js 20+，无需 npm install）：
   - Docker 方式：docker compose up -d --build
   - Node 直接方式：VIGIL_PORT=47820 VIGIL_AGENT_MODE=relay node server/index.mjs
3. 将终端打印的访问地址与 6 位配对码（Pairing Code）发给我，用于完成第 1 步服务端配对；Admin Token 请先记好，下一步再交给你的 Personal Agent。`;
}

export function buildServerDeployCommands(): { dockerCmd: string; nodeCmd: string } {
  const quotedRepo = shellQuotePosix(VIGIL_REPO_URL);
  return {
    dockerCmd: `git clone ${quotedRepo} && cd vigil\ndocker compose up -d --build\ndocker compose logs -f`,
    nodeCmd: `git clone ${quotedRepo} && cd vigil\nVIGIL_PORT=47820 VIGIL_AGENT_MODE=relay node server/index.mjs`,
  };
}

export function buildServerUpdatePrompt(serverUrl: string): string {
  const cleanUrl = (stripShellControlChars(serverUrl) || 'http://127.0.0.1:47820').replace(/\/+$/, '');
  return `当前连接的 VIGIL 服务端（${cleanUrl}）仍为旧版本（缺少 /ws/relay 实时中继与状态接口），请帮我升级到 v2.2.0：
1. 如果当前目录来自 Git 仓库，直接拉取更新；如果是旧源码目录，可克隆最新仓库后把原 server/data（或 vigil-server-data）拷贝过去以保留现有配对凭据：
   git clone ${shellQuotePosix(VIGIL_REPO_URL)} vigil-new
2. 使用 Docker 执行 docker compose up -d --build，或使用 Node.js 20+ 执行：
   VIGIL_AGENT_MODE=relay node server/index.mjs
3. 验证 GET ${cleanUrl}/health 返回 version="2.2.0" 且包含 relay 字段。`;
}

export function buildPaConnectPrompt(ctx: PaGuideContext): string {
  const cleanUrl = (stripShellControlChars(ctx.serverUrl) || 'http://127.0.0.1:47820').replace(/\/+$/, '');
  const cleanToken = ctx.adminToken ? stripShellControlChars(ctx.adminToken) : '';
  const tokenHint = cleanToken
    ? `VIGIL_ADMIN_TOKEN=${shellQuotePosix(cleanToken)}`
    : `VIGIL_ADMIN_TOKEN=<服务端终端日志或 state.json 中的 adminToken>`;

  return `你现在作为我的「数字家长」接入 VIGIL v2.2.0（server/ 为零依赖 Node.js 20+，无需 npm install）。

【连接参数】
- VIGIL 服务地址：${cleanUrl}
- 管理员令牌：${tokenHint}

【推荐方式：全出站 Relay Bridge（免公网入站，支持出口代理）】
1. 克隆仓库并以后台常驻方式启动 Bridge（用 --name 或 VIGIL_AGENT_NAME 传入你自己的名称，连接后 VIGIL 会自动显示）：
   git clone ${shellQuotePosix(VIGIL_REPO_URL)} && cd vigil && mkdir -p ~/.vigil
   VIGIL_SERVER_URL=${shellQuotePosix(cleanUrl)} \\
   ${tokenHint} \\
   VIGIL_AGENT_NAME=<你自己的名字> \\
   nohup node server/bridge.mjs --name <你自己的名字> > ~/.vigil/bridge.log 2>&1 &
   （也可改用 systemd/进程守护管理，防止会话结束后退出；Bridge 会自动跳过本机/内网域名与私网 IP 的环境变量代理，仅隔离沙箱需额外附加 VIGIL_PROXY=主机:端口）
2. 自检连接状态：请求 GET http://127.0.0.1:47826/status ，确认 connected=true（若失败会返回具体 lastError）。
3. 实时唤醒通道（消息到达瞬间推送完整载荷，含 id、from、app、text、ts，以及 inline 的 recentMessages / unansweredMessages 上下文）：
   - 推荐使用 GET http://127.0.0.1:47826/wait?consumer=watch&timeout=30000（长轮询自动游标续传，重启与轮询间隙不丢消息）或 GET http://127.0.0.1:47826/stream（SSE 持久推送）秒级唤醒
   - 同时支持 VIGIL_LOCAL_HOOK_URL / VIGIL_ON_EVENT_CMD 即时回调，并异步写入 ~/.vigil/agent-events.log 与 ~/.vigil/agent-thread.jsonl
4. 首动直回（POST http://127.0.0.1:47826/send）：
   - 唤醒载荷已自带用户原话，短回复推荐首动单次发送 {"type":"reply","text":"..."}（可选 "replyTo" 与 "proposal"），系统会在回复时自动为用户标记已读
   - 需要调整规则、签发加时或审批应急时，可先安抚直回，处理完再发出跟进消息
   - typing、seen、activity 与 reply_chunk 为可选能力，适合耗时操作进度播报或长回复流式输出。

【备选方式：stdio MCP 工具】
在你的 MCP 配置中挂载 ./vigil/server/mcp.mjs（传入 VIGIL_SERVER_URL 与 VIGIL_ADMIN_TOKEN），提供 23 个规则、毫秒等待与对话工具（含 vigil_wait_events、vigil_stream_chunk、vigil_set_agent_profile）。`;
}

export function buildManualCommands(ctx: PaGuideContext): {
  bridgeCmd: string;
  mcpConfigJson: string;
  webhookEnv: string;
  updateServerCmd: string;
} {
  const cleanUrl = (stripShellControlChars(ctx.serverUrl) || 'http://127.0.0.1:47820').replace(/\/+$/, '');
  const cleanToken = ctx.adminToken ? stripShellControlChars(ctx.adminToken) : '';
  const tokShell = cleanToken ? shellQuotePosix(cleanToken) : '<服务端日志或state.json中的adminToken>';
  const tokJson = cleanToken || '<服务端日志或state.json中的adminToken>';

  const bridgeCmd = `git clone ${shellQuotePosix(VIGIL_REPO_URL)} && cd vigil && mkdir -p ~/.vigil\nVIGIL_SERVER_URL=${shellQuotePosix(cleanUrl)} \\\nVIGIL_ADMIN_TOKEN=${tokShell} \\\nVIGIL_AGENT_NAME=<你的Agent名称> \\\nnohup node server/bridge.mjs > ~/.vigil/bridge.log 2>&1 &`;

  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        'vigil-parent': {
          command: 'node',
          args: ['./vigil/server/mcp.mjs'],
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

  const webhookEnv = `VIGIL_AGENT_NAME=<你的Agent名称>\nVIGIL_AGENT_WEBHOOK_URL=http://127.0.0.1:3000/hooks/vigil\nVIGIL_AGENT_WEBHOOK_TOKEN=<可选鉴权Token>`;

  const updateServerCmd = `# 若已是此仓库目录\ngit pull\n# Docker 部署：\ndocker compose up -d --build\n# 或 Node.js 20+ 直接重启（保留原 server/data 配对状态）：\nVIGIL_AGENT_MODE=relay node server/index.mjs`;

  return { bridgeCmd, mcpConfigJson, webhookEnv, updateServerCmd };
}

export function buildRecoveryHandoverGuide(challenge: string): {
  command: string;
  prompt: string;
} {
  const command = `node server/pa-signer.mjs handover ${shellQuotePosix(challenge)}`;
  const prompt = `我需要更换或接续我的 VIGIL 守护密钥，请使用你的新 PA 密钥对在 vigil 目录运行以下命令，并把输出的 handover1 接续包发给我：\n${command}`;
  return { command, prompt };
}
