import { companionTools, dispatchLine } from './mcp-rpc.mjs';
import { checkedTools } from './assistant-catalog.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { signTempGrant } from './crypto.mjs';
import { createPaSigner, getDefaultPaKeysDir } from './pa-signer.mjs';
import { normalizeDomainList, normalizeProcessName, normalizeTasks, parseClockMinutes, RECOGNIZED_BROWSERS } from './policy.mjs';
import { VIGIL_PROTOCOL_VERSION, evaluateComponentVersion } from './version.mjs';
import { COMPANION_HEARTBEAT_INTERVAL_MS, DEFAULT_BRIDGE_PORT, DEFAULT_SERVER_URL } from './limits.js';

export const PA_OPERATING_INSTRUCTIONS = [
  'VIGIL Personal Agent 操作准则：',
  '0. 联系心跳由 mcp.mjs 适配器进程自动发送以确认外部助手可达；vigil_discipline_heartbeat 仅用于可选的离线单项预授权或撤回，普通心跳无需手动调用。',
  `1. 自动版本对齐：调用 vigil_get_status / vigil_get_inbox 时会自动返回 versionCheck（若直接请求本地 Bridge GET http://127.0.0.1:${DEFAULT_BRIDGE_PORT}/status（如配置 VIGIL_BRIDGE_URL 或 VIGIL_BRIDGE_PORT，请按此优先级使用实际地址或端口），需读取 ~/.vigil/bridge-secret 或 VIGIL_BRIDGE_SECRET 并附加 X-Vigil-Bridge-Secret 请求头）；若 versionCheck.needsUpgrade=true，请按 versionCheck.agentInstruction 升级服务端或重启 server/bridge.mjs（或将该指令告知用户）。`,
  '2. 禁止在对话回合中 sleep 计时：需要临时拦截某网站（如“锁 1 分钟测试”）时，直接调用 vigil_lock_or_allow_domain(action="block", domain=..., minutes=1, reply=...)，由服务端定时器自动到期恢复并通知用户。',
  '3. 防延迟催促重复执行：收到“好了嘛”“咋这么慢”等催促或迟到消息时，必须先检查事件中的 superseded、recentMessages 与 recentAudit；若目标操作已在最近审计记录中执行或已到期，只需如实同步结果，严禁重复执行第二遍。',
  '4. 先确认生效再回复：切勿在服务端返回 ok=true 之前宣称“已锁定/已恢复”；推荐优先在变更工具中同次传入 reply，或在拿到成功响应后再调用 vigil_reply_chat。',
  '5. 每次被唤醒或环境重建后先调用 vigil_get_inbox，合并 unansweredMessages，使用最新消息 ID 作为 replyTo。回复前核对是否已处理。',
].join('\n');

