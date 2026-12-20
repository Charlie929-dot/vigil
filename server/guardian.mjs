import crypto from 'node:crypto';
import { sha256Hex, signText } from './crypto.mjs';
import {
  activeTempGrants,
  extractHostname,
  groupBudget,
  isAssistantHost,
  isCurfewActiveAt,
  isValidDomainHost,
  isValidGrantApp,
  normalizeDomainList,
  normalizeProcessName,
  normalizeReason,
  normalizeTasks,
  parseClockMinutes,
  sharedPoolBudget,
} from './policy.mjs';
import { validateOutboundHttpUrl } from './webhook.mjs';

export const MAX_LLM_TEMP_GRANT_MINUTES = 60;
export const MAX_LLM_BONUS_GRANT_MINUTES = 60;
export const DEFAULT_LLM_TIMEOUT_MS = 60_000;
export const MIN_LLM_TIMEOUT_MS = 1_000;
export const MAX_LLM_TIMEOUT_MS = 300_000;
export const MAX_PROPOSAL_TITLE_LENGTH = 80;
export const MAX_PROPOSAL_SUMMARY_LENGTH = 200;

export const PERSONA_INSTRUCTIONS = {
  gentle: '温和陪伴型：语气温暖、共情理解、鼓励为主，不居高临下，但守住共同约定的底线。',
  clear: '原则清晰型：语气沉稳坦诚、边界明确，先看学习任务与时间预算，再给出理性决定。',
  minimal: '极简高效型：1-2 句直给结论与行动建议，不寒暄、不啰嗦。',
};

const MAX_LLM_RESPONSE_BYTES = 512 * 1024;
const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function createUniqueId(prefix, now = Date.now()) {
  return `${prefix}-${now}-${crypto.randomBytes(4).toString('hex')}`;
}

export function resolveLlmTimeoutMs(llmConfig = {}, env = process.env, defaultMs = DEFAULT_LLM_TIMEOUT_MS) {
  const raw = llmConfig?.timeoutMs ?? env?.VIGIL_LLM_TIMEOUT_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return defaultMs;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return defaultMs;
  }
  return Math.max(MIN_LLM_TIMEOUT_MS, Math.min(MAX_LLM_TIMEOUT_MS, Math.round(parsed)));
}

function sanitizeProposalText(raw, fallback, maxLen) {
  const clean = (input) =>
    String(input || '')
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const primary = typeof raw === 'string' ? clean(raw) : '';
  const chosen = primary || clean(fallback);
  if (chosen.length <= maxLen) return chosen;
  return `${chosen.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function extractUpstreamErrorDetail(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return '';
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        return parsed.error.replace(/\s+/g, ' ').trim().slice(0, 240);
      }
      if (typeof parsed.error?.message === 'string' && parsed.error.message.trim()) {
        return parsed.error.message.replace(/\s+/g, ' ').trim().slice(0, 240);
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return parsed.message.replace(/\s+/g, ' ').trim().slice(0, 240);
      }
      if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
        return parsed.detail.replace(/\s+/g, ' ').trim().slice(0, 240);
      }
      if (Array.isArray(parsed.detail) && parsed.detail.length > 0) {
        const first = parsed.detail[0];
        const msg = typeof first === 'string' ? first : first?.msg || JSON.stringify(first);
        if (msg) return String(msg).replace(/\s+/g, ' ').trim().slice(0, 240);
      }
    }
  } catch {
    // fall back to raw text
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function isLoopbackBaseUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch {
    return false;
  }
}

async function readResponseTextBounded(resp, maxBytes = MAX_LLM_RESPONSE_BYTES) {
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    return (await resp.text()).slice(0, maxBytes);
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const remaining = maxBytes - total;
        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
        total += Math.min(value.byteLength, remaining);
        if (total >= maxBytes) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

function getPersonaInstruction(persona) {
  const key = String(persona || 'gentle').trim().toLowerCase();
  if (key === 'firm') return PERSONA_INSTRUCTIONS.clear;
  if (key === 'concise') return PERSONA_INSTRUCTIONS.minimal;
  return PERSONA_INSTRUCTIONS[key] || String(persona || PERSONA_INSTRUCTIONS.gentle).slice(0, 120);
}

function stripThinkBlocks(rawText) {
  let text = String(rawText || '');
  // 1. Strip all closed <think>...</think> blocks (case-insensitive)
  text = text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '');
  // 2. Strip any unclosed/truncated <think>... tail
  text = text.replace(/<think\b[^>]*>[\s\S]*$/gi, '');

  const trimmed = text.trim();
  const lastClose = trimmed.toLowerCase().lastIndexOf('</think>');
  if (lastClose >= 0) {
    let alreadyJson = false;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        alreadyJson = true;
      }
    } catch {
      alreadyJson = false;
    }
    if (!alreadyJson) {
      text = trimmed.slice(lastClose + '</think>'.length);
    }
  }
  return text.trim();
}

function extractBalancedJsonObjects(text, maxCandidates = 128) {
  const candidates = [];
  const len = text.length;
  let attempts = 0;

  for (let start = 0; start < len && attempts < maxCandidates; start++) {
    if (text[start] !== '{') continue;
    attempts += 1;

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < len; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          candidates.push(text.slice(start, i + 1));
          break;
        }
      }
    }
  }
  return candidates;
}

/**
 * Parse raw LLM reply content:
 * - Strips `<think>...</think>` reasoning blocks (including unclosed/orphan tags)
 * - Strips Markdown code fences (```json ... ``` or ``` ... ```)
 * - Extracts structured JSON `{ reply, proposal }` using a balanced JSON object scanner
 * - Gracefully falls back to plain text `{ reply, proposal: null }` on parse failure
 */
export function parseLlmGuardianOutput(rawContent) {
  if (typeof rawContent !== 'string') return null;
  let cleaned = stripThinkBlocks(rawContent);
  if (!cleaned) return null;

  const tryParseObject = (candidate) => {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const reply =
          typeof parsed.reply === 'string' && parsed.reply.trim()
            ? parsed.reply.trim()
            : typeof parsed.message === 'string' && parsed.message.trim()
              ? parsed.message.trim()
              : '';
        if (reply) {
          const proposal =
            parsed.proposal && typeof parsed.proposal === 'object' && !Array.isArray(parsed.proposal)
              ? parsed.proposal
              : null;
          return {
            reply: reply.slice(0, 2000),
            proposal,
            parsedJson: true,
          };
        }
        if ('reply' in parsed || 'proposal' in parsed) {
          return { emptySchema: true };
        }
      }
    } catch {
      // fall through
    }
    return null;
  };

  let sawEmptySchema = false;

  // 1. Try fenced code blocks anywhere in the output first (prose + ```json ... ``` + prose)
  const fenceRegex = /```(?:json|JSON)?\s*\r?\n?([\s\S]*?)```/g;
  let fenceMatch;
  while ((fenceMatch = fenceRegex.exec(cleaned)) !== null) {
    const inner = fenceMatch[1].trim();
    if (!inner) continue;
    const parsedInner = tryParseObject(inner);
    if (parsedInner?.emptySchema) {
      sawEmptySchema = true;
    } else if (parsedInner) {
      return parsedInner;
    }
    for (const candidate of extractBalancedJsonObjects(inner)) {
      const embedded = tryParseObject(candidate);
      if (embedded?.emptySchema) {
        sawEmptySchema = true;
      } else if (embedded) {
        return embedded;
      }
    }
  }

  // Strip surrounding Markdown code fences if the entire payload is wrapped
  const fullFenceMatch = cleaned.match(/^```(?:json|JSON)?\s*\r?\n?([\s\S]*?)\r?\n?```$/);
  if (fullFenceMatch) {
    cleaned = fullFenceMatch[1].trim();
  } else if (cleaned.startsWith('```')) {
    cleaned = cleaned
      .replace(/^```(?:json|JSON)?\s*\r?\n?/, '')
      .replace(/\r?\n?```\s*$/, '')
      .trim();
  }
  if (!cleaned) return null;

  // 2. Try parsing the cleaned text directly as a JSON object
  const direct = tryParseObject(cleaned);
  if (direct?.emptySchema) return null;
  if (direct) return direct;

  // 3. Scan for balanced JSON objects inside prose (handles strings/escapes and unrelated braces)
  for (const candidate of extractBalancedJsonObjects(cleaned)) {
    const embedded = tryParseObject(candidate);
    if (embedded?.emptySchema) {
      sawEmptySchema = true;
    } else if (embedded) {
      return embedded;
    }
  }

  if (sawEmptySchema) return null;

  // 4. Graceful plain-text fallback (never contains <think> blocks)
  return {
    reply: cleaned.slice(0, 2000),
    proposal: null,
    parsedJson: false,
  };
}

