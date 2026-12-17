import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createPaSigner, getDefaultPaKeysDir } from './pa-signer.mjs';
import { normalizeDomainList, normalizeProcessName, normalizeTasks, parseClockMinutes, RECOGNIZED_BROWSERS } from './policy.mjs';

const SERVER_URL = (process.env.VIGIL_SERVER_URL || 'http://127.0.0.1:47820').replace(/\/$/, '');
const ADMIN_TOKEN = process.env.VIGIL_ADMIN_TOKEN || '';
const BRIDGE_URL = (process.env.VIGIL_BRIDGE_URL || 'http://127.0.0.1:47826').replace(/\/$/, '');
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

async function tryBridgeSend(payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const secret = resolveBridgeSecret();
    const headers = { 'Content-Type': 'application/json' };
    if (secret) headers['X-Vigil-Bridge-Secret'] = secret;
    const res = await fetch(`${BRIDGE_URL}/send`, {
      method: 'POST',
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

async function getCurrentOverview() {
  return callAdmin('GET', '/api/admin/overview');
}

export const TOOLS = [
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
    description: '毫秒级长轮询等待用户发来新消息或紧急请求（直连本地 Bridge /wait，无事件时阻塞等待并在消息到达瞬间返回）。',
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
        proposal: {
          type: 'object',
          description:
            '可选签名提案，例如 { type: "group_grant", groupId: "ai-agents", extraMinutes: 15, allowOutsideHours: true } 或 { type: "allow_app", processName: "orca" }',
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
    description: '将某个网站域名加入拦截黑名单或允许学习白名单，立即生效。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['allow', 'block', 'unallow', 'unblock'] },
        domain: { type: 'string', description: '域名，例如 bilibili.com 或 arxiv.org' },
      },
      required: ['action', 'domain'],
    },
  },
  {
    name: 'vigil_grant',
    description:
      '首选一站式临时放行与奖励工具：按精准网站（domains）、单个应用（apps）、应用组（groupId）、共享池奖励时间（sharedPool=true，按前台实际使用扣减并支持附带完成原因 reason）或宵禁通行证（curfew=true）签发，可在同一次调用中通过 reply 顺带回复用户。',
    inputSchema: {
      type: 'object',
      properties: {
        domains: { type: 'array', items: { type: 'string' }, description: '精准放行 1-32 个网站域名或 URL（如 ["bilibili.com"]），不放开其他受限站点' },
        apps: { type: 'array', items: { type: 'string' }, description: '精准放行 1-32 个桌面进程名（如 ["discord"]）' },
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
    name: 'vigil_decide_emergency',
    description: '审批或否决用户的 60 秒紧急放行申请（签发 emergency1:... 并双通道秒推桌面端）。',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: { type: 'string' },
        decision: { type: 'string', enum: ['approve', 'deny'] },
        minutes: { type: 'number', description: '批准放行分钟数（5-60）' },
      },
      required: ['requestId', 'decision'],
    },
  },
  {
    name: 'vigil_manage_app',
    description: '将桌面应用加入工作白名单、放入受限分组或移除规则。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['allow', 'block', 'remove'] },
        processName: { type: 'string', description: '进程名，例如 orca、steam、wechat' },
        groupId: { type: 'string', description: '当 action=block 时可选目标分组 ID' },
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
    description: '按范围（all / temp / groups / bonus / legacy 或指定 grantId）立即收回临时放行，不传 scope 时收回全部放行并恢复常规锁定守护。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'temp', 'groups', 'bonus', 'legacy'], description: '收回范围（默认 all）' },
        grantId: { type: 'string', description: '仅收回指定临时放行 ID（优先级高于 scope）' },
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
];

async function maybeSendReply(args) {
  const text = String(args?.reply || '').trim();
  if (!text) return null;
  const payload = { type: 'reply', text };
  if (args.replyTo || args.reply_to) {
    payload.replyTo = String(args.replyTo || args.reply_to);
  }
  const viaBridge = await tryBridgeSend(payload);
  if (viaBridge) return { ok: true, via: 'relay', ...viaBridge };
  return callAdmin('POST', '/api/admin/reply', { text, replyTo: payload.replyTo });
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
  const signer = getLocalSigner();

  switch (name) {
    case 'vigil_get_status':
      return getCurrentOverview();

    case 'vigil_get_inbox':
      return callAdmin('GET', '/api/admin/inbox');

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
        const res = await fetch(`${BRIDGE_URL}/wait?${qs.toString()}`, { headers, signal: ctrl.signal });
        const data = await res.json();
        if (res.ok && data.ok) {
          return { via: 'relay_wait', ...data };
        }
      } catch {
        // Fallback to HTTP inbox if local bridge is unavailable
      } finally {
        clearTimeout(timer);
      }
      return callAdmin('GET', '/api/admin/inbox');
    }

    case 'vigil_stream_chunk': {
      const viaBridge = await tryBridgeSend({
        type: 'reply_chunk',
        id: String(args.id || `stream-${Date.now()}`),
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
      const viaBridge = await tryBridgeSend({
        type: 'reply',
        text: args.text,
        proposal: args.proposal,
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
      return callAdmin('POST', '/api/admin/reply', { text: args.text, proposal: args.proposal });
    }

    case 'vigil_send_message': {
      const viaBridge = await tryBridgeSend({ type: 'reply', text: args.text });
      if (viaBridge) return { ok: true, via: 'relay', ...viaBridge };
      return callAdmin('POST', '/api/admin/message', { text: args.text });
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
            p.appGroups = p.appGroups.map((g) => (g.id === args.groupId ? { ...g, ...preview.after } : g));
          },
          `更新应用组 · ${preview.after.label}`,
          `${preview.after.start}–${preview.after.end} · 每日 ${preview.after.minutes} 分钟`,
        );
      }
      return callAdmin('POST', '/api/admin/group-edit/commit', args);
    }

    case 'vigil_lock_or_allow_domain': {
      if (signer) {
        if (!['allow', 'block', 'unallow', 'unblock'].includes(args.action)) {
          throw new Error(`无效域名操作：${args.action}`);
        }
        const [cleanDomain] = normalizeDomainList([String(args.domain || '')]);
        if (!cleanDomain) throw new Error('无效域名');
        return publishPaSignedPolicyMutation(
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
      }
      return callAdmin('POST', '/api/admin/domain', args);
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
      const reason = String(args.reason || '').trim();
      if (!domains.length && !apps.length && !groupId && !sharedPool && !curfew) {
        throw new Error('请至少指定一个目标：domains、apps、groupId、sharedPool=true 或 curfew=true');
      }
      const results = [];
      if (domains.length) {
        if (signer) {
          const g = signer.signTempGrant({ kind: 'domain', targets: domains, minutes });
          results.push({ kind: 'temp_domain', grant: g, ...(await deliverSignedVerdict(g.token, '/api/admin/temp-grant')) });
        } else {
          results.push({ kind: 'temp_domain', ...(await callAdmin('POST', '/api/admin/temp-grant', { kind: 'domain', targets: domains, minutes })) });
        }
      }
      if (apps.length) {
        if (signer) {
          const g = signer.signTempGrant({ kind: 'app', targets: apps, minutes });
          results.push({ kind: 'temp_app', grant: g, ...(await deliverSignedVerdict(g.token, '/api/admin/temp-grant')) });
        } else {
          results.push({ kind: 'temp_app', ...(await callAdmin('POST', '/api/admin/temp-grant', { kind: 'app', targets: apps, minutes })) });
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
          results.push({ kind: 'group', ...(await callAdmin('POST', '/api/admin/grant', { groupId, extraMinutes: minutes, allowOutsideHours: Boolean(args.allowOutsideHours) })) });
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
        res = await callAdmin('POST', '/api/admin/grant', args);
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

    case 'vigil_decide_emergency': {
      if (signer) {
        const token = signer.signEmergency({
          requestId: args.requestId,
          decision: args.decision,
          minutes: args.minutes || 15,
        });
        const viaBridge = await tryBridgeSend({ type: 'verdict', token });
        if (viaBridge) return { ok: true, via: 'relay_pa_signed', token, ...viaBridge };
        return callAdmin('POST', '/api/admin/signed-emergency', { token });
      }
      return callAdmin(
        'POST',
        `/api/admin/emergency/${encodeURIComponent(args.requestId)}/decide`,
        { decision: args.decision, minutes: args.minutes },
      );
    }

    case 'vigil_manage_app': {
      if (signer) {
        if (!['allow', 'block', 'remove'].includes(args.action)) {
          throw new Error(`无效应用操作：${args.action}`);
        }
        const proc = normalizeProcessName(String(args.processName || ''));
        if (!proc) throw new Error('无效进程名');
        return publishPaSignedPolicyMutation((p) => {
          if (args.action === 'allow') {
            p.patterns = p.patterns.filter((x) => normalizeProcessName(x) !== proc);
            p.appGroups = p.appGroups.map((g) => ({ ...g, apps: g.apps.filter((a) => normalizeProcessName(a) !== proc) }));
            if (!p.allowed.some((x) => normalizeProcessName(x) === proc)) p.allowed.push(proc);
          } else if (args.action === 'block') {
            p.allowed = p.allowed.filter((x) => normalizeProcessName(x) !== proc);
            const g = args.groupId ? p.appGroups.find((x) => x.id === args.groupId) : p.appGroups[0];
            if (g && !g.apps.some((a) => normalizeProcessName(a) === proc)) g.apps.push(proc);
            else if (!g && !p.patterns.some((x) => normalizeProcessName(x) === proc)) p.patterns.push(proc);
          } else if (args.action === 'remove') {
            p.allowed = p.allowed.filter((x) => normalizeProcessName(x) !== proc);
            p.patterns = p.patterns.filter((x) => normalizeProcessName(x) !== proc);
            p.appGroups = p.appGroups.map((g) => ({ ...g, apps: g.apps.filter((a) => normalizeProcessName(a) !== proc) }));
          }
        }, `应用规则更新 · ${proc} (${args.action})`);
      }
      return callAdmin('POST', '/api/admin/app', args);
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

export async function handleJsonRpcLine(line, toolExecutor = runTool) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    };
  }

  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const { id, method, params } = req;
  if (method === 'notifications/initialized') return null;

  try {
    if (method === 'ping') {
      return id !== undefined ? { jsonrpc: '2.0', id, result: {} } : null;
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'vigil-digital-parent-mcp', version: '2.2.0' },
        },
      };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }

    if (method === 'tools/call') {
      if (!params || typeof params.name !== 'string' || !params.name.trim()) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: missing tool name' },
        };
      }
      try {
        const result = await toolExecutor(params.name, params.arguments || {});
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        };
      } catch (toolErr) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: toolErr instanceof Error ? toolErr.message : String(toolErr),
              },
            ],
          },
        };
      }
    }

    if (id !== undefined) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    }
    return null;
  } catch (err) {
    if (id !== undefined) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      };
    }
    return null;
  }
}

function sendRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const response = await handleJsonRpcLine(line, runTool);
    if (response) sendRpc(response);
  });
}