const SERVER_URL = (process.env.VIGIL_SERVER_URL || DEFAULT_SERVER_URL).replace(/\/$/, '');
const companion = process.env.VIGIL_COMPANION_TOKEN;
const ADMIN_TOKEN = companion || process.env.VIGIL_ADMIN_TOKEN || '';
export function resolveBridgeUrl(env) {
  if (env.VIGIL_BRIDGE_URL) return env.VIGIL_BRIDGE_URL.replace(/\/$/, '');
  const port = Number(env.VIGIL_BRIDGE_PORT ?? DEFAULT_BRIDGE_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid VIGIL_BRIDGE_PORT');
  return `http://127.0.0.1:${port}`;
}
const BRIDGE_URL = resolveBridgeUrl(process.env);
const PA_KEYS_DIR = process.env.VIGIL_PA_KEYS_DIR || '';

function resolveBridgeSecret() {
  const envSecret = String(process.env.VIGIL_BRIDGE_SECRET || '').trim();
  if (envSecret) return envSecret;
  try {
    const secretFile = path.join(os.homedir(), '.vigil', 'bridge-secret');
    if (fs.existsSync(secretFile)) {
      return fs.readFileSync(secretFile, 'utf8').trim();
    }
  } catch {
    // ignore
  }
  return '';
}

let cachedSigner = null;
function getLocalSigner() {
  if (cachedSigner) return cachedSigner;
  if (PA_KEYS_DIR) {
    cachedSigner = createPaSigner(PA_KEYS_DIR);
    return cachedSigner;
  }
  const defaultDir = getDefaultPaKeysDir();
  if (fs.existsSync(path.join(defaultDir, 'private.pem')) && fs.existsSync(path.join(defaultDir, 'public.pem'))) {
    cachedSigner = createPaSigner(defaultDir);
    return cachedSigner;
  }
  return null;
}

async function callAdmin(method, apiPath, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(`${SERVER_URL}${apiPath}`, {
      method,
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ADMIN_TOKEN}`,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const rawText = await res.text();
    let data;
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      throw new Error(`HTTP ${res.status}: ${rawText.trim().slice(0, 120) || 'Invalid JSON response'}`);
    }
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function inboxEvents(inbox, cursor) {
  const chats = inbox.unansweredMessages || [];
  const latestUserMessageId = chats.at(-1)?.id;
  return {
    ...inbox,
    via: 'inbox',
    cursor,
    events: chats.map((m) => ({
      ...m, type: 'chat', userMessageId: m.id, late: true, latestUserMessageId,
      ...(m.id === latestUserMessageId ? {} : { superseded: true, supersededBy: latestUserMessageId }),
    })),
  };
}

async function tryBridgeSend(payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const secret = resolveBridgeSecret();
    const headers = { 'Content-Type': 'application/json' };
    if (secret) headers['X-Vigil-Bridge-Secret'] = secret;
    const res = await fetch(`${BRIDGE_URL}/send`, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const data = await res.json();
    if (res.ok && data.ok) return data;
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function attachMcpVersionCheck(payload, snapshotLike = null) {
  const snap = snapshotLike || payload?.snapshot || payload || {};
  const agents = Array.isArray(payload?.relayPresence?.agents)
    ? payload.relayPresence.agents
    : Array.isArray(snap?.relayPresence?.agents)
      ? snap.relayPresence.agents
      : [];
  const outdatedBridge = agents.find(
    (a) => !Number.isFinite(Number(a?.protocolVersion)) || Number(a.protocolVersion) < VIGIL_PROTOCOL_VERSION,
  );
  const refAgent = outdatedBridge || agents[0] || null;
  const versionCheck = evaluateComponentVersion({
    serverUrl: SERVER_URL,
    serverVersion: snap.serverVersion || payload?.serverVersion || '',
    serverProtocolVersion: snap.serverProtocolVersion ?? payload?.serverProtocolVersion ?? 0,
    serverCapabilities: snap.serverCapabilities ?? payload?.serverCapabilities ?? null,
    bridgeVersion: refAgent?.bridgeVersion || '',
    bridgeProtocolVersion: refAgent ? refAgent.protocolVersion || 0 : null,
    expectedProtocolVersion: VIGIL_PROTOCOL_VERSION,
  });
  return { ...payload, versionCheck };
}

async function getCurrentOverview() {
  return callAdmin('GET', '/api/admin/overview');
}

export const TOOLS = checkedTools([
  {
    name: 'vigil_get_status',
    description:
      '获取用户当前电脑守护状态、活跃应用/网址、今日专注时长、应用组配额、遥测新鲜度校验（-5..30s 与策略哈希一致性）以及中继在线状态。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'vigil_get_inbox',
    description: '查看用户发来的待回复对话消息、最近聊天记录、遥测新鲜度与待审批紧急放行请求。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'vigil_wait_events',
    description: '通过本地 Bridge /wait 长轮询新消息或紧急请求。超时或连接失败时尝试查询服务端收件箱，重启后请核对未回复消息。',
    inputSchema: {
      type: 'object',
      properties: {
        after: { type: 'string', description: '可选上次返回的 cursor 序号或消息 ID，避免漏掉并发消息' },
        timeoutSeconds: { type: 'number', description: '最长等待秒数（默认 60，最大 120）' },
      },
    },
  },
  {
    name: 'vigil_stream_chunk',
    description: '长文流式可选工具：向桌面端逐段推送回复片段，完成后再调用 vigil_reply_chat；日常短回复直接单次调用 vigil_reply_chat 更快。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '本轮流式回复 ID' },
        delta: { type: 'string', description: '本次新增文本片段' },
        done: { type: 'boolean', description: '是否最后一段（可选）' },
      },
      required: ['id', 'delta'],
    },
  },
  {
    name: 'vigil_reply_chat',
    description:
      '首选回复入口：通过本地 PA Bridge 长连接首动直回用户（自动降级 HTTP），回复时自动将该用户消息标为已读，可附带签名提案并返回送达回执。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '回复给用户的自然语言内容' },
        replyTo: { type: 'string', description: '可选：回复的目标用户消息 ID' },
        proposal: {
          type: 'object',
          description:
            '可选签名提案，例如 { type: "group_grant", groupId: "ai-agents", extraMinutes: 15, allowOutsideHours: true } 或 { type: "allow_app", processName: "obsidian" }',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'vigil_send_message',
    description: '由 Personal Agent 主动向用户桌面端发送一条温和提醒或鼓励消息。',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
  {
    name: 'vigil_typing',
    description: '可选进度提示：耗时处理期间向桌面端发送“正在输入”指示（需 PA Bridge 在线）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'vigil_mark_seen',
    description: '可选回执工具：在暂缓回复的耗时操作前手动标记某条消息为“PA 已读”（直接调用 vigil_reply_chat 会自动标已读）。',
    inputSchema: {
      type: 'object',
      properties: { messageId: { type: 'string', description: '用户消息 ID' } },
    },
  },
  {
    name: 'vigil_set_activity',
    description: '向用户界面展示 PA 当前正在执行的状态，例如“正在核对今日专注记录…”。',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: '简短状态提示，传空字符串清空' } },
      required: ['text'],
    },
  },
  {
    name: 'vigil_preview_group_edit',
    description: '第一步（两步安全改规则）：预览指定应用组的修改前后差异，返回防并发覆盖的确认票据 ticket。',
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string' },
        minutes: { type: 'number' },
        start: { type: 'string', description: 'HH:mm' },
        end: { type: 'string', description: 'HH:mm' },
        label: { type: 'string' },
        apps: { type: 'array', items: { type: 'string' } },
      },
      required: ['groupId'],
    },
  },
  {
    name: 'vigil_commit_group_edit',
    description: '第二步（两步安全改规则）：凭预览 ticket 原子提交应用组修改（加排他锁、规则变更则拒绝覆盖）。',
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string' },
        ticket: { type: 'string', description: '由 vigil_preview_group_edit 返回的确认票据' },
        minutes: { type: 'number' },
        start: { type: 'string', description: 'HH:mm' },
        end: { type: 'string', description: 'HH:mm' },
        label: { type: 'string' },
        apps: { type: 'array', items: { type: 'string' } },
      },
      required: ['groupId', 'ticket'],
    },
  },
  {
    name: 'vigil_lock_or_allow_domain',
    description:
      '将某个网站域名加入拦截黑名单或允许学习白名单，立即生效。支持服务端托管的定时拦截：当 action="block" 且传入 minutes（或 durationSeconds）时，服务端会在到期后自动恢复原白名单/黑名单状态并通知用户，切勿在对话回合中 sleep 等待；支持同次传入 reply/replyTo 在生效后直接回复用户。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['allow', 'block', 'unallow', 'unblock'] },
        domain: { type: 'string', description: '域名，例如 example.com、bilibili.com 或 arxiv.org' },
        minutes: {
          type: 'number',
          description: '可选（仅 action="block" 生效）：定时拦截分钟数（1-1440，支持小数如 0.5）；到期后服务端自动恢复原规则',
        },
        durationSeconds: {
          type: 'number',
          description: '可选（仅 action="block" 生效）：按秒指定定时拦截时长（10-86400），优先级高于 minutes',
        },
        reason: { type: 'string', description: '可选：定时拦截原因说明' },
        notifyOnExpire: { type: 'boolean', description: '可选（默认 true）：定时拦截到期自动恢复时是否向用户发系统通知' },
        reply: { type: 'string', description: '可选：规则生效后同次发送给用户的回复' },
        replyTo: { type: 'string', description: '可选：回复的目标用户消息 ID' },
      },
      required: ['action', 'domain'],
    },
  },
  {
    name: 'vigil_grant',
    description:
      '首选一站式临时放行与奖励工具：按精准网站（domains）、单个应用（apps，支持含空格与括号如 "t3 code (beta)"）、应用组（groupId）、共享池奖励时间（sharedPool=true，按前台实际使用扣减并支持附带完成原因 reason）或宵禁通行证（curfew=true）签发；针对 apps/domains 可选传 bypassCurfew=true 使该单次临时放行在宵禁期间也生效，无需永久修改宵禁时间；可在同一次调用中通过 reply 顺带回复用户。',
    inputSchema: {
      type: 'object',
      properties: {
        domains: { type: 'array', items: { type: 'string' }, description: '精准放行 1-32 个网站域名或 URL（如 ["bilibili.com"]），不放开其他受限站点' },
        apps: { type: 'array', items: { type: 'string' }, description: '精准放行 1-32 个桌面进程名（如 ["discord", "t3 code (beta)"]）' },
        bypassCurfew: { type: 'boolean', description: '可选（默认 false）：当放行 apps 或 domains 时，是否允许该精准放行在夜间宵禁期间也生效，避免为了单个应用永久改动宵禁时间' },
        groupId: { type: 'string', description: '为指定应用组签发按实际使用扣减的加时' },
        sharedPool: { type: 'boolean', description: '为今日共享娱乐池追加奖励分钟数（按实际前台使用扣减，可跨午夜）' },
        curfew: { type: 'boolean', description: '签发夜间宵禁临时通行证' },
        minutes: { type: 'number', description: '放行或奖励分钟数（默认 30，范围 1-1440）' },
        reason: { type: 'string', description: '可选简短奖励来源说明（如 "MOOC 1+2"），会显示在客户端额度卡片上' },
        allowOutsideHours: { type: 'boolean', description: '仅对 groupId 生效：是否允许在开放时段外使用' },
        reply: { type: 'string', description: '可选：在同一次调用中一并发送给用户的聊天回复' },
        replyTo: { type: 'string', description: '可选：回复的目标用户消息 ID' },
      },
    },
  },
  {
    name: 'vigil_chat_history',
    description: '读取最近的对话消息记录（默认最近 20 条，支持筛选是否包含活动提示）。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '返回条数（1-200，默认 20）' },
        includeActivity: { type: 'boolean', description: '是否包含 activity 状态消息（默认 false）' },
      },
    },
  },
  {
    name: 'vigil_move_to_group',
    description: '原子地将一个或多个非浏览器应用移入指定受控应用组，或移回共享池（groupId="shared" 或 "legacy"），支持同次调用附带 reply。',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: '单个进程名（如 "discord"）' },
        apps: { type: 'array', items: { type: 'string' }, description: '多个进程名' },
        groupId: { type: 'string', description: '目标应用组 ID，或传 "shared" / "legacy" 移回共享池' },
        reply: { type: 'string', description: '可选：同次调用发送给用户的回复' },
        replyTo: { type: 'string' },
      },
      required: ['groupId'],
    },
  },
  {
    name: 'vigil_set_tasks',
    description: '更新签名策略中的学习计划清单（最多 24 项），客户端“一键汇报完成”弹窗会直接展示这些选项。',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: { type: 'array', items: { type: 'string' }, description: '学习里程碑列表，如 ["MOOC 1+2", "高数作业"]' },
        reply: { type: 'string', description: '可选：同次调用发送给用户的回复' },
        replyTo: { type: 'string' },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'vigil_grant_group_time',
    description: '为指定应用组签发绑定当前策略哈希的加时令牌（按实际使用扣减，可跨天）。',
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: '应用组 ID，例如 games、ai-agents' },
        extraMinutes: { type: 'number', description: '增加分钟数（5-180）' },
        allowOutsideHours: { type: 'boolean', description: '是否允许在开放时段外使用' },
        reply: { type: 'string', description: '可选：同次调用发送给用户的回复' },
        replyTo: { type: 'string' },
      },
      required: ['groupId', 'extraMinutes'],
    },
  },
  {
    name: 'vigil_grant_curfew_pass',
    description: '签发一张夜间宵禁临时通行证（curfew1:...）。',
    inputSchema: {
      type: 'object',
      properties: {
        minutes: { type: 'number', description: '通行证有效分钟数（5-240）' },
        reply: { type: 'string', description: '可选：同次调用发送给用户的回复' },
        replyTo: { type: 'string' },
      },
      required: ['minutes'],
    },
  },
  {
    name: 'vigil_approve_quit',
    description: '签发一张短时效托盘退出授权令（quit1:...，1-30 分钟有效），允许用户安全退出 VIGIL 桌面端或重置/切换权威。',
    inputSchema: {
      type: 'object',
      properties: {
        minutes: { type: 'number', description: '退出令有效分钟数（1-30，默认 10）' },
        reply: { type: 'string', description: '可选：同次调用发送给用户的回复' },
        replyTo: { type: 'string' },
      },
    },
  },
  {
    name: 'vigil_set_curfew',
    description: '调整夜间休息宵禁时间窗口。',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        weekdayStart: { type: 'string', description: 'HH:mm' },
        weekendStart: { type: 'string', description: 'HH:mm' },
        end: { type: 'string', description: 'HH:mm' },
      },
    },
  },
  {
    name: 'vigil_discipline_heartbeat',
    description: '可选的离线单项预授权心跳。digest 取自 inbox 的 disciplineDigest。仅按预授权传单项 target 与分钟数，省略目标不授权；普通联系心跳由外部助手适配器自动发送。返回离线记录，撤回传记录编号 revoke。',
    inputSchema: {type:'object',properties:{digest:{type:'string'},target:{type:'string'},minutes:{type:'integer',minimum:1,maximum:15},revoke:{type:'string'}},required:['digest']},
  },
  {
    name: 'vigil_decide_emergency',
    description: '外部助手收到申请先用 receive 确认收件并开始 60 秒审批，再用 approve 或 deny 决定。必须原样传入申请编号和目标。',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: { type: 'string' },
        target: { type: 'string' },
        decision: { type: 'string', enum: ['receive', 'approve', 'deny'] },
        minutes: { type: 'number', description: '批准放行分钟数（5-60，默认 30）' },
      },
      required: ['requestId', 'target', 'decision'],
    },
  },
  {
    name: 'vigil_manage_app',
    description:
      '管理单个桌面应用或浏览器规则：block_app（显式锁定任意应用或浏览器如 firefox/chrome，不影响其他临时放行）、unblock_app（解除显式锁定）、allow（加入工作白名单并解除锁定）、block（普通应用放入受限分组，浏览器自动加入 blockedApps）、remove（从全部规则移除）。若只需锁定单个应用/浏览器而不撤销其他放行，请使用 action="block_app"，不要调用 vigil_lock_now。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['allow', 'block', 'block_app', 'unblock_app', 'remove'],
          description: 'allow=加白名单 | block_app=显式锁定任意应用/浏览器(不撤销其他放行) | unblock_app=解除显式锁定 | block=放入受限分组(浏览器自动加入 blockedApps) | remove=移除全部规则',
        },
        processName: { type: 'string', description: '进程名，例如 firefox、chrome、orca、steam、t3 code (beta)' },
        groupId: { type: 'string', description: '当 action=block 且为非浏览器应用时可选目标分组 ID' },
        reply: { type: 'string', description: '可选：同次调用发送给用户的回复' },
        replyTo: { type: 'string', description: '可选：回复的目标用户消息 ID' },
      },
      required: ['action', 'processName'],
    },
  },
  {
    name: 'vigil_update_group',
    description: '直接修改指定应用组的开放时段与每日额度（推荐优先使用两步 preview/commit）。',
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string' },
        minutes: { type: 'number' },
        start: { type: 'string', description: 'HH:mm' },
        end: { type: 'string', description: 'HH:mm' },
        label: { type: 'string' },
      },
      required: ['groupId'],
    },
  },
  {
    name: 'vigil_lock_now',
    description:
      '收回临时放行令牌：可传 grantId 精准收回单条放行，或传 scope（temp / groups / bonus）按类别收回；不传 grantId 且 scope=all（默认）时会收回全部活跃放行并恢复常规锁定。注意：若只是想锁定某个应用或浏览器（如 firefox）而不影响其他已放行应用，请改用 vigil_manage_app(action="block_app")，不要调用 vigil_lock_now。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['all', 'temp', 'groups', 'bonus'],
          description: '收回范围（默认 all 会清空全部活跃放行；仅撤销单条请传 grantId；仅锁定单个应用/浏览器请改用 vigil_manage_app 的 block_app）',
        },
        grantId: { type: 'string', description: '仅收回指定临时放行 ID（优先级高于 scope，不影响其他放行）' },
        reason: { type: 'string' },
        reply: { type: 'string', description: '可选：同次调用发送给用户的回复' },
        replyTo: { type: 'string' },
      },
    },
  },
  {
    name: 'vigil_set_agent_profile',
    description: '由 Personal Agent 主动声明或更新自己在 VIGIL 中显示的名称（连接 Relay Bridge 时也会通过 name 自动同步）。',
    inputSchema: {
      type: 'object',
      properties: {
        agentName: { type: 'string', description: 'Personal Agent 显示名称' },
      },
      required: ['agentName'],
    },
  },
  {
    name: 'vigil_authority_enroll',
    description: '将 PA 本机生成的独立 ECDSA 公钥注册到服务器，开启“中继无私钥”零信任模式（需配置 VIGIL_PA_KEYS_DIR）。',
    inputSchema: {
      type: 'object',
      properties: { agentName: { type: 'string' } },
    },
  },
  {
    name: 'vigil_recovery_handover',
    description: '使用新 PA 的本地密钥对桌面端 72 小时接续挑战码生成自签名 handover1 接续包。',
    inputSchema: {
      type: 'object',
      properties: { challenge: { type: 'string' } },
      required: ['challenge'],
    },
  },
  {
    name: 'vigil_recovery_veto',
    description: '使用当前 PA 的本地私钥对异常 72 小时密钥接续签发一票否决（veto1:...）。',
    inputSchema: {
      type: 'object',
      properties: {
        challenge: { type: 'string' },
        candidateFingerprint: { type: 'string' },
      },
      required: ['challenge', 'candidateFingerprint'],
    },
  },
]);

async function maybeSendReply(args) {
  const text = String(args?.reply || '').trim();
  if (!text) return null;
  const payload = { type: 'reply', id: `pa-${crypto.randomUUID()}`, text };
  if (args.replyTo || args.reply_to) {
    payload.replyTo = String(args.replyTo || args.reply_to);
  }
  const viaBridge = await tryBridgeSend(payload);
  if (viaBridge) return { ok: true, via: 'relay', ...viaBridge };
  return callAdmin('POST', '/api/admin/reply', { text, replyTo: payload.replyTo, replyId: payload.id });
}

async function deliverSignedVerdict(token, adminFallbackPath) {
  const viaBridge = await tryBridgeSend({ type: 'verdict', token });
  if (viaBridge) return { ok: true, via: 'relay_pa_signed', token, ...viaBridge };
  return callAdmin('POST', adminFallbackPath, { token });
}

async function publishPaSignedPolicyMutation(mutatePolicyFn, auditTitle, auditDetail = '') {
  const signer = getLocalSigner();
  const overview = await getCurrentOverview();
  const snap = overview.snapshot;
  const nextPolicy = structuredClone(snap.policy);
  mutatePolicyFn(nextPolicy);
  const nextRevision = (snap.signedPolicy?.revision || 1) + 1;
  const envelope = signer.signPolicy(nextPolicy, nextRevision);
  const viaBridge = await tryBridgeSend({
    type: 'policy_envelope',
    envelope,
    auditTitle,
    auditDetail,
  });
  if (viaBridge) return { ok: true, via: 'relay_pa_signed', ...viaBridge };
  return callAdmin('POST', '/api/admin/signed-envelope', { envelope, auditTitle, auditDetail });
}

async function runTool(name, args = {}) {
  if (companion) {
    if (name !== 'vigil_request') throw new Error('Companion 仅可使用 vigil_request');
    return callAdmin('POST', '/api/companion', args);
  }
  const signer = getLocalSigner();

  switch (name) {
    case 'vigil_get_status': {
      const overview = await getCurrentOverview();
      return attachMcpVersionCheck(overview, overview?.snapshot);
    }

    case 'vigil_get_inbox': {
      const inbox = await callAdmin('GET', '/api/admin/inbox');
      return attachMcpVersionCheck(inbox);
    }

    case 'vigil_wait_events': {
      const timeoutSecs = Math.max(1, Math.min(120, Number(args.timeoutSeconds || 60) || 60));
      const timeoutMs = Math.round(timeoutSecs * 1000);
      const qs = new URLSearchParams({ timeout: String(timeoutMs) });
      if (args.after !== undefined && args.after !== null && String(args.after).trim()) {
        qs.set('after', String(args.after).trim());
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs + 5000);
      try {
        const secret = resolveBridgeSecret();
        const headers = secret ? { 'X-Vigil-Bridge-Secret': secret } : {};
        const res = await fetch(`${BRIDGE_URL}/wait?${qs.toString()}`, { headers, redirect: 'error', signal: ctrl.signal });
        const data = await res.json();
        if (res.ok && data.ok) {
          if (!data.timeout) return { via: 'relay_wait', ...data };
          // A healthy local HTTP listener can outlive the upstream socket.
          const inbox = await callAdmin('GET', '/api/admin/inbox').catch(() => null);
          if (!inbox?.unansweredMessages?.length) return { via: 'relay_wait', ...data };
          return inboxEvents(inbox, data.cursor);
        }
      } catch {
        // Fallback to HTTP inbox if local bridge is unavailable
      } finally {
        clearTimeout(timer);
      }
      return inboxEvents(await callAdmin('GET', '/api/admin/inbox'), args.after);
    }

    case 'vigil_stream_chunk': {
      const viaBridge = await tryBridgeSend({
        type: 'reply_chunk',
        id: String(args.id || `stream-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`),
        delta: String(args.delta || ''),
        done: Boolean(args.done),
      });
      return {
        ok: Boolean(viaBridge),
        via: viaBridge ? 'relay_stream' : 'bridge_unavailable',
      };
    }

    case 'vigil_typing': {
      const viaBridge = await tryBridgeSend({ type: 'typing' });
      if (viaBridge) return { ok: true, via: 'relay' };
      return callAdmin('POST', '/api/admin/presence', { kind: 'typing' });
    }

    case 'vigil_mark_seen': {
      const viaBridge = await tryBridgeSend({ type: 'seen', id: args.messageId || '' });
      if (viaBridge) return { ok: true, via: 'relay' };
      return callAdmin('POST', '/api/admin/presence', { kind: 'seen', messageId: args.messageId || '' });
    }

    case 'vigil_set_activity': {
      const viaBridge = await tryBridgeSend({ type: 'activity', text: args.text || '' });
      if (viaBridge) return { ok: true, via: 'relay' };
      return callAdmin('POST', '/api/admin/presence', { kind: 'activity', text: args.text || '' });
    }

    case 'vigil_reply_chat': {
      const replyTo = args.replyTo || args.reply_to ? String(args.replyTo || args.reply_to).trim() : '';
      const replyId = `pa-${crypto.randomUUID()}`;
      const viaBridge = await tryBridgeSend({
        type: 'reply',
        id: replyId,
        text: args.text,
        proposal: args.proposal,
        ...(replyTo ? { replyTo } : {}),
      });
      if (viaBridge) {
        return {
          ok: true,
          via: 'relay',
          delivered: viaBridge.delivered,
          queued: viaBridge.queued,
          latencyMs: viaBridge.latencyMs,
        };
      }
      return callAdmin('POST', '/api/admin/reply', {
        replyId,
        text: args.text,
        proposal: args.proposal,
        ...(replyTo ? { replyTo } : {}),
      });
    }

    case 'vigil_send_message': {
      const viaBridge = await tryBridgeSend({
        type: 'reply',
        text: args.text,
        clearPending: false,
        proactive: true,
      });
      if (viaBridge) return { ok: true, via: 'relay', ...viaBridge };
      return callAdmin('POST', '/api/admin/message', { text: args.text, clearPending: false });
    }

    case 'vigil_preview_group_edit':
      return callAdmin('POST', '/api/admin/group-edit/preview', args);

    case 'vigil_commit_group_edit': {
      if (signer) {
        const preview = await callAdmin('POST', '/api/admin/group-edit/preview', args);
        if (preview.ticket !== args.ticket) {
          throw new Error('Preview ticket mismatch — policy changed since preview');
        }
        return publishPaSignedPolicyMutation(
          (p) => {
            const afterApps = Array.isArray(preview.after?.apps)
              ? preview.after.apps.map((a) => normalizeProcessName(a)).filter(Boolean)
              : [];
            p.appGroups = p.appGroups.map((g) => {
              if (g.id === args.groupId) return { ...g, ...preview.after };
              if (!afterApps.length) return g;
              return { ...g, apps: g.apps.filter((a) => !afterApps.includes(normalizeProcessName(a))) };
            });
          },
          `更新应用组 · ${preview.after.label}`,
          `${preview.after.start}–${preview.after.end} · 每日 ${preview.after.minutes} 分钟`,
        );
      }
      return callAdmin('POST', '/api/admin/group-edit/commit', args);
    }

    case 'vigil_lock_or_allow_domain': {
      const wantsTimedBlock =
        args.action === 'block' &&
        ((Number.isFinite(Number(args.minutes)) && Number(args.minutes) > 0) ||
          (Number.isFinite(Number(args.durationMinutes)) && Number(args.durationMinutes) > 0) ||
          (Number.isFinite(Number(args.durationSeconds)) && Number(args.durationSeconds) > 0));
      let result;
      if (signer) {
        if (wantsTimedBlock) {
          throw new Error(
            'PA 独立签名模式下服务端无私钥自动恢复策略，无法使用服务端定时拦截；请手动签发拦截并在到期后解除，或切回服务端签名模式。',
          );
        }
        if (!['allow', 'block', 'unallow', 'unblock'].includes(args.action)) {
          throw new Error(`无效域名操作：${args.action}`);
        }
        const [cleanDomain] = normalizeDomainList([String(args.domain || '')]);
        if (!cleanDomain) throw new Error('无效域名');
        result = await publishPaSignedPolicyMutation(
          (p) => {
            if (args.action === 'allow') {
              p.blockedDomains = p.blockedDomains.filter((d) => d !== cleanDomain);
              if (!p.allowedDomains.includes(cleanDomain)) p.allowedDomains.push(cleanDomain);
            } else if (args.action === 'block') {
              p.allowedDomains = p.allowedDomains.filter((d) => d !== cleanDomain);
              if (!p.blockedDomains.includes(cleanDomain)) p.blockedDomains.push(cleanDomain);
            } else if (args.action === 'unallow') {
              p.allowedDomains = p.allowedDomains.filter((d) => d !== cleanDomain);
            } else if (args.action === 'unblock') {
              p.blockedDomains = p.blockedDomains.filter((d) => d !== cleanDomain);
            }
          },
          `网站规则更新 · ${cleanDomain} (${args.action})`,
        );
      } else {
        result = await callAdmin('POST', '/api/admin/domain', {
          action: args.action,
          domain: args.domain,
          ...(args.minutes !== undefined ? { minutes: args.minutes } : {}),
          ...(args.durationMinutes !== undefined ? { durationMinutes: args.durationMinutes } : {}),
          ...(args.durationSeconds !== undefined ? { durationSeconds: args.durationSeconds } : {}),
          ...(args.reason !== undefined ? { reason: args.reason } : {}),
          ...(args.notifyOnExpire !== undefined ? { notifyOnExpire: args.notifyOnExpire } : {}),
        });
      }
      const replyRes = await maybeSendReply(args);
      return replyRes ? { ...result, reply: replyRes } : result;
    }

    case 'vigil_grant': {
      const rawMins = Number(args.minutes ?? 30);
      if (!Number.isFinite(rawMins) || rawMins <= 0) {
        throw new Error('无效分钟数（范围 1-1440）');
      }
      const minutes = Math.max(1, Math.min(1440, Math.round(rawMins)));
      const domains = Array.isArray(args.domains) ? args.domains : [];
      const apps = Array.isArray(args.apps) ? args.apps : [];
      const groupId = args.groupId ? String(args.groupId).trim() : '';
      const sharedPool = Boolean(args.sharedPool || args.all);
      const curfew = Boolean(args.curfew);
      const bypassCurfew = Boolean(args.bypassCurfew);
      const reason = String(args.reason || '').trim();
      if (!domains.length && !apps.length && !groupId && !sharedPool && !curfew) {
        throw new Error('请至少指定一个目标：domains、apps、groupId、sharedPool=true 或 curfew=true');
      }
      const results = [];
      if (domains.length) {
        if (signer) {
          const g = signTempGrant(signer.identity, { kind: 'domain', targets: domains, minutes, bypassCurfew });
          results.push({ kind: 'temp_domain', grant: g, ...(await deliverSignedVerdict(g.token, '/api/admin/temp-grant')) });
        } else {
          results.push({
            kind: 'temp_domain',
            ...(await callAdmin('POST', '/api/admin/temp-grant', { kind: 'domain', targets: domains, minutes, bypassCurfew })),
          });
        }
      }
      if (apps.length) {
        if (signer) {
          const g = signTempGrant(signer.identity, { kind: 'app', targets: apps, minutes, bypassCurfew });
          results.push({ kind: 'temp_app', grant: g, ...(await deliverSignedVerdict(g.token, '/api/admin/temp-grant')) });
        } else {
          results.push({
            kind: 'temp_app',
            ...(await callAdmin('POST', '/api/admin/temp-grant', { kind: 'app', targets: apps, minutes, bypassCurfew })),
          });
        }
      }
      if (groupId) {
        if (signer) {
          const overview = await getCurrentOverview();
          const digest = overview.snapshot.signedPolicy?.digest || '';
          const g = signer.signGroupGrant({
            configDigest: digest,
            groupId,
            extraMinutes: minutes,
            allowOutsideHours: Boolean(args.allowOutsideHours),
          });
          results.push({ kind: 'group', grant: g, ...(await deliverSignedVerdict(g.token, '/api/admin/signed-grant')) });
        } else {
          const hasReply = Boolean(String(args?.reply || '').trim());
          results.push({
            kind: 'group',
            ...(await callAdmin('POST', '/api/admin/grant', {
              groupId,
              extraMinutes: minutes,
              allowOutsideHours: Boolean(args.allowOutsideHours),
              ...(bypassCurfew ? { bypassCurfew: true } : {}),
              suppressAutoMessage: hasReply,
            })),
          });
        }
      }
      if (sharedPool) {
        if (signer) {
          const g = signer.signBonusGrant({ extraMinutes: minutes, reason });
          results.push({ kind: 'bonus', grant: g, ...(await deliverSignedVerdict(g.token, '/api/admin/bonus-grant')) });
        } else {
          results.push({ kind: 'bonus', ...(await callAdmin('POST', '/api/admin/bonus-grant', { extraMinutes: minutes, reason })) });
        }
      }
      if (curfew) {
        if (signer) {
          const token = signer.signCurfewPass(minutes);
          results.push({ kind: 'curfew', ...(await deliverSignedVerdict(token, '/api/admin/signed-curfew-pass')) });
        } else {
          results.push({ kind: 'curfew', ...(await callAdmin('POST', '/api/admin/curfew-pass', { minutes })) });
        }
      }
      const replyResult = await maybeSendReply(args);
      return { ok: true, results, ...(replyResult ? { replyResult } : {}) };
    }

    case 'vigil_chat_history': {
      const limit = Math.max(1, Math.min(200, Number(args.limit || 20) || 20));
      const inc = args.includeActivity ? '1' : '0';
      return callAdmin('GET', `/api/admin/chat-history?limit=${limit}&includeActivity=${inc}`);
    }

    case 'vigil_move_to_group': {
      const apps = Array.isArray(args.apps) ? args.apps : args.app ? [args.app] : [];
      const cleanApps = Array.from(new Set(apps.map((a) => normalizeProcessName(a)).filter(Boolean)));
      if (!cleanApps.length) throw new Error('请提供至少一个进程名');
      const badBrowser = cleanApps.find((a) => RECOGNIZED_BROWSERS.has(a));
      if (badBrowser) throw new Error(`浏览器 ${badBrowser} 不能移入应用组`);
      const target = String(args.groupId || '').trim();
      const toShared = target === 'legacy' || target === 'shared' || target === '';
      let res;
      if (signer) {
        res = await publishPaSignedPolicyMutation(
          (p) => {
            const dest = toShared ? null : p.appGroups.find((g) => g.id === target);
            if (!toShared && !dest) throw new Error(`未找到应用组 ${target}`);
            for (const g of p.appGroups) {
              if (!dest || g.id !== dest.id) {
                g.apps = g.apps.filter((a) => !cleanApps.includes(normalizeProcessName(a)));
              }
            }
            if (dest) {
              p.allowed = p.allowed.filter((a) => !cleanApps.includes(normalizeProcessName(a)));
              for (const a of cleanApps) {
                if (!dest.apps.some((x) => normalizeProcessName(x) === a)) dest.apps.push(a);
              }
            }
          },
          `移动应用分组 · ${cleanApps.join(', ')}`,
          `目标：${toShared ? '共享额度池' : target}`,
        );
      } else {
        res = await callAdmin('POST', '/api/admin/move-to-group', { apps: cleanApps, groupId: target });
      }
      const replyResult = await maybeSendReply(args);
      return { ...res, ...(replyResult ? { replyResult } : {}) };
    }

    case 'vigil_set_tasks': {
      const tasks = normalizeTasks(args.tasks);
      let res;
      if (signer) {
        res = await publishPaSignedPolicyMutation(
          (p) => {
            p.tasks = tasks;
          },
          '更新今日学习计划清单',
          tasks.length ? tasks.join(' · ') : '已清空学习清单',
        );
      } else {
        res = await callAdmin('POST', '/api/admin/tasks', { tasks });
      }
      const replyResult = await maybeSendReply(args);
      return { ...res, tasks, ...(replyResult ? { replyResult } : {}) };
    }

    case 'vigil_grant_group_time': {
      let res;
      if (signer) {
        const overview = await getCurrentOverview();
        const digest = overview.snapshot.signedPolicy?.digest || '';
        const grant = signer.signGroupGrant({
          configDigest: digest,
          groupId: args.groupId,
          extraMinutes: Number(args.extraMinutes || 15),
          allowOutsideHours: Boolean(args.allowOutsideHours),
        });
        res = { grant, ...(await deliverSignedVerdict(grant.token, '/api/admin/signed-grant')) };
      } else {
        const hasReply = Boolean(String(args?.reply || '').trim());
        res = await callAdmin('POST', '/api/admin/grant', { ...args, suppressAutoMessage: hasReply });
      }
      const replyResult = await maybeSendReply(args);
      return { ...res, ...(replyResult ? { replyResult } : {}) };
    }

    case 'vigil_grant_curfew_pass': {
      let res;
      if (signer) {
        const token = signer.signCurfewPass(args.minutes || 30);
        res = await deliverSignedVerdict(token, '/api/admin/signed-curfew-pass');
      } else {
        res = await callAdmin('POST', '/api/admin/curfew-pass', { minutes: args.minutes || 30 });
      }
      const replyResult = await maybeSendReply(args);
      return { ...res, ...(replyResult ? { replyResult } : {}) };
    }

    case 'vigil_approve_quit': {
      let res;
      if (signer) {
        const token = signer.signQuitPass(args.minutes || 10);
        res = await deliverSignedVerdict(token, '/api/admin/signed-quit');
      } else {
        res = await callAdmin('POST', '/api/admin/quit-pass', { minutes: args.minutes || 10 });
      }
      const replyResult = await maybeSendReply(args);
      return { ...res, ...(replyResult ? { replyResult } : {}) };
    }

    case 'vigil_set_curfew': {
      if (signer) {
        return publishPaSignedPolicyMutation(
          (p) => {
            const nextCurfew = { ...p.curfew };
            if (args.enabled !== undefined) nextCurfew.enabled = Boolean(args.enabled);
            for (const f of ['weekdayStart', 'weekendStart', 'end']) {
              if (args[f] !== undefined) {
                if (typeof args[f] !== 'string' || parseClockMinutes(args[f]) < 0) {
                  throw new Error(`无效的宵禁时间 ${f}（需 HH:mm）`);
                }
                nextCurfew[f] = args[f].trim();
              }
            }
            p.curfew = nextCurfew;
          },
          'Personal Agent 调整了夜间休息时间',
        );
      }
      return callAdmin('POST', '/api/admin/policy', { curfew: args });
    }

    case 'vigil_discipline_heartbeat':
      return callAdmin('POST','/api/admin/discipline',signer ? {token:signer.discipline(args)} : args);
    case 'vigil_decide_emergency': {
      if (signer) {
        const token = signer.signEmergency({
          target: args.target,
          requestId: args.requestId,
          decision: args.decision,
          minutes: args.minutes,
        });
        const viaBridge = await tryBridgeSend({ type: 'verdict', token });
        if (viaBridge) return { ok: true, via: 'relay_pa_signed', token, ...viaBridge };
        return callAdmin('POST', '/api/admin/signed-emergency', { token });
      }
      return callAdmin(
        'POST',
        `/api/admin/emergency/${encodeURIComponent(args.requestId)}/decide`,
        { target: args.target, decision: args.decision, minutes: args.minutes },
      );
    }

    case 'vigil_manage_app': {
      if (!['allow', 'block', 'block_app', 'unblock_app', 'remove'].includes(args.action)) {
        throw new Error(`无效应用操作：${args.action}`);
      }
      const proc = normalizeProcessName(String(args.processName || ''));
      if (!proc) throw new Error('无效进程名');
      let res;
      if (signer) {
        res = await publishPaSignedPolicyMutation((p) => {
          if (!Array.isArray(p.blockedApps)) p.blockedApps = [];
          const isBrowser = RECOGNIZED_BROWSERS.has(proc);
          if (args.action === 'allow') {
            p.patterns = p.patterns.filter((x) => normalizeProcessName(x) !== proc);
            p.blockedApps = p.blockedApps.filter((x) => normalizeProcessName(x) !== proc);
            p.appGroups = p.appGroups.map((g) => ({ ...g, apps: g.apps.filter((a) => normalizeProcessName(a) !== proc) }));
            if (!p.allowed.some((x) => normalizeProcessName(x) === proc)) p.allowed.push(proc);
          } else if (args.action === 'block_app' || (args.action === 'block' && isBrowser)) {
            p.allowed = p.allowed.filter((x) => normalizeProcessName(x) !== proc);
            if (!p.blockedApps.some((x) => normalizeProcessName(x) === proc)) p.blockedApps.push(proc);
          } else if (args.action === 'unblock_app') {
            p.blockedApps = p.blockedApps.filter((x) => normalizeProcessName(x) !== proc);
          } else if (args.action === 'block') {
            p.allowed = p.allowed.filter((x) => normalizeProcessName(x) !== proc);
            p.blockedApps = p.blockedApps.filter((x) => normalizeProcessName(x) !== proc);
            const g = args.groupId ? p.appGroups.find((x) => x.id === args.groupId) : p.appGroups[0];
            if (g) {
              for (const other of p.appGroups) {
                if (other.id !== g.id) {
                  other.apps = other.apps.filter((a) => normalizeProcessName(a) !== proc);
                }
              }
              if (!g.apps.some((a) => normalizeProcessName(a) === proc)) g.apps.push(proc);
            } else if (!p.patterns.some((x) => normalizeProcessName(x) === proc)) {
              p.patterns.push(proc);
            }
          } else if (args.action === 'remove') {
            p.allowed = p.allowed.filter((x) => normalizeProcessName(x) !== proc);
            p.patterns = p.patterns.filter((x) => normalizeProcessName(x) !== proc);
            p.blockedApps = p.blockedApps.filter((x) => normalizeProcessName(x) !== proc);
            p.appGroups = p.appGroups.map((g) => ({ ...g, apps: g.apps.filter((a) => normalizeProcessName(a) !== proc) }));
          }
        }, `应用规则更新 · ${proc} (${args.action})`);
      } else {
        res = await callAdmin('POST', '/api/admin/app', {
          action: args.action,
          processName: args.processName,
          ...(args.groupId ? { groupId: args.groupId } : {}),
        });
      }
      const replyResult = await maybeSendReply(args);
      return { ...res, ...(replyResult ? { replyResult } : {}) };
    }

    case 'vigil_update_group': {
      if (signer) {
        return publishPaSignedPolicyMutation((p) => {
          const group = p.appGroups.find((g) => g.id === args.groupId);
          if (!group) throw new Error(`未找到应用组 ${args.groupId}`);
          if (args.minutes !== undefined) {
            const m = Number(args.minutes);
            if (!Number.isFinite(m) || m < 0 || m > 1440) throw new Error('无效分钟数（0-1440）');
            group.minutes = Math.round(m);
          }
          if (typeof args.start === 'string') {
            if (parseClockMinutes(args.start) < 0) throw new Error('无效开始时间（需 HH:mm）');
            group.start = args.start.trim();
          }
          if (typeof args.end === 'string') {
            if (parseClockMinutes(args.end) < 0) throw new Error('无效结束时间（需 HH:mm）');
            group.end = args.end.trim();
          }
          if (typeof args.label === 'string' && args.label.trim()) {
            group.label = args.label.trim().slice(0, 40);
          }
        }, `更新应用组 · ${args.groupId}`);
      }
      return callAdmin('POST', '/api/admin/group', args);
    }

    case 'vigil_lock_now': {
      const scope = args.grantId ? `id:${args.grantId}` : String(args.scope || 'all');
      let res;
      if (signer) {
        const token = signer.signRevoke(scope);
        res = await deliverSignedVerdict(token, '/api/admin/revoke');
      } else {
        res = await callAdmin('POST', '/api/admin/lock-now', {
          scope,
          grantId: args.grantId,
          reason: args.reason,
        });
      }
      const replyResult = await maybeSendReply(args);
      return { ...res, ...(replyResult ? { replyResult } : {}) };
    }

    case 'vigil_set_agent_profile':
      return callAdmin('POST', '/api/admin/profile', {
        agentName: args.agentName || process.env.VIGIL_AGENT_NAME || '',
      });

    case 'vigil_authority_enroll': {
      const local = createPaSigner(PA_KEYS_DIR || getDefaultPaKeysDir());
      cachedSigner = local;
      const overview = await getCurrentOverview();
      const nextRev = (overview.snapshot.signedPolicy?.revision || 1) + 1;
      const initialSignedEnvelope = local.signPolicy(overview.snapshot.policy, nextRev);
      return callAdmin('POST', '/api/admin/authority', {
        publicKeyPem: local.identity.publicKeyPem,
        agentName: args.agentName || process.env.VIGIL_AGENT_NAME || undefined,
        initialSignedEnvelope,
      });
    }

    case 'vigil_recovery_handover': {
      const local = createPaSigner(PA_KEYS_DIR || getDefaultPaKeysDir());
      return local.createHandover(args.challenge);
    }

    case 'vigil_recovery_veto': {
      const local = createPaSigner(PA_KEYS_DIR || getDefaultPaKeysDir());
      const token = local.signVeto(args.challenge, args.candidateFingerprint);
      const viaBridge = await tryBridgeSend({ type: 'verdict', token });
      if (viaBridge) return { ok: true, via: 'relay_pa_signed', token, ...viaBridge };
      return callAdmin('POST', '/api/admin/signed-recovery-veto', { token });
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export function handleJsonRpcLine(line, toolExecutor = runTool) {
  return dispatchLine(line, toolExecutor, companion ? companionTools : TOOLS,
    companion ? '仅可调用 vigil_request，审批结果以本地 Guardian 为准。' : PA_OPERATING_INSTRUCTIONS);
}

function sendRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

// Authenticated contact heartbeat, matching server/companion-mcp.mjs: the stdio
// process proves the assistant is reachable while it stays alive. It carries no
// offline preauthorization. Never write errors to stdout, which carries JSON-RPC.
function startContactHeartbeat() {
  if (!ADMIN_TOKEN) return () => {};
  let stopped = false;
  let beating = false;
  let timer;
  const stop = () => {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  const beat = async () => {
    if (stopped || beating) return;
    beating = true;
    try {
      if (companion) {
        const res = await fetch(`${SERVER_URL}/api/companion/pair`, {
          method: 'POST',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_TOKEN}` },
          body: JSON.stringify({ action: 'status' }),
          signal: AbortSignal.timeout(10_000),
        });
        await res.body?.cancel();
        if ([401, 403, 404].includes(res.status)) stop();
      } else {
        await callAdmin('POST', '/api/admin/discipline', {});
      }
    } catch {
      // Keep the stdio session usable; the next interval retries.
    } finally {
      beating = false;
    }
  };
  timer = setInterval(() => { void beat(); }, COMPANION_HEARTBEAT_INTERVAL_MS);
  timer.unref?.();
  void beat();
  return stop;
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  const stopHeartbeat = startContactHeartbeat();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const response = await handleJsonRpcLine(line, runTool);
    if (response) sendRpc(response);
  });
  rl.on('close', stopHeartbeat);
}
