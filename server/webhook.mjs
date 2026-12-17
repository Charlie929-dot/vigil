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

function isLoopbackBaseUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  } catch {
    return false;
  }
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
      signal: controller.signal,
    });
    clearTimeout(timer);

    const rawText = await res.text();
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
    clearTimeout(timer);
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
  }
}