/**
 * Test OpenAI-compatible LLM connectivity & credentials.
 */
export async function testLlmConnection(llmConfig = {}) {
  const baseUrl = String(llmConfig.baseUrl || '').trim().replace(/\/$/, '');
  const apiKey = String(llmConfig.apiKey || '').trim();
  const model = String(llmConfig.model || 'gpt-4o-mini').trim() || 'gpt-4o-mini';

  if (!baseUrl) {
    return { ok: false, latencyMs: 0, error: '请先填写 LLM Base URL' };
  }
  const urlCheck = validateOutboundHttpUrl(baseUrl);
  if (!urlCheck.ok) {
    return { ok: false, latencyMs: 0, error: `无效的 LLM Base URL：${urlCheck.error}` };
  }
  if (!apiKey && !isLoopbackBaseUrl(baseUrl)) {
    return { ok: false, latencyMs: 0, error: '请先填写 LLM API Key（本机 Ollama 可留空）' };
  }

  const startedAt = Date.now();
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const timeoutMs = resolveLlmTimeoutMs(llmConfig, process.env, 20_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      redirect: 'error',
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 16,
        messages: [
          { role: 'system', content: 'You are a connectivity probe. Reply briefly.' },
          { role: 'user', content: 'Ping' },
        ],
      }),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;

    if (!resp.ok) {
      let detail = '';
      try {
        const errText = await readResponseTextBounded(resp, 4096);
        detail = extractUpstreamErrorDetail(errText).slice(0, 200);
      } catch {
        // ignore
      }
      return {
        ok: false,
        latencyMs,
        upstreamStatus: resp.status,
        error: `模型接口返回 HTTP ${resp.status}${detail ? `：${detail}` : ''}`,
      };
    }

    const rawBody = await readResponseTextBounded(resp);
    const data = JSON.parse(rawBody);
    const replyPreview = String(data?.choices?.[0]?.message?.content || 'OK').trim().slice(0, 80);
    return {
      ok: true,
      latencyMs,
      model: String(data?.model || model),
      replyPreview,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    if (err?.name === 'AbortError') {
      const secs = Math.round(timeoutMs / 1000);
      return { ok: false, latencyMs, error: `连接模型接口超时（>${secs}s），请检查 Base URL 或网络代理` };
    }
    return {
      ok: false,
      latencyMs,
      error: `无法连接模型接口：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

function formatLocalDateTime(nowInput) {
  const d = nowInput instanceof Date && !Number.isNaN(nowInput.getTime()) ? nowInput : new Date();
  const yyyy = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const weekday = WEEKDAY_LABELS[d.getDay()] || '';
  return `${yyyy}-${mo}-${dd} ${hh}:${mm}（${weekday}）`;
}

function formatProposalBrief(proposal) {
  if (!proposal || typeof proposal !== 'object') return '';
  const statusMap = {
    pending: '待确认',
    applied: '已生效',
    dismissed: '已取消',
    expired: '已过期',
  };
  const statusLabel = statusMap[proposal.status] || String(proposal.status || 'pending');
  const action = proposal.action && typeof proposal.action === 'object' ? proposal.action : {};
  const type = String(action.type || 'unknown');
  let detail = '';
  if (type === 'temp_grant') {
    detail = `${action.kind || ''}:${(action.targets || []).join(',')} ${action.minutes || ''}m${action.bypassCurfew ? ' 含宵禁' : ''}`;
  } else if (type === 'bonus_grant') {
    detail = `+${action.extraMinutes || ''}m${action.reason ? `(${action.reason})` : ''}`;
  } else if (type === 'set_tasks') {
    detail = Array.isArray(action.tasks) ? action.tasks.join('、') : '';
  } else if (type === 'revoke_grant') {
    detail = `scope=${action.scope || 'temp'}`;
  } else if (type === 'group_grant') {
    detail = `${action.groupId || ''} +${action.extraMinutes || ''}m${action.allowOutsideHours ? ' 时段外可用' : ''}`;
  } else if (type === 'edit_group') {
    detail = `${action.groupId || ''} ${action.before?.minutes ?? '?'}m->${action.after?.minutes ?? '?'}m`;
  } else if (type === 'allow_domain') {
    detail = String(action.domain || '');
  } else if (type === 'allow_app') {
    detail = String(action.processName || '');
  } else if (type === 'legacy_unlock') {
    detail = `${action.minutes || ''}m`;
  } else if (type === 'set_curfew') {
    detail = `${action.enabled ? '开启' : '关闭'} ${action.weekdayStart || ''}-${action.end || ''}`;
  }
  const title = proposal.title ? `${String(proposal.title).slice(0, 40)} ` : '';
  return `${title}[${type}${detail ? ` ${detail}` : ''} | 状态:${statusLabel}]`;
}

export function buildGuardianSystemPrompt(ctx) {
  const {
    policy,
    stats,
    curfewNow,
    pool,
    liveTempGrants,
    activeGrant,
    policyDigest,
    tasks,
    blockedTarget,
    guardianName,
    persona,
    now,
    recentProposals,
    recentMessages,
  } = ctx;

  const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const nowMs = nowDate.getTime();

  const assistantDomains = normalizeDomainList(policy.assistantDomains);
  const groupSummary =
    (policy.appGroups || [])
      .map((g) => {
        const b = groupBudget(g, activeGrant, policyDigest);
        return `${g.id}(${g.label}): 剩余${Math.round(b.left)}m/上限${Math.round(b.cap)}m, 时段${g.start}-${g.end}, apps=[${g.apps.join(',')}]`;
      })
      .join('; ') || '无';

  const tempSummary =
    (liveTempGrants || [])
      .map((tg) => {
        const leftMins = Math.max(1, Math.ceil((tg.expiresAt - nowMs) / 60_000));
        return `${tg.id}(${tg.kind}: ${tg.targets.join(',')}, 剩${leftMins}m${tg.bypassCurfew ? ', 含宵禁' : ''})`;
      })
      .join('; ') || '无';

  const proposalsList = Array.isArray(recentProposals)
    ? recentProposals
    : (recentMessages || [])
        .filter((m) => m && m.proposal && typeof m.proposal === 'object')
        .slice(-5)
        .map((m) => m.proposal);
  const proposalSummary = proposalsList.map(formatProposalBrief).filter(Boolean).join('; ') || '无';

  const taskSummary = tasks && tasks.length > 0 ? tasks.join('；') : '暂无设定';
  const personaText = getPersonaInstruction(persona);
  const poolLine = `共享池剩余 ${Math.round(pool.remainingMinutes)}m（基础 ${Math.round(pool.baseLeftMinutes)}/${pool.baseMinutes}m + 奖励 ${Math.round(pool.earnedLeftMinutes)}/${pool.earnedMinutes}m${pool.earnedReason ? `，来源：${pool.earnedReason}` : ''}）`;
  const modeLine =
    policy?.mode === 'blacklist'
      ? 'blacklist（黑名单模式：默认放行，仅拦截 patterns / 禁止网站 / 应用组）'
      : 'whitelist（专注白名单模式：仅放行 allowed / 允许网站 / 临时放行）';
  const allowedAppsSummary = (policy.allowed || []).slice(0, 40).join(', ') || '无';
  const blockedAppsSummary = (policy.blockedApps || []).slice(0, 40).join(', ') || '无';
  const patternsSummary = (policy.patterns || []).slice(0, 40).join(', ') || '无';

  return `你是用户的数字家长（${guardianName || policy.agentName || 'Vigil 助手'}）。
风格要求：${personaText}
请用自然中文回复，简明扼要（2-3 句话），不说教，不使用密码学或内部技术黑话。

当前实时状态：
- 当前本地时间：${formatLocalDateTime(nowDate)}
- 守护模式：${modeLine}
- 今日专注：${stats.todayFocusMinutes} 分钟，履约分：${stats.trustScore}/100
- 宵禁状态：${curfewNow ? `宵禁生效中（至 ${policy.curfew.end}）` : policy.curfew.enabled ? `未到宵禁（工作日 ${policy.curfew.weekdayStart} / 周末 ${policy.curfew.weekendStart} 至 ${policy.curfew.end}）` : '未开启宵禁'}
- 助手免锁域名：[${assistantDomains.join(', ') || '无'}]
- 共享娱乐池：${poolLine}
- 活跃临时放行：[${tempSummary}]
- 应用组配额：[${groupSummary}]
- 今日任务清单：[${taskSummary}]
- 常驻允许应用（allowed）：[${allowedAppsSummary}]
- 临时锁定应用（blockedApps）：[${blockedAppsSummary}]
- 拦截应用模式（patterns）：[${patternsSummary}]
- 禁止网站：[${(policy.blockedDomains || []).join(', ') || '无'}]
- 允许网站：[${(policy.allowedDomains || []).join(', ') || '无'}]
- 近期提案记录：[${proposalSummary}]
- 当前拦截目标：${blockedTarget || '无'}

安全边界（服务端也会强制校验）：
1. 单次 temp_grant 不超过 60 分钟；单次 bonus_grant 不超过 60 分钟。
2. 宵禁期间严禁放行非助手免锁域名（assistantDomains）的网站或普通应用，也不可关闭宵禁。
3. 严禁清空规则或静默关闭宵禁。

请严格返回 JSON 对象（不要加 Markdown 代码块）：
{
  "reply": "给用户的自然中文回复",
  "proposal": null 或以下结构化提案之一：
    { "type": "temp_grant", "kind": "domain"|"app", "targets": ["bilibili.com"], "minutes": 15, "title": "...", "summary": "..." }
    { "type": "bonus_grant", "extraMinutes": 20, "reason": "完成任务名", "title": "...", "summary": "..." }
    { "type": "set_tasks", "tasks": ["任务1", "任务2"], "title": "...", "summary": "..." }
    { "type": "revoke_grant", "scope": "temp"|"bonus"|"groups"|"legacy"|"all", "grantId": "可选", "title": "...", "summary": "..." }
    { "type": "group_grant", "groupId": "...", "extraMinutes": 15, "allowOutsideHours": false, "title": "...", "summary": "..." }
    { "type": "edit_group", "groupId": "...", "minutes": 45, "title": "...", "summary": "..." }
    { "type": "allow_domain", "domain": "example.com", "title": "...", "summary": "..." }
    { "type": "allow_app", "processName": "code", "title": "...", "summary": "..." }${policy?.mode === 'blacklist' ? '\n    { "type": "legacy_unlock", "minutes": 15, "title": "...", "summary": "..." }' : ''}
}`;
}

function classifyUpstreamHttpError(status, detail, model) {
  const suffix = detail ? `：${detail}` : '';
  if (status === 401 || status === 403) {
    return {
      ok: false,
      code: 'LLM_AUTH_ERROR',
      httpStatus: 502,
      upstreamStatus: status,
      detail,
      retryable: false,
      error: `模型鉴权失败（HTTP ${status}），请检查 API Key 或权限${suffix}`,
    };
  }
  if (status === 404) {
    return {
      ok: false,
      code: 'LLM_MODEL_NOT_FOUND',
      httpStatus: 502,
      upstreamStatus: 404,
      detail,
      retryable: false,
      error: `模型或接口路径不存在（HTTP 404），请检查 Base URL 与模型名称（${model}）${suffix}`,
    };
  }
  if (status === 429) {
    return {
      ok: false,
      code: 'LLM_RATE_LIMITED',
      httpStatus: 429,
      upstreamStatus: 429,
      detail,
      retryable: true,
      error: `模型接口触发限流或额度不足（HTTP 429），请稍后重试${suffix}`,
    };
  }
  if (status >= 500) {
    return {
      ok: false,
      code: 'LLM_UPSTREAM_ERROR',
      httpStatus: 502,
      upstreamStatus: status,
      detail,
      retryable: true,
      error: `模型服务暂时异常（HTTP ${status}），请稍后重试${suffix}`,
    };
  }
  return {
    ok: false,
    code: 'LLM_BAD_REQUEST',
    httpStatus: 502,
    upstreamStatus: status,
    detail,
    retryable: false,
    error: `模型接口拒绝了请求（HTTP ${status}）${suffix}`,
  };
}

export async function tryLlmNegotiation(userText, ctx, llmConfig) {
  if (!llmConfig || !llmConfig.configured || !llmConfig.baseUrl) {
    return {
      ok: false,
      code: 'LLM_NOT_CONFIGURED',
      httpStatus: 400,
      retryable: false,
      error: '尚未完成内置 LLM 配置（缺少 Base URL 或未启用）',
    };
  }
  const urlCheck = validateOutboundHttpUrl(llmConfig.baseUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      code: 'LLM_INVALID_URL',
      httpStatus: 400,
      detail: urlCheck.error,
      retryable: false,
      error: `无效的 LLM Base URL：${urlCheck.error}`,
    };
  }
  if (!llmConfig.apiKey && !isLoopbackBaseUrl(llmConfig.baseUrl)) {
    return {
      ok: false,
      code: 'LLM_MISSING_API_KEY',
      httpStatus: 400,
      retryable: false,
      error: '尚未填写 LLM API Key（本机 Ollama 可留空）',
    };
  }

  const model = llmConfig.model || 'gpt-4o-mini';
  const timeoutMs = resolveLlmTimeoutMs(llmConfig);
  const systemPrompt = buildGuardianSystemPrompt(ctx);

  const historyMessages = (ctx.recentMessages || []).map((m) => {
    const baseText = String(m.text || '').slice(0, 400);
    const propNote = m.proposal ? `\n[附带提案：${formatProposalBrief(m.proposal)}]` : '';
    return {
      role: m.role === 'guardian' ? 'assistant' : 'user',
      content: `${baseText}${propNote}`,
    };
  });

  const messages = [
    { role: 'system', content: systemPrompt },
    ...historyMessages,
    { role: 'user', content: userText },
  ];

  const headers = { 'Content-Type': 'application/json' };
  if (llmConfig.apiKey) {
    headers.Authorization = `Bearer ${llmConfig.apiKey}`;
  }

  const doRequest = async (useResponseFormat) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const payload = {
        model,
        temperature: 0.4,
        messages,
        ...(useResponseFormat ? { response_format: { type: 'json_object' } } : {}),
      };
      const resp = await fetch(`${llmConfig.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: controller.signal,
      });
      if (!resp.ok) {
        let detail = '';
        try {
          const errText = await readResponseTextBounded(resp, 4096);
          detail = extractUpstreamErrorDetail(errText);
        } catch {
          await resp.body?.cancel?.().catch(() => {});
        }
        return { ok: false, status: resp.status, detail, data: null };
      }
      const rawBody = await readResponseTextBounded(resp);
      let data;
      try {
        data = JSON.parse(rawBody);
      } catch (parseErr) {
        return {
          ok: false,
          parseError: true,
          status: resp.status,
          detail: parseErr instanceof Error ? parseErr.message.slice(0, 200) : 'Invalid JSON response',
          data: null,
        };
      }
      return { ok: true, status: resp.status, data };
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let retriedWithoutResponseFormat = false;
    let result = await doRequest(true);
    // Some OpenAI-compatible endpoints (e.g. Ollama / vLLM / gateways) reject response_format: json_object with 400 or 422
    if (!result.ok && !result.parseError && (result.status === 400 || result.status === 422)) {
      retriedWithoutResponseFormat = true;
      result = await doRequest(false);
    }
    if (!result.ok) {
      if (result.parseError) {
        return {
          ok: false,
          code: 'LLM_INVALID_RESPONSE',
          httpStatus: 502,
          upstreamStatus: result.status,
          detail: result.detail,
          retryable: true,
          error: '模型接口返回了非 JSON 响应，请检查 Base URL 是否指向兼容 OpenAI 的 /v1 接口',
        };
      }
      return classifyUpstreamHttpError(result.status, result.detail, model);
    }

    const raw = result.data?.choices?.[0]?.message?.content;
    if (typeof raw !== 'string' || !raw.trim()) {
      return {
        ok: false,
        code: 'LLM_INVALID_RESPONSE',
        httpStatus: 502,
        upstreamStatus: result.status,
        retryable: true,
        error: '模型返回内容为空（缺少 choices[0].message.content），请重试或更换模型',
      };
    }

    const parsed = parseLlmGuardianOutput(raw);
    if (!parsed) {
      return {
        ok: false,
        code: 'LLM_EMPTY_REPLY',
        httpStatus: 502,
        upstreamStatus: result.status,
        retryable: true,
        error: '模型仅返回了思考过程或空白内容，未生成有效回复，请重试',
      };
    }

    return {
      ok: true,
      reply: parsed.reply,
      proposal: parsed.proposal,
      parsedJson: parsed.parsedJson,
      model: String(result.data?.model || model),
      ...(retriedWithoutResponseFormat ? { retriedWithoutResponseFormat: true } : {}),
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      const secs = Math.round(timeoutMs / 1000);
      return {
        ok: false,
        code: 'LLM_TIMEOUT',
        httpStatus: 504,
        detail: `timeout after ${timeoutMs}ms`,
        retryable: true,
        error: `模型响应超时（超过 ${secs} 秒），本地大模型或推理模型较慢时可稍后重试或调大超时配置`,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: 'LLM_NETWORK_ERROR',
      httpStatus: 502,
      detail: msg.slice(0, 240),
      retryable: true,
      error: `无法连接模型接口：${msg.slice(0, 160)}`,
    };
  }
}

