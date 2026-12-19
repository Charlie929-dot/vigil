import { guardianStatus } from '../../server/status';
import { useEffect, useRef, useState } from 'react';
import {
  Bot,
  CheckCircle2,
  Copy,
  KeyRound,
  Loader2,
  PlugZap,
  Save,
  Sparkles,
  Terminal,
  XCircle,
} from 'lucide-react';
import type {
  DesktopRuntimeStatus,
  GuardianTrack,
  LlmTestResult,
  PublicLlmConfig,
  SaveLlmConfigInput,
  VerifiedServerSnapshot,
} from '../types';
import {
  buildBridgeSetupPrompt,
  buildManualCommands,
  buildMcpSetupPrompt,
  buildPaConnectPrompt,
  buildRemoteLlmSetupPrompt,
  buildWebhookSetupPrompt,
  detectLlmProviderTemplate,
  getUrlOrigin,
  isLoopbackServerUrl,
  LLM_PERSONA_OPTIONS,
  LLM_PROVIDER_TEMPLATES,
  type LlmPersonaId,
  type LlmProviderId,
} from '../engine/setupGuides';

export interface GuardianBrainSetupProps {
  runtime: DesktopRuntimeStatus;
  snapshot: VerifiedServerSnapshot | null;
  compact?: boolean;
  toggleTrackSignal?: number;
  onLoadLlmConfig: () => Promise<PublicLlmConfig | null>;
  onSaveLlmConfig: (input: SaveLlmConfigInput) => Promise<PublicLlmConfig>;
  onTestLlmConnection: (draft?: { baseUrl?: string; apiKey?: string; model?: string }) => Promise<LlmTestResult>;
  onCopyText: (text: string) => Promise<void>;
  onSaved?: () => Promise<void> | void;
}

const DEFAULT_GUARDIAN_NAME = 'Vigil 助手';

export function resolveHydratedTrack(params: {
  currentTrack: GuardianTrack;
  loadedMode?: GuardianTrack;
  userSelectedTrack: boolean;
  paActive: boolean;
}): GuardianTrack {
  if (params.userSelectedTrack || params.paActive) {
    return params.currentTrack;
  }
  if (params.loadedMode === 'llm' || params.loadedMode === 'external_pa') {
    return params.loadedMode;
  }
  return params.currentTrack;
}

export function GuardianBrainSetup(props: GuardianBrainSetupProps) {
  const { runtime, snapshot } = props;
  if (runtime.isDesktop) return <DesktopBrainSetup {...props} />;
  const status = guardianStatus(snapshot?.agentBrain, runtime);
  return (
    <div className="soft-banner">
      {runtime.connectionMode === 'remote'
        ? '浏览器只读 · ' + status.label + (status.llmReady && snapshot?.agentBrain?.llmModel ? ' · ' + snapshot.agentBrain.llmModel : '') + '。请在服务端管理连接。'
        : '浏览器本地预览不连接 AI 家长。请配对远程服务器或使用桌面端。'}
    </div>
  );
}

