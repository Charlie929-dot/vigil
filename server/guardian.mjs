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

export const PERSONA_INSTRUCTIONS = {
  gentle: '温和陪伴型：语气温暖、共情理解、鼓励为主，不居高临下，但守住共同约定的底线。',
  clear: '原则清晰型：语气沉稳坦诚、边界明确，先看学习任务与时间预算，再给出理性决定。',
  minimal: '极简高效型：1-2 句直给结论与行动建议，不寒暄、不啰嗦。',
};

const MAX_LLM_RESPONSE_BYTES = 512 * 1024;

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

/**
 * Parse raw LLM reply content:
 * - Strips Markdown code fences (```json ... ``` or ``` ... ```)
 * - Extracts structured JSON `{ reply, proposal }` when valid
 * - Gracefully falls back to plain text `{ reply, proposal: null }` on parse failure
 */
export function parseLlmGuardianOutput(rawContent) {
  if (typeof rawContent !== 'string') return null;
  let cleaned = rawContent.trim();
  if (!cleaned) return null;

  // Strip surrounding Markdown code fences if present
  const fenceMatch = cleaned.match(/^```(?:json|JSON)?\s*\r?\n?([\s\S]*?)\r?\n?```$/);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  } else if (cleaned.startsWith('```')) {
    cleaned = cleaned
      .replace(/^```(?:json|JSON)?\s*\r?\n?/, '')
      .replace(/\r?\n?```\s*$/, '')
      .trim();
  }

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
          return {
            reply: reply.slice(0, 2000),
            proposal: parsed.proposal && typeof parsed.proposal === 'object' ? parsed.proposal : null,
            parsedJson: true,
          };
        }
      }
    } catch {
      // fall through
    }
    return null;
  };

  const direct = tryParseObject(cleaned);
  if (direct) return direct;

  // Try extracting an embedded JSON object block if the model added prose around it
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const embedded = tryParseObject(cleaned.slice(firstBrace, lastBrace + 1));
    if (embedded) return embedded;
  }

  // Graceful plain-text fallback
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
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
        detail = errText.trim().slice(0, 200);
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
      return { ok: false, latencyMs, error: '连接模型接口超时（>12s），请检查 Base URL 或网络代理' };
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
  } = ctx;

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
        const leftMins = Math.max(1, Math.ceil((tg.expiresAt - Date.now()) / 60_000));
        return `${tg.id}(${tg.kind}: ${tg.targets.join(',')}, 剩${leftMins}m)`;
      })
      .join('; ') || '无';

  const taskSummary = tasks && tasks.length > 0 ? tasks.join('；') : '暂无设定';
  const personaText = getPersonaInstruction(persona);
  const poolLine = `共享池剩余 ${Math.round(pool.remainingMinutes)}m（基础 ${Math.round(pool.baseLeftMinutes)}/${pool.baseMinutes}m + 奖励 ${Math.round(pool.earnedLeftMinutes)}/${pool.earnedMinutes}m${pool.earnedReason ? `，来源：${pool.earnedReason}` : ''}）`;

  return `你是用户的数字家长（${guardianName || policy.agentName || 'Vigil 助手'}）。
风格要求：${personaText}
请用自然中文回复，简明扼要（2-3 句话），不说教，不使用密码学或内部技术黑话。

当前实时状态：
- 今日专注：${stats.todayFocusMinutes} 分钟，履约分：${stats.trustScore}/100
- 宵禁状态：${curfewNow ? `宵禁生效中（至 ${policy.curfew.end}）` : policy.curfew.enabled ? `未到宵禁（工作日 ${policy.curfew.weekdayStart} / 周末 ${policy.curfew.weekendStart} 至 ${policy.curfew.end}）` : '未开启宵禁'}
- 助手免锁域名：[${assistantDomains.join(', ') || '无'}]
- 共享娱乐池：${poolLine}
- 活跃临时放行：[${tempSummary}]
- 应用组配额：[${groupSummary}]
- 今日任务清单：[${taskSummary}]
- 禁止网站：[${(policy.blockedDomains || []).join(', ') || '无'}]
- 允许网站：[${(policy.allowedDomains || []).join(', ') || '无'}]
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

async function tryLlmNegotiation(userText, ctx, llmConfig) {
  if (!llmConfig || !llmConfig.configured || !llmConfig.baseUrl) return null;
  if (!validateOutboundHttpUrl(llmConfig.baseUrl).ok) return null;
  if (!llmConfig.apiKey && !isLoopbackBaseUrl(llmConfig.baseUrl)) return null;

  const model = llmConfig.model || 'gpt-4o-mini';
  const systemPrompt = buildGuardianSystemPrompt(ctx);

  const historyMessages = (ctx.recentMessages || []).map((m) => ({
    role: m.role === 'guardian' ? 'assistant' : 'user',
    content: String(m.text || '').slice(0, 400),
  }));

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
    const timer = setTimeout(() => controller.abort(), 15_000);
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
        signal: controller.signal,
      });
      if (!resp.ok) {
        await resp.body?.cancel?.().catch(() => {});
        return { ok: false, status: resp.status, data: null };
      }
      const rawBody = await readResponseTextBounded(resp);
      return { ok: true, status: resp.status, data: JSON.parse(rawBody) };
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let result = await doRequest(true);
    // Some OpenAI-compatible endpoints (e.g. Ollama / gateways) reject response_format: json_object
    if (!result.ok && result.status === 400) {
      result = await doRequest(false);
    }
    if (!result.ok || !result.data) return null;
    const raw = result.data?.choices?.[0]?.message?.content;
    if (!raw) return null;
    return parseLlmGuardianOutput(raw);
  } catch {
    return null;
  }
}

export async function buildSignedProposal(identity, policy, rawProposal, opts = {}) {
  if (!rawProposal || typeof rawProposal !== 'object') return null;
  const now = Date.now();
  const propId = `prop-${now}-${crypto.randomBytes(3).toString('hex')}`;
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
    if (kind !== 'domain' && kind !== 'app') return null;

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
    if (!cleanTargets.length) return null;

    // Guardrail: never bypass curfew for non-assistantDomains sites or apps
    if (curfewNow) {
      if (kind === 'app') return null;
      if (cleanTargets.some((d) => !isAssistantHost(d, assistantDomains))) {
        return null;
      }
    }

    // Hard cap <= 60 minutes per temp_grant
    const rawMins = Number(rawProposal.minutes ?? rawProposal.extraMinutes ?? 15);
    if (!Number.isFinite(rawMins) || rawMins <= 0) return null;
    const minutes = Math.max(1, Math.min(MAX_LLM_TEMP_GRANT_MINUTES, Math.round(rawMins)));
    const canonical = `vigil:temp_grant:${kind}:${cleanTargets.join(',')}:${minutes}:${now}`;
    const kindLabel = kind === 'domain' ? '网站' : '应用';
    return {
      id: propId,
      title: rawProposal.title || `临时放行${kindLabel} · ${cleanTargets.join(', ')}`,
      summary: rawProposal.summary || `精准放行 ${cleanTargets.join(', ')} ${minutes} 分钟，到期自动恢复`,
      action: { type: 'temp_grant', kind, targets: cleanTargets, minutes },
      signature: signText(identity.privateKey, canonical),
      digest: sha256Hex(canonical),
      status: 'pending',
    };
  }

  if (rawProposal.type === 'bonus_grant') {
    const rawMins = Number(rawProposal.extraMinutes ?? rawProposal.minutes ?? 15);
    if (!Number.isFinite(rawMins) || rawMins <= 0) return null;
    // Hard cap <= 60 minutes per bonus_grant
    const extraMinutes = Math.max(1, Math.min(MAX_LLM_BONUS_GRANT_MINUTES, Math.round(rawMins)));
    const reason = normalizeReason(rawProposal.reason || '完成专注目标');
    const canonical = `vigil:bonus_grant:${extraMinutes}:${reason}:${now}`;
    return {
      id: propId,
      title: rawProposal.title || `共享池奖励 · +${extraMinutes} 分钟`,
      summary: rawProposal.summary || `奖励 +${extraMinutes} 分钟共享额度${reason ? `（${reason}）` : ''}，按实际使用扣减`,
      action: { type: 'bonus_grant', extraMinutes, reason },
      signature: signText(identity.privateKey, canonical),
      digest: sha256Hex(canonical),
      status: 'pending',
    };
  }

  if (rawProposal.type === 'set_tasks') {
    if (!Array.isArray(rawProposal.tasks)) return null;
    const tasks = normalizeTasks(rawProposal.tasks);
    const canonical = `vigil:set_tasks:${tasks.join('|')}:${now}`;
    return {
      id: propId,
      title: rawProposal.title || '更新今日任务清单',
      summary: rawProposal.summary || (tasks.length ? `已整理 ${tasks.length} 项任务：${tasks.join(' · ')}` : '清空今日任务清单'),
      action: { type: 'set_tasks', tasks },
      signature: signText(identity.privateKey, canonical),
      digest: sha256Hex(canonical),
      status: 'pending',
    };
  }

  if (rawProposal.type === 'revoke_grant') {
    const grantId = typeof rawProposal.grantId === 'string' ? rawProposal.grantId.trim() : '';
    const scope = grantId ? `id:${grantId}` : String(rawProposal.scope || 'temp').trim();
    const validScope =
      ['all', 'temp', 'groups', 'bonus', 'legacy'].includes(scope) || /^id:[a-z0-9]{4,32}$/.test(scope);
    if (!validScope) return null;
    const canonical = `vigil:revoke_grant:${scope}:${now}`;
    return {
      id: propId,
      title: rawProposal.title || '提前收拢临时放行',
      summary: rawProposal.summary || `立即收回临时放行（范围：${scope}）`,
      action: { type: 'revoke_grant', scope, ...(grantId ? { grantId } : {}) },
      signature: signText(identity.privateKey, canonical),
      digest: sha256Hex(canonical),
      status: 'pending',
    };
  }

  if (rawProposal.type === 'allow_domain' && rawProposal.domain) {
    const domain = extractHostname(rawProposal.domain);
    if (!domain) return null;
    // Guardrail: forbid bypassing curfew via allow_domain for non-assistantDomains sites
    if (curfewNow && !isAssistantHost(domain, assistantDomains)) {
      return null;
    }
    const canonical = `vigil:allow_domain:${domain}:${now}`;
    return {
      id: propId,
      title: rawProposal.title || `允许访问 · ${domain}`,
      summary: rawProposal.summary || `将 ${domain} 加入允许访问清单，不计入日常休闲额度`,
      action: { type: 'allow_domain', domain },
      signature: signText(identity.privateKey, canonical),
      digest: sha256Hex(canonical),
      status: 'pending',
    };
  }

  if (rawProposal.type === 'allow_app' && rawProposal.processName) {
    const processName = normalizeProcessName(rawProposal.processName);
    if (!processName) return null;
    if (curfewNow && enforceGuardrails) return null;
    const canonical = `vigil:allow_app:${processName}:${now}`;
    return {
      id: propId,
      title: rawProposal.title || `允许应用 · ${processName}`,
      summary: rawProposal.summary || `将 ${processName} 加入常用工作白名单`,
      action: { type: 'allow_app', processName },
      signature: signText(identity.privateKey, canonical),
      digest: sha256Hex(canonical),
      status: 'pending',
    };
  }

  if (rawProposal.type === 'set_curfew') {
    const enabled = rawProposal.enabled ?? policy.curfew.enabled;
    // Guardrail: forbid disabling or weakening curfew via LLM (especially during active curfew)
    if (enforceGuardrails && (!enabled || curfewNow)) {
      return null;
    }
    const weekdayStart = String(rawProposal.weekdayStart || policy.curfew.weekdayStart || '').trim();
    const weekendStart = String(rawProposal.weekendStart || policy.curfew.weekendStart || '').trim();
    const end = String(rawProposal.end || policy.curfew.end || '').trim();
    const wdMin = parseClockMinutes(weekdayStart);
    const weMin = parseClockMinutes(weekendStart);
    const endMin = parseClockMinutes(end);
    if (wdMin < 0 || weMin < 0 || endMin < 0) return null;
    if (enabled && (wdMin === endMin || weMin === endMin)) return null;
    const canonical = `vigil:set_curfew:${enabled ? 1 : 0}:${weekdayStart}:${weekendStart}:${end}:${now}`;
    return {
      id: propId,
      title: rawProposal.title || '调整夜间休息时间',
      summary:
        rawProposal.summary ||
        (enabled ? `每晚 ${weekdayStart} 至次日 ${end} 温和休息` : '暂时关闭夜间宵禁'),
      action: { type: 'set_curfew', enabled, weekdayStart, weekendStart, end },
      signature: signText(identity.privateKey, canonical),
      digest: sha256Hex(canonical),
      status: 'pending',
    };
  }

  if (rawProposal.type === 'group_grant' && rawProposal.groupId) {
    if (curfewNow && enforceGuardrails) return null;
    const group = (policy.appGroups || []).find((g) => g.id === rawProposal.groupId);
    if (!group) return null;
    const rawExtra = Number(rawProposal.extraMinutes ?? 15);
    if (!Number.isFinite(rawExtra) || rawExtra <= 0) return null;
    const extraMinutes = Math.max(5, Math.min(45, Math.round(rawExtra)));
    const allowOutsideHours = Boolean(rawProposal.allowOutsideHours);
    const canonical = `group_grant:${group.id}:${extraMinutes}:${allowOutsideHours ? 1 : 0}:${now}`;
    return {
      id: propId,
      title: rawProposal.title || `临时多用一会 · ${group.label}`,
      summary:
        rawProposal.summary ||
        `+${extraMinutes} 分钟，按实际使用扣减，可跨天${allowOutsideHours ? '（当前时段外也可用）' : ''}`,
      action: {
        type: 'group_grant',
        groupId: group.id,
        extraMinutes,
        allowOutsideHours,
      },
      signature: signText(identity.privateKey, canonical),
      digest: sha256Hex(canonical),
      status: 'pending',
    };
  }

  if (rawProposal.type === 'edit_group' && rawProposal.groupId) {
    // Guardrail: forbid wiping all apps from a group
    if (Array.isArray(rawProposal.apps) && rawProposal.apps.length === 0) {
      return null;
    }
    const group = (policy.appGroups || []).find((g) => g.id === rawProposal.groupId);
    if (!group) return null;
    const rawTarget = rawProposal.minutes !== undefined ? Number(rawProposal.minutes) : group.minutes + 15;
    if (!Number.isFinite(rawTarget) || rawTarget < 0) return null;
    const targetMinutes = Math.max(0, Math.min(180, Math.round(rawTarget)));
    const before = { minutes: group.minutes, start: group.start, end: group.end };
    const after = { minutes: targetMinutes, start: group.start, end: group.end };
    const canonical = `vigil:edit_group:${group.id}:${before.minutes}->${after.minutes}:${after.start}-${after.end}`;
    return {
      id: propId,
      title: rawProposal.title || `调整每日额度 · ${group.label}`,
      summary: rawProposal.summary || `每日额度 ${before.minutes} 分钟 → ${after.minutes} 分钟（时段 ${after.start}–${after.end} 不变）`,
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
    };
  }

  if (rawProposal.type === 'legacy_unlock') {
    // legacy_unlock has no effect in whitelist mode
    if (policy?.mode === 'whitelist') return null;
    if (curfewNow && enforceGuardrails) return null;
    const rawMins = Number(rawProposal.minutes ?? 15);
    if (!Number.isFinite(rawMins) || rawMins <= 0) return null;
    const minutes = Math.max(5, Math.min(30, Math.round(rawMins)));
    const canonical = `vigil:legacy_unlock:${minutes}:${now}`;
    return {
      id: propId,
      title: rawProposal.title || `临时放行 · ${minutes} 分钟`,
      summary: rawProposal.summary || `短暂解除应用限制 ${minutes} 分钟，到期自动恢复`,
      action: { type: 'legacy_unlock', minutes },
      signature: signText(identity.privateKey, canonical),
      digest: sha256Hex(canonical),
      status: 'pending',
    };
  }

  return null;
}

export async function negotiateWithGuardianServer(userText, store, opts = {}) {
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
  const priorMessages = (store.state.messages || [])
    .filter((m) => (m.role === 'user' || m.role === 'guardian') && m.id !== opts.currentUserMessageId)
    .slice(-6);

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
      blockedTarget: opts.blockedTarget || '',
      guardianName: llmConfig.guardianName,
      persona: llmConfig.persona,
    },
    llmConfig,
  );
  if (!llmRes) {
    return null;
  }

  const proposal = llmRes.proposal
    ? await buildSignedProposal(identity, policy, llmRes.proposal, {
        curfewNow,
        enforceLlmGuardrails: true,
      })
    : undefined;
  return {
    id: `g-${Date.now()}`,
    role: 'guardian',
    text: llmRes.reply,
    timestamp: Date.now(),
    receipt: proposal ? 'signed' : undefined,
    proposal: proposal || undefined,
  };
}