export async function buildSignedProposalWithReason(identity, policy, rawProposal, opts = {}) {
  const reject = (code, reason) => ({ ok: false, code, reason });

  if (!rawProposal || typeof rawProposal !== 'object' || Array.isArray(rawProposal)) {
    return reject('INVALID_PROPOSAL', '提案格式无效');
  }
  const now = Date.now();
  const propId = createUniqueId('prop', now);
  const curfewNow = Boolean(opts.curfewNow);
  const enforceGuardrails = Boolean(opts.enforceLlmGuardrails);
  const assistantDomains = normalizeDomainList(policy?.assistantDomains);

  if (rawProposal.type === 'temp_grant') {
    let kind = rawProposal.kind === 'app' ? 'app' : rawProposal.kind === 'domain' ? 'domain' : '';
    let rawTargets = Array.isArray(rawProposal.targets) ? rawProposal.targets : [];
    if (!rawTargets.length) {
      if (rawProposal.domain) {
        kind = 'domain';
        rawTargets = [rawProposal.domain];
      } else if (rawProposal.app || rawProposal.processName) {
        kind = 'app';
        rawTargets = [rawProposal.app || rawProposal.processName];
      } else if (rawProposal.target) {
        rawTargets = [rawProposal.target];
      }
    }
    if (!kind && rawTargets.length) {
      kind = String(rawTargets[0]).includes('.') ? 'domain' : 'app';
    }
    if (kind !== 'domain' && kind !== 'app') {
      return reject('INVALID_GRANT_KIND', '放行目标类型无效');
    }

    const cleanTargets = [];
    for (const raw of rawTargets) {
      const val =
        kind === 'domain'
          ? extractHostname(String(raw || '')) || String(raw || '').trim().replace(/^\.+|\.+$/g, '').toLowerCase()
          : normalizeProcessName(String(raw || ''));
      const ok = kind === 'domain' ? isValidDomainHost(val) : isValidGrantApp(val);
      if (!ok) continue;
      if (!cleanTargets.includes(val)) cleanTargets.push(val);
      if (cleanTargets.length >= 16) break;
    }
    if (!cleanTargets.length) {
      return reject(
        'INVALID_TARGET',
        kind === 'domain' ? '目标域名格式无效，无法生成放行提案' : '目标应用名称无效，无法生成放行提案',
      );
    }

    // Guardrail: never bypass curfew for non-assistantDomains sites or apps
    if (curfewNow) {
      if (kind === 'app') {
        return reject('CURFEW_GUARDRAIL', '宵禁期间安全护栏禁止放行应用');
      }
      if (cleanTargets.some((d) => !isAssistantHost(d, assistantDomains))) {
        return reject('CURFEW_GUARDRAIL', '宵禁期间安全护栏禁止放行非助手免锁网站');
      }
    }

    // Hard cap <= 60 minutes per temp_grant
    const rawMins = Number(rawProposal.minutes ?? rawProposal.extraMinutes ?? 15);
    if (!Number.isFinite(rawMins) || rawMins <= 0) {
      return reject('INVALID_DURATION', '放行时长数值无效');
    }
    const minutes = Math.max(1, Math.min(MAX_LLM_TEMP_GRANT_MINUTES, Math.round(rawMins)));
    const canonical = `vigil:temp_grant:${kind}:${cleanTargets.join(',')}:${minutes}:${now}`;
    const kindLabel = kind === 'domain' ? '网站' : '应用';
    return {
      ok: true,
      proposal: {
        id: propId,
        title: sanitizeProposalText(
          rawProposal.title,
          `临时放行${kindLabel} · ${cleanTargets.join(', ')}`,
          MAX_PROPOSAL_TITLE_LENGTH,
        ),
        summary: sanitizeProposalText(
          rawProposal.summary,
          `精准放行 ${cleanTargets.join(', ')} ${minutes} 分钟，到期自动恢复`,
          MAX_PROPOSAL_SUMMARY_LENGTH,
        ),
        action: { type: 'temp_grant', kind, targets: cleanTargets, minutes },
        signature: signText(identity.privateKey, canonical),
        digest: sha256Hex(canonical),
        status: 'pending',
      },
    };
  }

  if (rawProposal.type === 'bonus_grant') {
    const rawMins = Number(rawProposal.extraMinutes ?? rawProposal.minutes ?? 15);
    if (!Number.isFinite(rawMins) || rawMins <= 0) {
      return reject('INVALID_DURATION', '奖励时长数值无效');
    }
    // Hard cap <= 60 minutes per bonus_grant
    const extraMinutes = Math.max(1, Math.min(MAX_LLM_BONUS_GRANT_MINUTES, Math.round(rawMins)));
    const reason = normalizeReason(rawProposal.reason || '完成专注目标');
    const canonical = `vigil:bonus_grant:${extraMinutes}:${reason}:${now}`;
    return {
      ok: true,
      proposal: {
        id: propId,
        title: sanitizeProposalText(
          rawProposal.title,
          `共享池奖励 · +${extraMinutes} 分钟`,
          MAX_PROPOSAL_TITLE_LENGTH,
        ),
        summary: sanitizeProposalText(
          rawProposal.summary,
          `奖励 +${extraMinutes} 分钟共享额度${reason ? `（${reason}）` : ''}，按实际使用扣减`,
          MAX_PROPOSAL_SUMMARY_LENGTH,
        ),
        action: { type: 'bonus_grant', extraMinutes, reason },
        signature: signText(identity.privateKey, canonical),
        digest: sha256Hex(canonical),
        status: 'pending',
      },
    };
  }

  if (rawProposal.type === 'set_tasks') {
    if (!Array.isArray(rawProposal.tasks)) {
      return reject('INVALID_TASKS', '任务清单格式无效');
    }
    const tasks = normalizeTasks(rawProposal.tasks);
    const canonical = `vigil:set_tasks:${tasks.join('|')}:${now}`;
    return {
      ok: true,
      proposal: {
        id: propId,
        title: sanitizeProposalText(rawProposal.title, '更新今日任务清单', MAX_PROPOSAL_TITLE_LENGTH),
        summary: sanitizeProposalText(
          rawProposal.summary,
          tasks.length ? `已整理 ${tasks.length} 项任务：${tasks.join(' · ')}` : '清空今日任务清单',
          MAX_PROPOSAL_SUMMARY_LENGTH,
        ),
        action: { type: 'set_tasks', tasks },
        signature: signText(identity.privateKey, canonical),
        digest: sha256Hex(canonical),
        status: 'pending',
      },
    };
  }

  if (rawProposal.type === 'revoke_grant') {
    const grantId = typeof rawProposal.grantId === 'string' ? rawProposal.grantId.trim() : '';
    const scope = grantId ? `id:${grantId}` : String(rawProposal.scope || 'temp').trim();
    const validScope =
      ['all', 'temp', 'groups', 'bonus', 'legacy'].includes(scope) || /^id:[a-z0-9]{4,32}$/.test(scope);
    if (!validScope) {
      return reject('INVALID_SCOPE', '收回放行的范围参数无效');
    }
    const canonical = `vigil:revoke_grant:${scope}:${now}`;
    return {
      ok: true,
      proposal: {
        id: propId,
        title: sanitizeProposalText(rawProposal.title, '提前收拢临时放行', MAX_PROPOSAL_TITLE_LENGTH),
        summary: sanitizeProposalText(
          rawProposal.summary,
          `立即收回临时放行（范围：${scope}）`,
          MAX_PROPOSAL_SUMMARY_LENGTH,
        ),
        action: { type: 'revoke_grant', scope, ...(grantId ? { grantId } : {}) },
        signature: signText(identity.privateKey, canonical),
        digest: sha256Hex(canonical),
        status: 'pending',
      },
    };
  }

  if (rawProposal.type === 'allow_domain') {
    const rawDomain = typeof rawProposal.domain === 'string' ? rawProposal.domain : '';
    const domain =
      extractHostname(rawDomain) || rawDomain.trim().replace(/^\.+|\.+$/g, '').toLowerCase();
    if (!domain || !isValidDomainHost(domain)) {
      return reject('INVALID_DOMAIN', '目标域名格式无效，无法加入允许访问清单');
    }
    // Guardrail: forbid bypassing curfew via allow_domain for non-assistantDomains sites
    if (curfewNow && !isAssistantHost(domain, assistantDomains)) {
      return reject('CURFEW_GUARDRAIL', '宵禁期间安全护栏禁止将非助手免锁网站加入允许清单');
    }
    const canonical = `vigil:allow_domain:${domain}:${now}`;
    return {
      ok: true,
      proposal: {
        id: propId,
        title: sanitizeProposalText(rawProposal.title, `允许访问 · ${domain}`, MAX_PROPOSAL_TITLE_LENGTH),
        summary: sanitizeProposalText(
          rawProposal.summary,
          `将 ${domain} 加入允许访问清单，不计入日常休闲额度`,
          MAX_PROPOSAL_SUMMARY_LENGTH,
        ),
        action: { type: 'allow_domain', domain },
        signature: signText(identity.privateKey, canonical),
        digest: sha256Hex(canonical),
        status: 'pending',
      },
    };
  }

  if (rawProposal.type === 'allow_app') {
    const processName = normalizeProcessName(rawProposal.processName);
    if (!processName || !isValidGrantApp(processName)) {
      return reject('INVALID_APP', '目标应用名称无效');
    }
    if (curfewNow && enforceGuardrails) {
      return reject('CURFEW_GUARDRAIL', '宵禁期间安全护栏禁止新增允许应用');
    }
    const canonical = `vigil:allow_app:${processName}:${now}`;
    return {
      ok: true,
      proposal: {
        id: propId,
        title: sanitizeProposalText(rawProposal.title, `允许应用 · ${processName}`, MAX_PROPOSAL_TITLE_LENGTH),
        summary: sanitizeProposalText(
          rawProposal.summary,
          `将 ${processName} 加入常用工作白名单`,
          MAX_PROPOSAL_SUMMARY_LENGTH,
        ),
        action: { type: 'allow_app', processName },
        signature: signText(identity.privateKey, canonical),
        digest: sha256Hex(canonical),
        status: 'pending',
      },
    };
  }

  if (rawProposal.type === 'set_curfew') {
    const enabled = rawProposal.enabled ?? policy.curfew.enabled;
    // Guardrail: forbid disabling or weakening curfew via LLM (especially during active curfew)
    if (enforceGuardrails && (!enabled || curfewNow)) {
      return reject(
        'CURFEW_GUARDRAIL',
        !enabled ? '安全护栏禁止通过对话关闭宵禁' : '宵禁生效期间安全护栏禁止修改宵禁规则',
      );
    }
    const weekdayStart = String(rawProposal.weekdayStart || policy.curfew.weekdayStart || '').trim();
    const weekendStart = String(rawProposal.weekendStart || policy.curfew.weekendStart || '').trim();
    const end = String(rawProposal.end || policy.curfew.end || '').trim();
    const wdMin = parseClockMinutes(weekdayStart);
    const weMin = parseClockMinutes(weekendStart);
    const endMin = parseClockMinutes(end);
    if (wdMin < 0 || weMin < 0 || endMin < 0) {
      return reject('INVALID_CURFEW_TIME', '宵禁时间格式无效');
    }
    if (enabled && (wdMin === endMin || weMin === endMin)) {
      return reject('INVALID_CURFEW_TIME', '宵禁起止时间不能相同');
    }
    const canonical = `vigil:set_curfew:${enabled ? 1 : 0}:${weekdayStart}:${weekendStart}:${end}:${now}`;
    return {
      ok: true,
      proposal: {
        id: propId,
        title: sanitizeProposalText(rawProposal.title, '调整夜间休息时间', MAX_PROPOSAL_TITLE_LENGTH),
        summary: sanitizeProposalText(
          rawProposal.summary,
          enabled ? `每晚 ${weekdayStart} 至次日 ${end} 温和休息` : '暂时关闭夜间宵禁',
          MAX_PROPOSAL_SUMMARY_LENGTH,
        ),
        action: { type: 'set_curfew', enabled, weekdayStart, weekendStart, end },
        signature: signText(identity.privateKey, canonical),
        digest: sha256Hex(canonical),
        status: 'pending',
      },
    };
  }

  if (rawProposal.type === 'group_grant') {
    if (curfewNow && enforceGuardrails) {
      return reject('CURFEW_GUARDRAIL', '宵禁期间安全护栏禁止为应用组临时加时');
    }
    const groupId = typeof rawProposal.groupId === 'string' ? rawProposal.groupId.trim() : '';
    const group = (policy.appGroups || []).find((g) => g.id === groupId);
    if (!group) {
      return reject('UNKNOWN_GROUP', `未找到对应的应用组（${groupId || '未指定'}）`);
    }
    const rawExtra = Number(rawProposal.extraMinutes ?? 15);
    if (!Number.isFinite(rawExtra) || rawExtra <= 0) {
      return reject('INVALID_DURATION', '应用组加时时长数值无效');
    }
    const extraMinutes = Math.max(5, Math.min(45, Math.round(rawExtra)));
    const allowOutsideHours = Boolean(rawProposal.allowOutsideHours);
    const canonical = `group_grant:${group.id}:${extraMinutes}:${allowOutsideHours ? 1 : 0}:${now}`;
    return {
      ok: true,
      proposal: {
        id: propId,
        title: sanitizeProposalText(rawProposal.title, `临时多用一会 · ${group.label}`, MAX_PROPOSAL_TITLE_LENGTH),
        summary: sanitizeProposalText(
          rawProposal.summary,
          `+${extraMinutes} 分钟，按实际使用扣减，可跨天${allowOutsideHours ? '（当前时段外也可用）' : ''}`,
          MAX_PROPOSAL_SUMMARY_LENGTH,
        ),
        action: {
          type: 'group_grant',
          groupId: group.id,
          extraMinutes,
          allowOutsideHours,
        },
        signature: signText(identity.privateKey, canonical),
        digest: sha256Hex(canonical),
        status: 'pending',
      },
    };
  }

  if (rawProposal.type === 'edit_group') {
    // Guardrail: forbid wiping all apps from a group
    if (Array.isArray(rawProposal.apps) && rawProposal.apps.length === 0) {
      return reject('WIPE_GUARDRAIL', '安全护栏禁止清空应用组内的全部应用');
    }
    const groupId = typeof rawProposal.groupId === 'string' ? rawProposal.groupId.trim() : '';
    const group = (policy.appGroups || []).find((g) => g.id === groupId);
    if (!group) {
      return reject('UNKNOWN_GROUP', `未找到对应的应用组（${groupId || '未指定'}）`);
    }
    const rawTarget = rawProposal.minutes !== undefined ? Number(rawProposal.minutes) : group.minutes + 15;
    if (!Number.isFinite(rawTarget) || rawTarget < 0) {
      return reject('INVALID_DURATION', '应用组每日额度数值无效');
    }
    const targetMinutes = Math.max(0, Math.min(180, Math.round(rawTarget)));
    const before = { minutes: group.minutes, start: group.start, end: group.end };
    const after = { minutes: targetMinutes, start: group.start, end: group.end };
    const canonical = `vigil:edit_group:${group.id}:${before.minutes}->${after.minutes}:${after.start}-${after.end}`;
    return {
      ok: true,
      proposal: {
        id: propId,
        title: sanitizeProposalText(rawProposal.title, `调整每日额度 · ${group.label}`, MAX_PROPOSAL_TITLE_LENGTH),
        summary: sanitizeProposalText(
          rawProposal.summary,
          `每日额度 ${before.minutes} 分钟 → ${after.minutes} 分钟（时段 ${after.start}–${after.end} 不变）`,
          MAX_PROPOSAL_SUMMARY_LENGTH,
        ),
        action: {
          type: 'edit_group',
          groupId: group.id,
          before,
          after,
          previewDigest: sha256Hex(canonical),
        },
        signature: signText(identity.privateKey, canonical),
        digest: sha256Hex(canonical),
        status: 'pending',
      },
    };
  }

  if (rawProposal.type === 'legacy_unlock') {
    // legacy_unlock has no effect in whitelist mode
    if (policy?.mode === 'whitelist') {
      return reject('MODE_INCOMPATIBLE', '当前为专注白名单模式，不支持全局解锁（请使用精准临时放行）');
    }
    if (curfewNow && enforceGuardrails) {
      return reject('CURFEW_GUARDRAIL', '宵禁期间安全护栏禁止全局临时解锁');
    }
    const rawMins = Number(rawProposal.minutes ?? 15);
    if (!Number.isFinite(rawMins) || rawMins <= 0) {
      return reject('INVALID_DURATION', '解锁时长数值无效');
    }
    const minutes = Math.max(5, Math.min(30, Math.round(rawMins)));
    const canonical = `vigil:legacy_unlock:${minutes}:${now}`;
    return {
      ok: true,
      proposal: {
        id: propId,
        title: sanitizeProposalText(rawProposal.title, `临时放行 · ${minutes} 分钟`, MAX_PROPOSAL_TITLE_LENGTH),
        summary: sanitizeProposalText(
          rawProposal.summary,
          `短暂解除应用限制 ${minutes} 分钟，到期自动恢复`,
          MAX_PROPOSAL_SUMMARY_LENGTH,
        ),
        action: { type: 'legacy_unlock', minutes },
        signature: signText(identity.privateKey, canonical),
        digest: sha256Hex(canonical),
        status: 'pending',
      },
    };
  }

  return reject('UNSUPPORTED_PROPOSAL_TYPE', `不支持该类型的操作提案（${String(rawProposal.type || 'unknown').slice(0, 40)}）`);
}

