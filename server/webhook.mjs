export function maskWebhookUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  try {
    const u = new URL(clean);
    const hasQuery = Boolean(u.search);
    return `${u.protocol}//${u.host}${u.pathname}${hasQuery ? '?…' : ''}`;
  } catch {
    return clean.slice(0, 48);
  }
}

const MAX_WEBHOOK_RESPONSE_BYTES = 256 * 1024;

function normalizeHostname(rawHost) {
  return String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function isLoopbackBaseUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const h = normalizeHostname(u.hostname);
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch {
    return false;
  }
}

function isBlockedMetadataOrLinkLocalHost(rawHost) {
  const h = normalizeHostname(rawHost);
  if (!h) return true;
  if (
    h === '0.0.0.0' ||
    h === '::' ||
    h === '::ffff:0:0' ||
    h === '::ffff:0.0.0.0' ||
    h === 'metadata.google.internal' ||
    h === 'metadata.goog' ||
    h === '100.100.100.200' ||
    h === '::ffff:100.100.100.200' ||
    h === '::ffff:6464:64c8' ||
    h === 'fd00:ec2::254'
  ) {
    return true;
  }
  if (h.startsWith('169.254.')) return true;
  if (h.startsWith('::ffff:169.254.') || h.startsWith('::ffff:a9fe:')) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(h)) return true;
  return false;
}

export function validateOutboundHttpUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return { ok: false, error: 'URL 不能为空' };
  let u;
  try {
    u = new URL(clean);
  } catch {
    return { ok: false, error: 'URL 格式无效' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: '仅允许 http:// 或 https:// 协议' };
  }
  if (isBlockedMetadataOrLinkLocalHost(u.hostname)) {
    return { ok: false, error: '禁止访问链路本地或云元数据地址' };
  }
  return { ok: true, url: u };
}

async function readTextBounded(res, maxBytes = MAX_WEBHOOK_RESPONSE_BYTES) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    return (await res.text()).slice(0, maxBytes);
  }
  const reader = res.body.getReader();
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

export function getAgentBrainConfig(overrides = {}) {
  const webhookUrl = String(
    overrides.webhookUrl ?? process.env.VIGIL_AGENT_WEBHOOK_URL ?? '',
  ).trim();
  const webhookToken = String(
    overrides.webhookToken ?? process.env.VIGIL_AGENT_WEBHOOK_TOKEN ?? '',
  ).trim();
  const webhookHeader =
    String(overrides.webhookHeader ?? process.env.VIGIL_AGENT_WEBHOOK_HEADER ?? 'Authorization').trim() ||
    'Authorization';
  const timeoutRaw = Number(
    overrides.webhookTimeoutMs ?? process.env.VIGIL_AGENT_WEBHOOK_TIMEOUT_MS ?? 45000,
  );
  const webhookTimeoutMs = Number.isFinite(timeoutRaw)
    ? Math.max(3000, Math.min(120000, timeoutRaw))
    : 45000;
  const publicUrl = String(overrides.publicUrl ?? process.env.VIGIL_PUBLIC_URL ?? '')
    .trim()
    .replace(/\/$/, '');

  const llmBaseUrl = String(overrides.llmBaseUrl ?? overrides.llm?.baseUrl ?? process.env.VIGIL_LLM_BASE_URL ?? '').trim();
  const llmApiKey = String(overrides.llmApiKey ?? overrides.llm?.apiKey ?? process.env.VIGIL_LLM_API_KEY ?? '').trim();
  const llmConfigured =
    typeof overrides.llmConfigured === 'boolean'
      ? overrides.llmConfigured
      : Boolean(llmBaseUrl && (llmApiKey || isLoopbackBaseUrl(llmBaseUrl)));
  const explicitMode = String(overrides.agentMode ?? process.env.VIGIL_AGENT_MODE ?? '')
    .trim()
    .toLowerCase();

  let mode = 'unconfigured';
  if (['relay', 'webhook', 'mcp_inbox', 'llm', 'unconfigured'].includes(explicitMode)) {
    mode = explicitMode;
  } else if (webhookUrl) {
    mode = 'webhook';
  } else if (llmConfigured) {
    mode = 'llm';
  }

  return {
    mode,
    explicitMode,
    webhookUrl,
    webhookToken,
    webhookHeader,
    webhookTimeoutMs,
    publicUrl,
    webhookConfigured: Boolean(webhookUrl),
    webhookUrlMasked: maskWebhookUrl(webhookUrl),
    llmConfigured,
  };
}

export async function dispatchAgentWebhook(eventName, payload, config) {
  if (!config?.webhookUrl) {
    return { kind: 'error', error: '尚未配置 VIGIL_AGENT_WEBHOOK_URL' };
  }
  const urlCheck = validateOutboundHttpUrl(config.webhookUrl);
  if (!urlCheck.ok) {
    return { kind: 'error', error: `无效的 Webhook URL：${urlCheck.error}` };
  }

  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Vigil-Event': eventName,
  };

  if (config.webhookToken) {
    if (
      config.webhookHeader.toLowerCase() === 'authorization' &&
      !/^bearer\s+/i.test(config.webhookToken)
    ) {
      headers[config.webhookHeader] = `Bearer ${config.webhookToken}`;
    } else {
      headers[config.webhookHeader] = config.webhookToken;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.webhookTimeoutMs || 45000);

  try {
    const res = await fetch(config.webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        event: eventName,
        timestamp: Date.now(),
        ...payload,
      }),
      redirect: 'error',
      signal: controller.signal,
    });

    const rawText = await readTextBounded(res);
    const trimmed = rawText.trim();

    if (!res.ok) {
      const snippet = trimmed.slice(0, 120);
      return {
        kind: 'error',
        status: res.status,
        error: `Personal Agent Webhook 返回异常 (${res.status})${snippet ? `：${snippet}` : ''}`,
      };
    }

    if (res.status === 202 || !trimmed) {
      return { kind: 'accepted' };
    }

    try {
      const data = JSON.parse(trimmed);
      const replyCandidate =
        data?.reply ??
        data?.text ??
        data?.message ??
        data?.output ??
        data?.content ??
        data?.choices?.[0]?.message?.content;

      if (data?.accepted === true && !replyCandidate) {
        return { kind: 'accepted' };
      }

      if (typeof replyCandidate === 'string' && replyCandidate.trim()) {
        return {
          kind: 'reply',
          reply: replyCandidate.trim(),
          proposal: data?.proposal || undefined,
        };
      }

      return { kind: 'accepted' };
    } catch {
      return {
        kind: 'reply',
        reply: trimmed.slice(0, 2000),
      };
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      return {
        kind: 'error',
        error: `Personal Agent 响应超时（>${Math.round((config.webhookTimeoutMs || 45000) / 1000)}s），若 PA 所在环境无法接收公网/内网入站连接，请改用全出站 Relay Bridge 模式`,
      };
    }
    return {
      kind: 'error',
      error: `无法连接 Personal Agent Webhook：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