function DesktopBrainSetup({
  runtime,
  snapshot,
  compact = false,
  toggleTrackSignal = 0,
  onLoadLlmConfig,
  onSaveLlmConfig,
  onTestLlmConnection,
  onCopyText,
  onSaved,
}: GuardianBrainSetupProps) {
  const status = guardianStatus(snapshot?.agentBrain, runtime);
  const paActive = ['relay', 'webhook', 'mcp_inbox'].includes(status.mode);

  const [track, setTrack] = useState<GuardianTrack>(() =>
    runtime.guardianTrack === 'external_pa' || paActive ? 'external_pa' : 'llm',
  );
  const [switchingToPa, setSwitchingToPa] = useState(false);
  const [paSwitchErr, setPaSwitchErr] = useState('');

  // Refs to ensure initial config hydration runs strictly once on mount
  // and never overrides manual tab selection or unsaved form edits.
  const onLoadLlmConfigRef = useRef(onLoadLlmConfig);
  onLoadLlmConfigRef.current = onLoadLlmConfig;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const paActiveRef = useRef(paActive);
  paActiveRef.current = paActive;
  const userSelectedTrackRef = useRef(false);
  const userEditedFormRef = useRef(false);
  const lastToggleSignalRef = useRef(0);

  // External toggle signal from SettingsDrawer health bar "切换" button
  useEffect(() => {
    if (!toggleTrackSignal || toggleTrackSignal === lastToggleSignalRef.current) return;
    lastToggleSignalRef.current = toggleTrackSignal;
    userSelectedTrackRef.current = true;
    setTrack((prev) => (prev === 'llm' ? 'external_pa' : 'llm'));
  }, [toggleTrackSignal]);

  // Track 1: Built-in LLM form state
  const [providerId, setProviderId] = useState<LlmProviderId>('openai');
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('gpt-4o-mini');
  const [guardianName, setGuardianName] = useState(
    snapshot?.agentName && snapshot.agentName !== 'Personal Agent'
      ? snapshot.agentName
      : DEFAULT_GUARDIAN_NAME,
  );
  const [persona, setPersona] = useState<LlmPersonaId>('clear');
  const [hasSavedKey, setHasSavedKey] = useState(false);
  const [savedKeyMasked, setSavedKeyMasked] = useState('');
  const [savedBaseUrl, setSavedBaseUrl] = useState('');
  const [dpapiProtected, setDpapiProtected] = useState(Boolean(runtime.dpapiProtected));
  const [clearingKey, setClearingKey] = useState(false);
  const [llmSaving, setLlmSaving] = useState(false);
  const [llmTesting, setLlmTesting] = useState(false);
  const [llmFeedback, setLlmFeedback] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);

  // Track 2: External PA tabs
  const [paTab, setPaTab] = useState<'prompt' | 'bridge' | 'mcp' | 'webhook'>('prompt');
  const [bridgeShell, setBridgeShell] = useState<'bash' | 'ps'>('ps');
  const [copiedKey, setCopiedKey] = useState('');
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let alive = true;
    void onLoadLlmConfigRef
      .current()
      .then((cfg) => {
        if (!alive || !cfg) return;
        setTrack((prev) =>
          resolveHydratedTrack({
            currentTrack: prev,
            loadedMode: cfg.mode,
            userSelectedTrack: userSelectedTrackRef.current,
            paActive: paActiveRef.current,
          }),
        );
        if (!userEditedFormRef.current) {
          if (cfg.baseUrl) {
            setBaseUrl(cfg.baseUrl);
            setProviderId(detectLlmProviderTemplate(cfg.baseUrl));
          } else if (cfg.provider) {
            const matched = LLM_PROVIDER_TEMPLATES.find((t) => t.id === cfg.provider);
            if (matched) setProviderId(matched.id);
          }
          if (cfg.model) setModel(cfg.model);
          if (cfg.guardianName) setGuardianName(cfg.guardianName);
          if (cfg.persona === 'gentle' || cfg.persona === 'clear' || cfg.persona === 'minimal') {
            setPersona(cfg.persona);
          }
        }
        setHasSavedKey(Boolean(cfg.hasApiKey));
        setSavedKeyMasked(cfg.apiKeyMasked || '');
        setSavedBaseUrl(cfg.baseUrl || '');
        setDpapiProtected(Boolean(cfg.dpapiProtected));
      })
      .catch(() => {
        // Fallback to snapshot agentBrain hints if available
        const snap = snapshotRef.current;
        if (!alive || userEditedFormRef.current) return;
        if (snap?.agentBrain?.llmBaseUrl) {
          setBaseUrl(snap.agentBrain.llmBaseUrl);
          setProviderId(detectLlmProviderTemplate(snap.agentBrain.llmBaseUrl));
        }
        if (snap?.agentBrain?.llmModel) {
          setModel(snap.agentBrain.llmModel);
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  const handleSelectTrack = (next: GuardianTrack) => {
    userSelectedTrackRef.current = true;
    setTrack(next);
  };

  const activeTemplate =
    LLM_PROVIDER_TEMPLATES.find((t) => t.id === providerId) ?? LLM_PROVIDER_TEMPLATES[0];

  const handleSelectProvider = (id: LlmProviderId) => {
    userEditedFormRef.current = true;
    setProviderId(id);
    setLlmFeedback(null);
    const tpl = LLM_PROVIDER_TEMPLATES.find((t) => t.id === id);
    if (!tpl) return;
    if (id !== 'custom') {
      setBaseUrl(tpl.baseUrl);
      if (tpl.defaultModel) setModel(tpl.defaultModel);
    }
  };

  const currentOrigin = getUrlOrigin(baseUrl);
  const savedOrigin = getUrlOrigin(savedBaseUrl);
  const savedKeyMatchesOrigin = Boolean(
    hasSavedKey && (!savedOrigin || (currentOrigin && currentOrigin === savedOrigin)),
  );
  const originChangedWithSavedKey = Boolean(hasSavedKey && savedOrigin && currentOrigin !== savedOrigin);

  const buildPayload = (): SaveLlmConfigInput => ({
    mode: 'llm',
    provider: providerId,
    baseUrl: baseUrl.trim(),
    apiKey: apiKey.trim() || undefined,
    model: model.trim(),
    guardianName: guardianName.trim() || DEFAULT_GUARDIAN_NAME,
    persona,
  });

  const handleClearSavedKey = async () => {
    setLlmFeedback(null);
    setClearingKey(true);
    try {
      const saved = await onSaveLlmConfig({ clearApiKey: true });
      setHasSavedKey(Boolean(saved.hasApiKey));
      setSavedKeyMasked(saved.apiKeyMasked || '');
      setApiKey('');
      setLlmFeedback({ tone: 'ok', text: '已清除本机保存的 API Key' });
      await onSaved?.();
    } catch (err) {
      setLlmFeedback({
        tone: 'err',
        text: err instanceof Error ? err.message : '清除 API Key 失败',
      });
    } finally {
      setClearingKey(false);
    }
  };

  const handleSaveLlm = async () => {
    setLlmFeedback(null);
    const payload = buildPayload();
    if (!payload.baseUrl) {
      setLlmFeedback({ tone: 'err', text: '请先填写 Base URL' });
      return;
    }
    if (!payload.model) {
      setLlmFeedback({ tone: 'err', text: '请先填写 Model 名称' });
      return;
    }
    if (!activeTemplate.apiKeyOptional && !payload.apiKey && !savedKeyMatchesOrigin) {
      setLlmFeedback({
        tone: 'err',
        text: originChangedWithSavedKey
          ? '检测到 Base URL 域名已变更，为防止旧 Key 泄露，请为新接口重新填写 API Key'
          : '请填写 API Key（Ollama 本机模式可留空）',
      });
      return;
    }
    if (originChangedWithSavedKey && !payload.apiKey && activeTemplate.apiKeyOptional) {
      payload.clearApiKey = true;
    }
    setLlmSaving(true);
    try {
      const saved = await onSaveLlmConfig(payload);
      setHasSavedKey(Boolean(saved.hasApiKey));
      setSavedKeyMasked(saved.apiKeyMasked || '');
      setSavedBaseUrl(saved.baseUrl || payload.baseUrl || '');
      setDpapiProtected(Boolean(saved.dpapiProtected));
      setApiKey('');
      setLlmFeedback({
        tone: 'ok',
        text:
          runtime.connectionMode === 'remote'
            ? `已在本机保存配置（${saved.model || payload.model}）。当前为远程服务器模式，需在服务端配置 VIGIL_LLM_* 环境变量后才会生效。`
            : `已保存并启用内置 LLM（${saved.model || payload.model}）`,
      });
      await onSaved?.();
    } catch (err) {
      setLlmFeedback({
        tone: 'err',
        text: err instanceof Error ? err.message : '保存 LLM 配置失败',
      });
    } finally {
      setLlmSaving(false);
    }
  };

  const handleTestLlm = async () => {
    setLlmFeedback(null);
    const payload = buildPayload();
    if (!payload.baseUrl || !payload.model) {
      setLlmFeedback({ tone: 'err', text: '测试前请先填写 Base URL 与 Model' });
      return;
    }
    if (!activeTemplate.apiKeyOptional && !payload.apiKey && !savedKeyMatchesOrigin) {
      setLlmFeedback({
        tone: 'err',
        text: originChangedWithSavedKey
          ? 'Base URL 域名已变更，为防止泄露原服务商 Key，请先填写新接口的 API Key 再测试'
          : '测试前请填写 API Key（Ollama 本机模式可留空）',
      });
      return;
    }
    setLlmTesting(true);
    try {
      const res = await onTestLlmConnection({
        baseUrl: payload.baseUrl,
        apiKey: payload.apiKey,
        model: payload.model,
      });
      if (res.ok) {
        const latency = typeof res.latencyMs === 'number' ? ` · ${res.latencyMs}ms` : '';
        setLlmFeedback({
          tone: 'ok',
          text: `连接成功（${res.model || payload.model}${latency}）`,
        });
      } else {
        setLlmFeedback({
          tone: 'err',
          text: res.error || '连接测试未通过，请检查 Base URL、API Key 与模型名称',
        });
      }
    } catch (err) {
      setLlmFeedback({
        tone: 'err',
        text: err instanceof Error ? err.message : '连接测试失败',
      });
    } finally {
      setLlmTesting(false);
    }
  };

  const markCopied = async (key: string, text: string) => {
    await onCopyText(text);
    if (!mountedRef.current) return;
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) setCopiedKey('');
    }, 1800);
  };

  const handleSwitchToExternalPa = async () => {
    setPaSwitchErr('');
    setSwitchingToPa(true);
    try {
      await onSaveLlmConfig({ mode: 'external_pa' });
      await onSaved?.();
    } catch (err) {
      setPaSwitchErr(err instanceof Error ? err.message : '切换为自有 PA 模式失败，请稍后重试');
    } finally {
      setSwitchingToPa(false);
    }
  };

  const llmCurrentlyActive = status.llmReady;

  const guideCtx = {
    serverUrl: runtime.serverUrl || 'http://127.0.0.1:47820',
    adminToken: runtime.localAdminToken,
    isLocal: runtime.connectionMode === 'local',
  };
  const paPrompt = buildPaConnectPrompt(guideCtx);
  const manualCmds = buildManualCommands(guideCtx);
  const authorityMode = snapshot?.authorityMode || runtime.authorityMode || 'server';

  return (
    <div className={`brain-setup ${compact ? 'is-compact' : ''}`}>
      {/* Dual-Track Switcher */}
      <div className="brain-track-switch" role="tablist" aria-label="数字家长接入方式">
        <button
          type="button"
          role="tab"
          aria-selected={track === 'llm'}
          className={`brain-track-btn ${track === 'llm' ? 'active' : ''}`}
          onClick={() => handleSelectTrack('llm')}
        >
          <Sparkles size={14} />
          <span>开箱直连 LLM</span>
          <em className="brain-track-tag">推荐</em>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={track === 'external_pa'}
          className={`brain-track-btn ${track === 'external_pa' ? 'active' : ''}`}
          onClick={() => handleSelectTrack('external_pa')}
        >
          <Terminal size={14} />
          <span>自有 Personal Agent</span>
          <em className="brain-track-tag">进阶</em>
        </button>
      </div>

      {/* TRACK 1: Built-in LLM Guardian */}
      {track === 'llm' && (
        <div className="brain-panel">
          <div className="brain-provider-wrap" role="group" aria-label="服务商快捷模板">
            {LLM_PROVIDER_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className={`pill-choice sm ${providerId === tpl.id ? 'active' : ''}`}
                onClick={() => handleSelectProvider(tpl.id)}
              >
                {tpl.label}
              </button>
            ))}
          </div>
          <div style={{ fontSize: 12, color: 'var(--ink-tertiary)', lineHeight: 1.45, marginTop: -2 }}>
            {activeTemplate.hint}
          </div>

          {runtime.connectionMode === 'remote' && (
            <div className="soft-banner tone-amber" style={{ fontSize: 12, lineHeight: 1.5, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div>
                当前连接的是远程守护服务端：此处保存的 API Key 仅存放在本机桌面端，不会自动推送到远程服务器。请在远程服务端设置 <code>VIGIL_LLM_BASE_URL</code> / <code>VIGIL_LLM_API_KEY</code> / <code>VIGIL_LLM_MODEL</code> 以启用内置 LLM。
              </div>
              <button
                type="button"
                className="btn btn-sm"
                style={{ alignSelf: 'flex-start' }}
                onClick={() => void markCopied('remote-llm-prompt', buildRemoteLlmSetupPrompt(guideCtx.serverUrl))}
              >
                {copiedKey === 'remote-llm-prompt' ? <CheckCircle2 size={13} /> : <Bot size={13} />}
                {copiedKey === 'remote-llm-prompt' ? '已复制提示词 ✓' : '复制给 Agent 的配置提示词'}
              </button>
            </div>
          )}

          <div className={`brain-form-grid ${compact ? 'is-compact' : ''}`}>
            <label className="field-group brain-span-2">
              <span className="field-label">Base URL</span>
              <input
                className="text-input mono"
                style={{ height: 34, fontSize: 12.5 }}
                value={baseUrl}
                onChange={(e) => {
                  userEditedFormRef.current = true;
                  setBaseUrl(e.target.value);
                  setProviderId(detectLlmProviderTemplate(e.target.value));
                }}
                placeholder="https://api.openai.com/v1"
              />
            </label>

            <label className="field-group brain-span-2">
              <div className="brain-label-row">
                <span className="field-label">
                  API Key{activeTemplate.apiKeyOptional ? '（本机可选）' : ''}
                </span>
                {hasSavedKey && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span
                      className={`chip ${originChangedWithSavedKey ? 'chip-brass' : 'chip-emerald'}`}
                      style={{ padding: '1px 8px', fontSize: 11 }}
                    >
                      <KeyRound size={11} />
                      {originChangedWithSavedKey
                        ? `原接口 Key ${savedKeyMasked || '••••'}（不同域名不会自动复用）`
                        : `已加密保存 ${savedKeyMasked || '••••'}`}
                    </span>
                    <button
                      type="button"
                      className="text-link"
                      style={{ fontSize: 11, color: 'var(--crimson)' }}
                      disabled={clearingKey || llmSaving || llmTesting}
                      onClick={() => void handleClearSavedKey()}
                    >
                      {clearingKey ? '清除中…' : '清除已存 Key'}
                    </button>
                  </div>
                )}
              </div>
              <input
                type="password"
                autoComplete="off"
                className="text-input mono"
                style={{ height: 34, fontSize: 12.5 }}
                value={apiKey}
                onChange={(e) => {
                  userEditedFormRef.current = true;
                  setApiKey(e.target.value);
                }}
                placeholder={
                  savedKeyMatchesOrigin
                    ? '已安全保存，留空保持不变或输入新 Key 覆盖'
                    : activeTemplate.keyPlaceholder
                }
              />
            </label>

            <label className="field-group">
              <span className="field-label">Model</span>
              <input
                className="text-input mono"
                style={{ height: 34, fontSize: 12.5 }}
                value={model}
                onChange={(e) => {
                  userEditedFormRef.current = true;
                  setModel(e.target.value);
                }}
                placeholder="gpt-4o-mini / qwen2.5:7b"
              />
            </label>

            <label className="field-group">
              <span className="field-label">数字家长名称</span>
              <input
                className="text-input"
                style={{ height: 34, fontSize: 12.5 }}
                value={guardianName}
                onChange={(e) => {
                  userEditedFormRef.current = true;
                  setGuardianName(e.target.value);
                }}
                placeholder={DEFAULT_GUARDIAN_NAME}
              />
            </label>
          </div>

          <div className="field-group">
            <span className="field-label">人格风格</span>
            <div className="brain-persona-row" role="radiogroup" aria-label="人格风格">
              {LLM_PERSONA_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={persona === opt.id}
                  className={`brain-persona-card ${persona === opt.id ? 'active' : ''}`}
                  onClick={() => {
                    userEditedFormRef.current = true;
                    setPersona(opt.id);
                  }}
                >
                  <strong>{opt.label}</strong>
                  <span>{opt.desc}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="brain-actions-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={llmSaving || llmTesting}
              onClick={() => void handleSaveLlm()}
            >
              {llmSaving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
              {llmSaving ? '保存中…' : '保存配置'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={llmTesting || llmSaving}
              onClick={() => void handleTestLlm()}
            >
              {llmTesting ? <Loader2 size={13} className="spin" /> : <PlugZap size={13} />}
              {llmTesting ? '测试中…' : '测试连接'}
            </button>
            <span className="brain-sec-note">
              {runtime.isDesktop
                ? dpapiProtected
                  ? 'API Key 通过 Windows DPAPI 加密保存，不落明文。'
                  : 'API Key 保存于本机受限信任库，不落明文到 state.json。'
                : '服务端仅在内存中持有密钥，接口不回显明文。'}
            </span>
          </div>

          {llmFeedback && (
            <div
              className={`soft-banner ${llmFeedback.tone === 'ok' ? 'tone-emerald' : 'tone-crimson'}`}
              style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, padding: '8px 12px' }}
            >
              {llmFeedback.tone === 'ok' ? (
                <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
              ) : (
                <XCircle size={14} style={{ flexShrink: 0 }} />
              )}
              <span>{llmFeedback.text}</span>
            </div>
          )}
        </div>
      )}

      {/* TRACK 2: External Personal Agent */}
      {track === 'external_pa' && (
        <div className="brain-panel">
          {llmCurrentlyActive && (
            <div
              className="soft-banner"
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '8px 11px', fontSize: 12 }}
            >
              <span style={{ color: 'var(--ink-secondary)' }}>
                当前正在使用内置 LLM；如需改为由自有 PA 接管（会保留已保存的 API Key）：
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={switchingToPa}
                onClick={() => void handleSwitchToExternalPa()}
              >
                {switchingToPa ? <Loader2 size={12} className="spin" /> : null}
                切换为自有 PA 模式
              </button>
            </div>
          )}
          {paSwitchErr && (
            <div
              className="soft-banner tone-crimson"
              style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, padding: '8px 11px' }}
            >
              <XCircle size={14} style={{ flexShrink: 0 }} />
              <span>{paSwitchErr}</span>
            </div>
          )}
          <div className="brain-pa-head">
            <div className="guide-tab-row">
              <button
                type="button"
                className={`pill-choice sm ${paTab === 'prompt' ? 'active' : ''}`}
                onClick={() => setPaTab('prompt')}
              >
                给 PA 的提示词
              </button>
              <button
                type="button"
                className={`pill-choice sm ${paTab === 'bridge' ? 'active' : ''}`}
                onClick={() => setPaTab('bridge')}
              >
                Relay Bridge
              </button>
              <button
                type="button"
                className={`pill-choice sm ${paTab === 'mcp' ? 'active' : ''}`}
                onClick={() => setPaTab('mcp')}
              >
                stdio MCP
              </button>
              <button
                type="button"
                className={`pill-choice sm ${paTab === 'webhook' ? 'active' : ''}`}
                onClick={() => setPaTab('webhook')}
              >
                Webhook
              </button>
            </div>
            {authorityMode === 'external_pa' && (
              <span className="chip chip-emerald" style={{ fontSize: 11 }}>
                PA 独立私钥权威
              </span>
            )}
          </div>

          {paTab === 'prompt' && (
            <>
              <div className="setup-row-head" style={{ marginBottom: 0 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--ink-secondary)' }}>
                  <Bot size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                  把提示词发给你的 Personal Agent，连入后自动声明身份并激活实时对话。
                </span>
                {runtime.localAdminToken && (
                  <span className="chip chip-emerald" style={{ fontSize: 11 }}>
                    已填本机 Token
                  </span>
                )}
              </div>
              {isLoopbackServerUrl(guideCtx.serverUrl) && (
                <div className="soft-banner tone-amber" style={{ fontSize: 12, lineHeight: 1.5 }}>
                  提示：当前服务地址 <code>{guideCtx.serverUrl}</code> 为本机回环，仅同一台电脑上的 Agent 可直接连接；若你的 Agent 运行在云端、容器或独立虚拟机，请先在「守护服务端」切换为自托管服务器地址。
                </div>
              )}
              <pre className="code-block" style={{ maxHeight: compact ? 148 : 180, whiteSpace: 'pre-wrap' }}>
                {paPrompt}
              </pre>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ alignSelf: 'flex-start' }}
                onClick={() => void markCopied('pa-prompt', paPrompt)}
              >
                {copiedKey === 'pa-prompt' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                {copiedKey === 'pa-prompt' ? '已复制完整提示词 ✓' : '一键复制接入提示词'}
              </button>
            </>
          )}

          {paTab === 'bridge' && (
            <>
              <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
                全出站 WebSocket 中继（免公网入站，自动跳过内网代理）；隔离沙箱可附加 <code>VIGIL_PROXY=host:port</code>。本机控制端口 <code>127.0.0.1:47826</code> 需携带 <code>X-Vigil-Bridge-Secret</code>（自动写入 <code>~/.vigil/bridge-secret</code>）。
              </div>
              <div className="guide-tab-row">
                <button
                  type="button"
                  className={`pill-choice sm ${bridgeShell === 'ps' ? 'active' : ''}`}
                  onClick={() => setBridgeShell('ps')}
                >
                  Windows PowerShell
                </button>
                <button
                  type="button"
                  className={`pill-choice sm ${bridgeShell === 'bash' ? 'active' : ''}`}
                  onClick={() => setBridgeShell('bash')}
                >
                  Linux / macOS Bash
                </button>
              </div>
              <pre className="code-block" style={{ fontSize: 11, whiteSpace: 'pre-wrap' }}>
                {bridgeShell === 'ps' ? manualCmds.bridgeCmdPs : manualCmds.bridgeCmd}
              </pre>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() =>
                    void markCopied(
                      bridgeShell === 'ps' ? 'pa-bridge-prompt-ps' : 'pa-bridge-prompt',
                      buildBridgeSetupPrompt(guideCtx, bridgeShell),
                    )
                  }
                >
                  {copiedKey === (bridgeShell === 'ps' ? 'pa-bridge-prompt-ps' : 'pa-bridge-prompt') ? (
                    <CheckCircle2 size={13} />
                  ) : (
                    <Bot size={13} />
                  )}
                  {copiedKey === (bridgeShell === 'ps' ? 'pa-bridge-prompt-ps' : 'pa-bridge-prompt')
                    ? '已复制提示词 ✓'
                    : '复制给 Agent 的提示词'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    void markCopied(
                      bridgeShell === 'ps' ? 'pa-bridge-ps' : 'pa-bridge',
                      bridgeShell === 'ps' ? manualCmds.bridgeCmdPs : manualCmds.bridgeCmd,
                    )
                  }
                >
                  {copiedKey === (bridgeShell === 'ps' ? 'pa-bridge-ps' : 'pa-bridge') ? (
                    <CheckCircle2 size={13} />
                  ) : (
                    <Copy size={13} />
                  )}
                  {copiedKey === (bridgeShell === 'ps' ? 'pa-bridge-ps' : 'pa-bridge')
                    ? '已复制 Bridge 命令'
                    : bridgeShell === 'ps'
                      ? '复制 PowerShell 命令'
                      : '复制 Bash 命令'}
                </button>
              </div>
            </>
          )}

          {paTab === 'mcp' && (
            <>
              <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
                适用于 Claude Desktop / Cursor / Codex 等支持 stdio MCP 的客户端（请将 <code>/path/to/vigil/server/mcp.mjs</code> 替换为实际<strong>绝对路径</strong>）。支持配合 <code>node server/pa-signer.mjs init</code> 启用 PA 独立私钥签名权威；非常驻 Agent 可配合 <code>vigil_get_inbox</code> 定时唤醒。
              </div>
              <pre className="code-block" style={{ maxHeight: 135 }}>
                {manualCmds.mcpConfigJson}
              </pre>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void markCopied('pa-mcp-prompt', buildMcpSetupPrompt(guideCtx))}
                >
                  {copiedKey === 'pa-mcp-prompt' ? <CheckCircle2 size={13} /> : <Bot size={13} />}
                  {copiedKey === 'pa-mcp-prompt' ? '已复制提示词 ✓' : '复制给 Agent 的提示词'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void markCopied('pa-mcp', manualCmds.mcpConfigJson)}
                >
                  {copiedKey === 'pa-mcp' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                  {copiedKey === 'pa-mcp' ? '已复制 MCP 配置' : '复制 MCP 配置'}
                </button>
              </div>
            </>
          )}

          {paTab === 'webhook' && (
            <>
              {snapshot?.agentBrain?.lastWebhookError && (
                <div className="soft-banner tone-crimson" style={{ fontSize: 12 }}>
                  最近推送异常：{snapshot.agentBrain.lastWebhookError}
                </div>
              )}
              <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
                在服务端环境变量中配置 Webhook 回调地址，即可将用户请求推送至自有 Agent 网关：
              </div>
              <pre className="code-block" style={{ fontSize: 11 }}>
                {manualCmds.webhookEnv}
              </pre>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void markCopied('pa-webhook-prompt', buildWebhookSetupPrompt(guideCtx))}
                >
                  {copiedKey === 'pa-webhook-prompt' ? <CheckCircle2 size={13} /> : <Bot size={13} />}
                  {copiedKey === 'pa-webhook-prompt' ? '已复制提示词 ✓' : '复制给 Agent 的提示词'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void markCopied('pa-webhook', manualCmds.webhookEnv)}
                >
                  {copiedKey === 'pa-webhook' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                  {copiedKey === 'pa-webhook' ? '已复制 Webhook 模板' : '复制 Webhook 模板'}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