export async function buildSignedProposal(identity, policy, rawProposal, opts = {}) {
  const result = await buildSignedProposalWithReason(identity, policy, rawProposal, opts);
  return result.ok ? result.proposal : null;
}

export async function negotiateWithGuardianServer(userText, store, opts = {}) {
  if (store.state.guardianEnabled) throw new Error('Guardian 模式禁止旧提案签名');
  const policy = store.state.policy;
  const stats = store.computeStats();
  const identity = store.identity;
  const nowDate = opts.now instanceof Date ? opts.now : new Date();
  const nowMs = nowDate.getTime();
  const minuteOfDay = nowDate.getHours() * 60 + nowDate.getMinutes();
  const dayOfWeek = nowDate.getDay();
  const curfewNow =
    typeof opts.curfewNow === 'boolean'
      ? opts.curfewNow
      : isCurfewActiveAt(policy.curfew, minuteOfDay, dayOfWeek);

  const llmConfig =
    typeof store.getLlmRuntimeConfig === 'function'
      ? store.getLlmRuntimeConfig()
      : {
          configured: Boolean(process.env.VIGIL_LLM_BASE_URL && process.env.VIGIL_LLM_API_KEY),
          baseUrl: process.env.VIGIL_LLM_BASE_URL || '',
          apiKey: process.env.VIGIL_LLM_API_KEY || '',
          model: process.env.VIGIL_LLM_MODEL || 'gpt-4o-mini',
          persona: process.env.VIGIL_LLM_PERSONA || 'gentle',
          guardianName: process.env.VIGIL_LLM_NAME || policy.agentName || 'Vigil 助手',
        };

  const pool = sharedPoolBudget(policy, store.state.bonusGrant);
  const liveTempGrants = activeTempGrants(store.state.tempGrants, nowMs);
  const allPriorMessages = (store.state.messages || []).filter(
    (m) => (m.role === 'user' || m.role === 'guardian') && m.id !== opts.currentUserMessageId,
  );
  const priorMessages = allPriorMessages.slice(-6);
  const recentProposals = allPriorMessages
    .filter((m) => m.proposal && typeof m.proposal === 'object')
    .slice(-5)
    .map((m) => m.proposal);

  const llmRes = await tryLlmNegotiation(
    userText,
    {
      policy,
      stats,
      curfewNow,
      pool,
      liveTempGrants,
      activeGrant: store.state.activeGrant,
      policyDigest: store.state.signedPolicy?.digest || '',
      tasks: policy.tasks || [],
      recentMessages: priorMessages,
      recentProposals,
      blockedTarget: opts.blockedTarget || '',
      guardianName: llmConfig.guardianName,
      persona: llmConfig.persona,
      now: nowDate,
    },
    llmConfig,
  );
  if (!llmRes.ok) {
    return llmRes;
  }

  let proposal;
  let proposalRejected;
  let replyText = llmRes.reply;

  if (llmRes.proposal) {
    const propResult = await buildSignedProposalWithReason(identity, policy, llmRes.proposal, {
      curfewNow,
      enforceLlmGuardrails: true,
    });
    if (propResult.ok) {
      proposal = propResult.proposal;
    } else {
      proposalRejected = { code: propResult.code, reason: propResult.reason };
      replyText = `${llmRes.reply}\n\n（系统提示：上述操作提案未通过安全校验，未生成确认卡片——${propResult.reason}）`;
    }
  }

  const replyNow = Date.now();
  const reply = {
    id: createUniqueId('g', replyNow),
    role: 'guardian',
    text: replyText,
    timestamp: replyNow,
    ...(opts.currentUserMessageId ? { replyTo: opts.currentUserMessageId } : {}),
    receipt: proposal ? 'signed' : undefined,
    proposal: proposal || undefined,
  };

  return {
    ok: true,
    reply,
    ...(proposalRejected ? { proposalRejected } : {}),
  };
}
