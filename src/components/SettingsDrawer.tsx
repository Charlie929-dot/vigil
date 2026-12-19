import { LegacyConnection } from './LegacyConnection';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  Check,
  CheckCircle2,
  Compass,
  Copy,
  Download,
  EyeOff,
  FolderOpen,
  Globe,
  KeyRound,
  Loader2,
  Moon,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sliders,
  Sparkles,
  Sun,
  Upload,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import type {
  CompanionStatus,
  DesktopRuntimeStatus,
  LlmTestResult,
  LocalGuardianConfig,
  LocalModelCandidate,
  PolicyConfig,
  PublicLlmConfig,
  SaveLlmConfigInput,
  VerifiedServerSnapshot,
} from '../types';
import {
  parseAgentLockConfig,
  serializeAgentLockConfig,
  serializeMcpConfigPayload,
} from '../engine/policy';
import {
  detectLlmProviderTemplate,
  getUrlOrigin,
  LLM_PERSONA_OPTIONS,
  LLM_PROVIDER_TEMPLATES,
  type LlmPersonaId,
  type LlmProviderId,
} from '../engine/setupGuides';
import { CompanionPanel } from './CompanionPanel';

export type SettingsTab = 'guardian' | 'companion' | 'extension' | 'general';

interface SettingsDrawerProps {
  open: boolean;
  initialTab?: SettingsTab;
  theme: 'day' | 'night';
  runtime: DesktopRuntimeStatus;
  snapshot: VerifiedServerSnapshot;
  onClose: () => void;
  onToggleTheme: (next: 'day' | 'night') => void;
  onUpdateConfig: (next: PolicyConfig, auditTitle: string, auditDetail: string) => Promise<void>;
  onOpenExtensionFolder: () => Promise<void>;
  onCopyText: (text: string) => Promise<void>;
  onToggleLaunchOnBoot: (enabled: boolean) => Promise<void>;
  onTogglePrivacyMode: (enabled: boolean) => Promise<void>;
  onConnectLegacy:(url?:string,code?:string)=>Promise<void>;
  onLoadLlmConfig: () => Promise<PublicLlmConfig | null>;
  onSaveLlmConfig: (input: SaveLlmConfigInput) => Promise<PublicLlmConfig>;
  onTestLlmConnection: (draft?: { baseUrl?: string; apiKey?: string; model?: string }) => Promise<LlmTestResult>;
  onLoadLocalGuardianConfig?: () => Promise<LocalGuardianConfig | null>;
  onSaveLocalGuardianConfig?: (config: LocalGuardianConfig) => Promise<LocalGuardianConfig>;
  onProbeLocalModels?: () => Promise<LocalModelCandidate[]>;
  onManageCompanions?: (input: unknown) => Promise<CompanionStatus>;
  onGetBridgeToken: () => Promise<string>;
  onCopyBridgeToken: () => Promise<{ ok: boolean; tokenPreview: string }>;
  onRefreshState: () => Promise<void>;
  onRestartOnboarding: () => void;
  onResetLocalState: () => Promise<void>;
}

const DEFAULT_LOCAL_GUARDIAN_CONFIG: LocalGuardianConfig = {
  enabled: false,
  url: 'http://127.0.0.1:11434/v1/chat/completions',
  model: '',
  dailyMinutes: 30,
  backgroundService: false,
  companionEnabled: false,
  companionPort: 47829,
  windowEvidence: {
    enabled: false,
    url: 'http://127.0.0.1:11434/v1/chat/completions',
    model: '',
  },
};

function maskTokenPreview(token: string): string {
  const clean = token.trim();
  if (!clean) return '尚未生成';
  if (clean.length <= 10) return '••••••••';
  return `${clean.slice(0, 6)}••••${clean.slice(-4)}`;
}

export function SettingsDrawer({
  open,
  initialTab,
  theme,
  runtime,
  snapshot,
  onClose,
  onToggleTheme,
  onUpdateConfig,
  onOpenExtensionFolder,
  onCopyText,
  onToggleLaunchOnBoot,
  onTogglePrivacyMode,
  onConnectLegacy, onLoadLlmConfig,
  onSaveLlmConfig,
  onTestLlmConnection,
  onLoadLocalGuardianConfig,
  onSaveLocalGuardianConfig,
  onProbeLocalModels,
  onManageCompanions,
  onGetBridgeToken,
  onCopyBridgeToken,
  onRefreshState,
  onRestartOnboarding,
  onResetLocalState,
}: SettingsDrawerProps) {
  const [tab, setTab] = useState<SettingsTab>('guardian');
  const [guardianMode, setGuardianMode] = useState<'local_guardian' | 'chat_llm'>(() =>
    'local_guardian',
  );

  // Local Guardian state
  const [lgConfig, setLgConfig] = useState<LocalGuardianConfig>(DEFAULT_LOCAL_GUARDIAN_CONFIG);
  const [lgLoading, setLgLoading] = useState(false);
  const [lgSaving, setLgSaving] = useState(false);
  const [lgProbing, setLgProbing] = useState(false);
  const [lgCandidates, setLgCandidates] = useState<LocalModelCandidate[] | null>(null);
  const [lgFeedback, setLgFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // Companion port quick-save state
  const [companionPortSaving, setCompanionPortSaving] = useState(false);
  const [companionPortFeedback, setCompanionPortFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // General Chat LLM state
  const [providerId, setProviderId] = useState<LlmProviderId>('openai');
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('gpt-4o-mini');
  const [guardianName, setGuardianName] = useState(
    snapshot.agentName && snapshot.agentName !== 'Personal Agent' ? snapshot.agentName : 'Vigil 守护者',
  );
  const [persona, setPersona] = useState<LlmPersonaId>('clear');
  const [hasSavedKey, setHasSavedKey] = useState(false);
  const [savedKeyMasked, setSavedKeyMasked] = useState('');
  const [savedBaseUrl, setSavedBaseUrl] = useState('');
  const [dpapiProtected, setDpapiProtected] = useState(Boolean(runtime.dpapiProtected));
  const [clearingKey, setClearingKey] = useState(false);
  const [llmSaving, setLlmSaving] = useState(false);
  const [llmTesting, setLlmTesting] = useState(false);
  const [llmFeedback, setLlmFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // Extension & General state
  const [bridgeTokenPreview, setBridgeTokenPreview] = useState('');
  const [copiedKey, setCopiedKey] = useState('');
  const [exportFormat, setExportFormat] = useState<'config' | 'json'>('config');
  const [importErr, setImportErr] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);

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

  const markCopied = useCallback(
    async (key: string, text: string) => {
      await onCopyText(text);
      if (!mountedRef.current) return;
      setCopiedKey(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopiedKey('');
      }, 2000);
    },
    [onCopyText],
  );

  // Hydrate settings on open
  useEffect(() => {
    if (!open) {
      setCopiedKey('');
      setConfirmReset(false);
      return;
    }
    setTab(initialTab || 'guardian');
    setGuardianMode('local_guardian');
    setImportErr('');
    setLgFeedback(null);
    setLlmFeedback(null);
    setCompanionPortFeedback(null);

    if (runtime.isDesktop) {
      void onGetBridgeToken()
        .then((tok) => {
          if (mountedRef.current) setBridgeTokenPreview(maskTokenPreview(tok));
        })
        .catch(() => {
          if (mountedRef.current) setBridgeTokenPreview('');
        });

      if (onLoadLocalGuardianConfig) {
        setLgLoading(true);
        void onLoadLocalGuardianConfig()
          .then((cfg) => {
            if (mountedRef.current && cfg) setLgConfig(cfg);
          })
          .catch(() => {})
          .finally(() => {
            if (mountedRef.current) setLgLoading(false);
          });
      }

      if (!snapshot.agentBrain?.localGuardian) void onLoadLlmConfig()
        .then((cfg) => {
          if (!mountedRef.current || !cfg) return;
          const detected = detectLlmProviderTemplate(cfg.baseUrl);
          setProviderId(detected);
          if (cfg.baseUrl) {
            setBaseUrl(cfg.baseUrl);
            setSavedBaseUrl(cfg.baseUrl);
          }
          if (cfg.model) setModel(cfg.model);
          if (cfg.guardianName) setGuardianName(cfg.guardianName);
          if (cfg.persona === 'gentle' || cfg.persona === 'clear' || cfg.persona === 'minimal') {
            setPersona(cfg.persona);
          }
          setHasSavedKey(Boolean(cfg.hasApiKey));
          setSavedKeyMasked(cfg.apiKeyMasked || '');
          setDpapiProtected(Boolean(cfg.dpapiProtected));
          setApiKey('');
        })
        .catch(() => {});
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const exportText = useMemo(
    () =>
      exportFormat === 'config'
        ? serializeAgentLockConfig(snapshot.policy)
        : serializeMcpConfigPayload(snapshot.policy),
    [exportFormat, snapshot.policy],
  );

  if (!open) return null;

  const isLocalGuardianActive = Boolean(snapshot.agentBrain?.localGuardian);
  const canImportPolicy =
    !isLocalGuardianActive &&
    runtime.authorityMode !== 'external_pa' &&
    !snapshot.serverCapabilities?.includes('client-policy-readonly');

  const selectedTemplate =
    LLM_PROVIDER_TEMPLATES.find((t) => t.id === providerId) || LLM_PROVIDER_TEMPLATES[0];
  const baseUrlOriginChanged =
    Boolean(savedBaseUrl) && getUrlOrigin(baseUrl) !== getUrlOrigin(savedBaseUrl);

  const handleProbeModels = async () => {
    if (!onProbeLocalModels) return;
    setLgProbing(true);
    setLgFeedback(null);
    try {
      const found = await onProbeLocalModels();
      if (mountedRef.current) setLgCandidates(found);
    } catch {
      if (mountedRef.current) setLgCandidates([]);
    } finally {
      if (mountedRef.current) setLgProbing(false);
    }
  };

  const handleSaveLocalGuardian = async () => {
    if (!onSaveLocalGuardianConfig) return;
    setLgSaving(true);
    setLgFeedback(null);
    try {
      const saved = await onSaveLocalGuardianConfig(lgConfig);
      if (!mountedRef.current) return;
      setLgConfig(saved);
      setLgFeedback({
        tone: 'ok',
        text: saved.enabled
          ? '已保存并应用，本地数字家长已生效。'
          : '已关闭本地数字家长模式。',
      });
    } catch (err) {
      if (mountedRef.current) {
        setLgFeedback({
          tone: 'err',
          text: err instanceof Error ? err.message : '保存本地数字家长配置失败',
        });
      }
    } finally {
      if (mountedRef.current) setLgSaving(false);
    }
  };

  const handleSelectProvider = (nextId: LlmProviderId) => {
    setProviderId(nextId);
    const tpl = LLM_PROVIDER_TEMPLATES.find((t) => t.id === nextId);
    if (tpl && nextId !== 'custom') {
      setBaseUrl(tpl.baseUrl);
      if (tpl.defaultModel) setModel(tpl.defaultModel);
    }
    setLlmFeedback(null);
  };

  const handleSaveLlm = async () => {
    setLlmSaving(true);
    setLlmFeedback(null);
    try {
      const saved = await onSaveLlmConfig({
        mode: 'llm',
        provider: providerId,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        model: model.trim(),
        guardianName: guardianName.trim() || 'Vigil 守护者',
        persona,
      });
      if (!mountedRef.current) return;
      setHasSavedKey(Boolean(saved.hasApiKey));
      setSavedKeyMasked(saved.apiKeyMasked || '');
      setSavedBaseUrl(saved.baseUrl || '');
      setDpapiProtected(Boolean(saved.dpapiProtected));
      setApiKey('');
      setLlmFeedback({ tone: 'ok', text: `已保存对话模型配置（${saved.model}）。` });
      await onRefreshState();
    } catch (err) {
      if (mountedRef.current) {
        setLlmFeedback({
          tone: 'err',
          text: err instanceof Error ? err.message : '保存模型配置失败',
        });
      }
    } finally {
      if (mountedRef.current) setLlmSaving(false);
    }
  };

  const handleTestLlm = async () => {
    setLlmTesting(true);
    setLlmFeedback(null);
    try {
      const res = await onTestLlmConnection({
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        model: model.trim(),
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        setLlmFeedback({
          tone: 'ok',
          text: `连接正常（${res.latencyMs}ms）${res.replyPreview ? ` · ${res.replyPreview}` : ''}`,
        });
      } else {
        setLlmFeedback({ tone: 'err', text: res.error || '连接测试未通过' });
      }
    } catch (err) {
      if (mountedRef.current) {
        setLlmFeedback({
          tone: 'err',
          text: err instanceof Error ? err.message : '连接测试失败',
        });
      }
    } finally {
      if (mountedRef.current) setLlmTesting(false);
    }
  };

  const handleClearApiKey = async () => {
    setClearingKey(true);
    setLlmFeedback(null);
    try {
      const saved = await onSaveLlmConfig({ clearApiKey: true });
      if (!mountedRef.current) return;
      setHasSavedKey(Boolean(saved.hasApiKey));
      setSavedKeyMasked('');
      setApiKey('');
      setLlmFeedback({ tone: 'ok', text: '已清除本机保存的 API Key。' });
      await onRefreshState();
    } catch (err) {
      if (mountedRef.current) {
        setLlmFeedback({
          tone: 'err',
          text: err instanceof Error ? err.message : '清除 API Key 失败',
        });
      }
    } finally {
      if (mountedRef.current) setClearingKey(false);
    }
  };

  const handleCopyToken = async () => {
    const res = await onCopyBridgeToken();
    if (!mountedRef.current) return;
    if (res.ok) {
      if (res.tokenPreview) setBridgeTokenPreview(res.tokenPreview);
      setCopiedKey('bridge-tok');
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopiedKey('');
      }, 2000);
    }
  };

  return (
    <div
      className="drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-drawer-title"
      onClick={onClose}
    >
      <aside className="drawer-panel settings-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head drawer-header">
          <div>
            <h2 id="settings-drawer-title" style={{ margin: 0, fontSize: 17 }}>
              设置
            </h2>
            <div style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
              守护者、外部助手、浏览器扩展与外观偏好
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭设置">
            <X size={16} />
          </button>
        </div>

        <div className="settings-tab-bar" role="tablist" aria-label="设置分类">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'guardian'}
            className={`pill-choice ${tab === 'guardian' ? 'active' : ''}`}
            onClick={() => setTab('guardian')}
          >
            <ShieldCheck size={13} />
            守护者
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'companion'}
            className={`pill-choice ${tab === 'companion' ? 'active' : ''}`}
            onClick={() => setTab('companion')}
          >
            <Users size={13} />
            外部助手
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'extension'}
            className={`pill-choice ${tab === 'extension' ? 'active' : ''}`}
            onClick={() => setTab('extension')}
          >
            <Globe size={13} />
            浏览器扩展
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'general'}
            className={`pill-choice ${tab === 'general' ? 'active' : ''}`}
            onClick={() => setTab('general')}
          >
            <Sliders size={13} />
            外观与基础
          </button>
        </div>

        <div className="drawer-body">
          {/* ==================== TAB 1: GUARDIAN ==================== */}
          {tab === 'guardian' && (
            <div className="drawer-stack">
              <div className="lg-mode-switcher" role="tablist" aria-label="守护者模式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={guardianMode === 'local_guardian'}
                  className={`lg-mode-btn${isLocalGuardianActive || guardianMode === 'local_guardian' ? ' is-active' : ''}`}
                  onClick={() => setGuardianMode('local_guardian')}
                >
                  <ShieldCheck size={14} />
                  <span>本地数字家长（证据审批）</span>
                </button>
                {!isLocalGuardianActive && <button
                  type="button"
                  role="tab"
                  aria-selected={guardianMode === 'chat_llm'}
                  className={`lg-mode-btn${guardianMode === 'chat_llm' ? ' is-active' : ''}`}
                  onClick={() => setGuardianMode('chat_llm')}
                >
                  <Bot size={14} />
                  <span>通用对话模型</span>
                </button>}
              </div>

              {isLocalGuardianActive || guardianMode === 'local_guardian' ? (
                !runtime.isDesktop ? (
                  <div className="soft-banner">
                    本地数字家长仅在 VIGIL 桌面应用中可用。
                  </div>
                ) : (
                  <div className="drawer-section lg-settings-body">
                    <label className="lg-toggle-row">
                      <div>
                        <strong>启用本地数字家长模式</strong>
                        <div className="lg-field-hint">
                          启用后收回旧许可证并锁定规则。请先保存工作，确认受限应用和每日预算。
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        className="switch-input"
                        disabled={lgSaving || lgLoading}
                        checked={lgConfig.enabled}
                        onChange={(e) => {
                          setLgFeedback(null);
                          setLgConfig((prev) => ({ ...prev, enabled: e.target.checked }));
                        }}
                      />
                    </label>

                    {lgConfig.enabled && (
                      <>
                        <div className="lg-probe-bar">
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={lgProbing || lgSaving || !onProbeLocalModels}
                            onClick={() => void handleProbeModels()}
                          >
                            {lgProbing ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
                            {lgProbing ? '正在检测本机模型…' : '检测本机模型'}
                          </button>
                          <span className="lg-field-hint">自动扫描 Ollama / LM Studio / llama.cpp</span>
                        </div>

                        {lgCandidates !== null && (
                          <div className="lg-candidates-box">
                            {lgCandidates.length === 0 ? (
                              <div className="lg-field-hint">
                                未检测到正在运行的本机模型服务（Ollama :11434 / LM Studio :1234 / llama.cpp :8080），请先启动或手动填写。
                              </div>
                            ) : (
                              lgCandidates.map((cand) => (
                                <div key={cand.url} className="lg-provider-group">
                                  <div className="lg-provider-label">{cand.provider}</div>
                                  <div className="lg-model-chips">
                                    {cand.models.map((m) => {
                                      const selected = lgConfig.url === cand.url && lgConfig.model === m;
                                      return (
                                        <button
                                          key={`${cand.url}-${m}`}
                                          type="button"
                                          className={`lg-model-chip${selected ? ' is-selected' : ''}`}
                                          onClick={() => {
                                            setLgFeedback(null);
                                            setLgConfig((prev) => ({ ...prev, url: cand.url, model: m }));
                                          }}
                                        >
                                          {m}
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                              ))
                            )}
                          </div>
                        )}

                        <div className="lg-form-grid">
                          <label className="field-group">
                            <span className="field-label">本机模型地址 (127.0.0.1)</span>
                            <input
                              className="text-input mono"
                              value={lgConfig.url}
                              disabled={lgSaving}
                              placeholder="http://127.0.0.1:11434/v1/chat/completions"
                              onChange={(e) => setLgConfig((prev) => ({ ...prev, url: e.target.value }))}
                            />
                          </label>
                          <div className="lg-two-col">
                            <label className="field-group">
                              <span className="field-label">模型名</span>
                              <input
                                className="text-input mono"
                                value={lgConfig.model}
                                disabled={lgSaving}
                                placeholder="例如 qwen2.5:7b"
                                onChange={(e) => setLgConfig((prev) => ({ ...prev, model: e.target.value }))}
                              />
                            </label>
                            <label className="field-group">
                              <span className="field-label">每日额外额度（1–60 分钟）</span>
                              <input
                                type="number"
                                min={1}
                                max={60}
                                className="text-input mono"
                                value={lgConfig.dailyMinutes}
                                disabled={lgSaving}
                                onChange={(e) =>
                                  setLgConfig((prev) => ({
                                    ...prev,
                                    dailyMinutes: Math.max(1, Math.min(60, Number(e.target.value) || 1)),
                                  }))
                                }
                              />
                            </label>
                          </div>
                        </div>

                        <label className="lg-toggle-row is-compact">
                          <div>
                            <strong>后台独立运行</strong>
                            <div className="lg-field-hint">完全退出桌面后不再拦截或计时。用量心跳超过 30 秒，后台将暂停签发。</div>
                          </div>
                          <input
                            type="checkbox"
                            className="switch-input"
                            disabled={lgSaving}
                            checked={lgConfig.backgroundService}
                            onChange={(e) =>
                              setLgConfig((prev) => ({ ...prev, backgroundService: e.target.checked }))
                            }
                          />
                        </label>

                        <div className="lg-sub-card">
                          <label className="lg-toggle-row is-compact">
                            <div>
                              <strong>单窗口视觉证据</strong>
                              <div className="lg-field-hint">申请时可选择截取单个目标窗口作为本机多模态证据</div>
                            </div>
                            <input
                              type="checkbox"
                              className="switch-input"
                              disabled={lgSaving}
                              checked={lgConfig.windowEvidence.enabled}
                              onChange={(e) =>
                                setLgConfig((prev) => ({
                                  ...prev,
                                  windowEvidence: {
                                    ...prev.windowEvidence,
                                    enabled: e.target.checked,
                                    url: prev.windowEvidence.url || prev.url,
                                  },
                                }))
                              }
                            />
                          </label>
                          {lgConfig.windowEvidence.enabled && (
                            <div className="lg-form-grid" style={{ marginTop: 8 }}>
                              <label className="field-group">
                                <span className="field-label">视觉模型地址 (127.0.0.1)</span>
                                <input
                                  className="text-input mono"
                                  value={lgConfig.windowEvidence.url}
                                  disabled={lgSaving}
                                  placeholder="http://127.0.0.1:11434/v1/chat/completions"
                                  onChange={(e) =>
                                    setLgConfig((prev) => ({
                                      ...prev,
                                      windowEvidence: { ...prev.windowEvidence, url: e.target.value },
                                    }))
                                  }
                                />
                              </label>
                              <label className="field-group">
                                <span className="field-label">视觉模型名</span>
                                <input
                                  className="text-input mono"
                                  value={lgConfig.windowEvidence.model}
                                  disabled={lgSaving}
                                  placeholder="例如 qwen2.5vl:7b / llava"
                                  onChange={(e) =>
                                    setLgConfig((prev) => ({
                                      ...prev,
                                      windowEvidence: { ...prev.windowEvidence, model: e.target.value },
                                    }))
                                  }
                                />
                              </label>
                              {lgCandidates && lgCandidates.length > 0 && (
                                <div className="lg-model-chips">
                                  {lgCandidates.flatMap((cand) =>
                                    cand.models.map((m) => (
                                      <button
                                        key={`vis-${cand.url}-${m}`}
                                        type="button"
                                        className={`lg-model-chip${
                                          lgConfig.windowEvidence.url === cand.url &&
                                          lgConfig.windowEvidence.model === m
                                            ? ' is-selected'
                                            : ''
                                        }`}
                                        onClick={() =>
                                          setLgConfig((prev) => ({
                                            ...prev,
                                            windowEvidence: {
                                              ...prev.windowEvidence,
                                              url: cand.url,
                                              model: m,
                                            },
                                          }))
                                        }
                                      >
                                        视觉：{m}
                                      </button>
                                    )),
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </>
                    )}

                    {lgFeedback && (
                      <div
                        className={`soft-banner ${lgFeedback.tone === 'err' ? 'tone-crimson' : 'tone-emerald'}`}
                        style={{ fontSize: 12 }}
                      >
                        {lgFeedback.text}
                      </div>
                    )}

                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={lgSaving || lgLoading || !onSaveLocalGuardianConfig}
                        onClick={() => void handleSaveLocalGuardian()}
                      >
                        {lgSaving && <Loader2 size={13} className="spin" />}
                        {lgSaving ? '正在应用并重启本机守护…' : '保存并应用'}
                      </button>
                    </div>
                  </div>
                )
              ) : (
                <div className="drawer-section lg-settings-body">
                  {!runtime.isDesktop ? (
                    <div className="soft-banner">
                      通用对话模型配置仅在 VIGIL 桌面应用中可用。
                    </div>
                  ) : (
                    <>
                      <div className="brain-provider-chips">
                        {LLM_PROVIDER_TEMPLATES.map((tpl) => (
                          <button
                            key={tpl.id}
                            type="button"
                            className={`pill-choice ${providerId === tpl.id ? 'active' : ''}`}
                            onClick={() => handleSelectProvider(tpl.id)}
                          >
                            {tpl.label}
                          </button>
                        ))}
                      </div>

                      <div className="lg-form-grid">
                        <label className="field-group">
                          <span className="field-label">API Base URL</span>
                          <input
                            className="text-input mono"
                            value={baseUrl}
                            disabled={llmSaving}
                            placeholder="https://api.openai.com/v1"
                            onChange={(e) => setBaseUrl(e.target.value)}
                          />
                        </label>

                        <label className="field-group">
                          <span className="field-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <KeyRound size={12} />
                            <span>API Key</span>
                            {hasSavedKey && (
                              <span className="chip chip-emerald" style={{ fontSize: 10.5, padding: '1px 6px' }}>
                                已保存 {savedKeyMasked} {dpapiProtected ? '· 本机加密' : ''}
                              </span>
                            )}
                          </span>
                          <div style={{ display: 'flex', gap: 8 }}>
                            <input
                              type="password"
                              className="text-input mono"
                              value={apiKey}
                              disabled={llmSaving}
                              placeholder={
                                hasSavedKey && !baseUrlOriginChanged
                                  ? '留空则沿用已保存的密钥'
                                  : selectedTemplate.keyPlaceholder
                              }
                              onChange={(e) => setApiKey(e.target.value)}
                            />
                            {hasSavedKey && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={clearingKey || llmSaving}
                                onClick={() => void handleClearApiKey()}
                              >
                                清除
                              </button>
                            )}
                          </div>
                        </label>

                        <div className="lg-two-col">
                          <label className="field-group">
                            <span className="field-label">模型名</span>
                            <input
                              className="text-input mono"
                              value={model}
                              disabled={llmSaving}
                              placeholder="gpt-4o-mini"
                              onChange={(e) => setModel(e.target.value)}
                            />
                          </label>
                          <label className="field-group">
                            <span className="field-label">守护者昵称</span>
                            <input
                              className="text-input"
                              value={guardianName}
                              disabled={llmSaving}
                              maxLength={24}
                              placeholder="Vigil 守护者"
                              onChange={(e) => setGuardianName(e.target.value)}
                            />
                          </label>
                        </div>

                        <div className="field-group">
                          <span className="field-label">沟通风格</span>
                          <div className="brain-persona-row">
                            {LLM_PERSONA_OPTIONS.map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                className={`brain-persona-card ${persona === opt.id ? 'is-selected' : ''}`}
                                onClick={() => setPersona(opt.id)}
                              >
                                <strong>{opt.label}</strong>
                                <span>{opt.desc}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>

                      {llmFeedback && (
                        <div
                          className={`soft-banner ${llmFeedback.tone === 'err' ? 'tone-crimson' : 'tone-emerald'}`}
                          style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}
                        >
                          {llmFeedback.tone === 'err' ? <XCircle size={14} /> : <CheckCircle2 size={14} />}
                          <span>{llmFeedback.text}</span>
                        </div>
                      )}

                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={llmTesting || llmSaving}
                          onClick={() => void handleTestLlm()}
                        >
                          {llmTesting ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                          测试连接
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={llmSaving || llmTesting}
                          onClick={() => void handleSaveLlm()}
                        >
                          {llmSaving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
                          保存配置
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {tab==='guardian' && !isLocalGuardianActive && runtime.isDesktop &&
            <LegacyConnection runtime={runtime} snapshot={snapshot} onLoadLlmConfig={onLoadLlmConfig}
              onSaveLlmConfig={onSaveLlmConfig} onTestLlmConnection={onTestLlmConnection}
              onCopyText={onCopyText} connect={onConnectLegacy} onSaved={onRefreshState}/>}
          {/* ==================== TAB 2: COMPANION ==================== */}
          {tab === 'companion' && (
            <div className="drawer-stack">
              <div className="drawer-section">
                <p className="lg-subtext" style={{ margin: 0 }}>
                  让 Muse、大肥鱼等日常陪伴你的助手代为申请。支持 HTTP 或 MCP 的助手均可接入，聊天与情绪记录留在原产品，审批由本机完成。
                </p>
              </div>

              {isLocalGuardianActive && onManageCompanions ? (
                <>
                  {runtime.isDesktop && onSaveLocalGuardianConfig && (
                    <div className="drawer-section">
                      <div className="drawer-section-title">
                        <label><input type="checkbox" checked={lgConfig.companionEnabled} disabled={companionPortSaving || lgLoading || lgSaving}
                          onChange={e => setLgConfig({...lgConfig, companionEnabled:e.target.checked})}/> 开启外部助手专用端口</label>
                      </div>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <input
                          type="number"
                          min={1024}
                          max={65535}
                          className="text-input mono"
                          style={{ maxWidth: 140 }}
                          value={lgConfig.companionPort}
                          disabled={companionPortSaving || lgLoading || lgSaving}
                          onChange={(e) =>
                            setLgConfig((prev) => ({
                              ...prev,
                              companionPort: Number(e.target.value) || 47829,
                            }))
                          }
                        />
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={companionPortSaving || lgLoading || lgSaving}
                          onClick={async () => {
                            setCompanionPortSaving(true);
                            setCompanionPortFeedback(null);
                            try {
                              const saved = await onSaveLocalGuardianConfig({
                                ...await (async () => {
                                  const current = await onLoadLocalGuardianConfig?.();
                                  if (!current?.enabled) throw new Error('请先确认守护者已启用');
                                  return current;
                                })(),
                                companionPort: lgConfig.companionPort,
                                companionEnabled: lgConfig.companionEnabled,
                              });
                              if (!mountedRef.current) return;
                              setLgConfig(saved);
                              setCompanionPortFeedback({
                                tone: 'ok',
                                text: saved.companionEnabled ? `已保存端口 ${saved.companionPort}，请核对监听状态。` : "已关闭外部助手",
                              });
                            } catch (err) {
                              if (mountedRef.current) {
                                setCompanionPortFeedback({
                                  tone: 'err',
                                  text: err instanceof Error ? err.message : '保存端口失败',
                                });
                              }
                            } finally {
                              if (mountedRef.current) setCompanionPortSaving(false);
                            }
                          }}
                        >
                          {companionPortSaving ? '保存中…' : '保存接入设置'}
                        </button>
                      </div>
                      {companionPortFeedback && (
                        <div
                          className={`soft-banner ${companionPortFeedback.tone === 'err' ? 'tone-crimson' : 'tone-emerald'}`}
                          style={{ fontSize: 12, marginTop: 8 }}
                        >
                          {companionPortFeedback.text}
                        </div>
                      )}
                    </div>
                  )}

                  <CompanionPanel manage={onManageCompanions} copy={onCopyText} standalone />
                </>
              ) : (
                <div className="drawer-section" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 600 }}>尚未启用本地数字家长</div>
                  <div className="lg-field-hint">
                    外部助手需要配合「本地数字家长」使用，由本机模型独立审批外部 AI 发起的放行申请。
                  </div>
                  <div>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => {
                        setGuardianMode('local_guardian');
                        setLgConfig((prev) => ({ ...prev, enabled: true }));
                        setTab('guardian');
                      }}
                    >
                      <ShieldCheck size={14} />
                      前往开启本地数字家长
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ==================== TAB 3: EXTENSION ==================== */}
          {tab === 'extension' && (
            <div className="drawer-stack">
              <div className="drawer-section">
                <div className="drawer-section-title">
                  <Globe size={15} />
                  <span>浏览器网页守护扩展</span>
                  <span className={`chip ${runtime.extensionConnected ? 'chip-emerald' : 'chip-brass'}`}>
                    {runtime.extensionConnected ? '已连接 ✓' : '未连接'}
                  </span>
                </div>
                <p className="lg-subtext" style={{ margin: '4px 0 0' }}>
                  在 Chrome / Edge 网络层同步拦截分心网站与内嵌页面，本地直连、无第三方上报。
                </p>
              </div>

              {runtime.isDesktop && (
                <div className="bridge-token-box">
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 600 }}>扩展连接令牌</div>
                    <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                      {bridgeTokenPreview || '尚未生成'}
                    </div>
                  </div>
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleCopyToken()}>
                    {copiedKey === 'bridge-tok' ? <Check size={13} /> : <Copy size={13} />}
                    {copiedKey === 'bridge-tok' ? '已复制' : '复制令牌'}
                  </button>
                </div>
              )}

              <div className="drawer-section">
                <div className="drawer-section-title">
                  <span>3 步完成安装</span>
                </div>
                <ol className="mini-steps">
                  <li>打开 <code>chrome://extensions</code> 或 <code>edge://extensions</code>，开启右上角「开发者模式」。</li>
                  <li>点击「加载已解压的扩展程序」，选择下方的扩展目录。</li>
                  <li>点击浏览器工具栏的 VIGIL 扩展图标，粘贴上方复制的连接令牌并点击「保存」。</li>
                </ol>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                  <code className="path-chip">{runtime.extensionPath}</code>
                  {runtime.isDesktop && (
                    <button type="button" className="btn btn-sm" onClick={() => void onOpenExtensionFolder()}>
                      <FolderOpen size={13} />
                      打开扩展目录
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void markCopied('ext-path', runtime.extensionPath)}
                  >
                    {copiedKey === 'ext-path' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                    {copiedKey === 'ext-path' ? '已复制' : '复制路径'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ==================== TAB 4: GENERAL ==================== */}
          {tab === 'general' && (
            <div className="drawer-stack">
              <div className="drawer-section">
                <div className="drawer-section-title">
                  <span>护眼外观</span>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className={`pill-choice ${theme === 'day' ? 'active' : ''}`}
                    onClick={() => onToggleTheme('day')}
                  >
                    <Sun size={14} />
                    暖纸日间模式
                  </button>
                  <button
                    type="button"
                    className={`pill-choice ${theme === 'night' ? 'active' : ''}`}
                    onClick={() => onToggleTheme('night')}
                  >
                    <Moon size={14} />
                    低蓝光夜巡模式
                  </button>
                </div>
              </div>

              <label
                className="drawer-section interactive"
                style={{ display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 14 }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <EyeOff size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                    <strong style={{ fontSize: 13.5 }}>隐私保护模式</strong>
                    {runtime.privacyMode && (
                      <span className="chip chip-emerald" style={{ padding: '1px 7px', fontSize: 10.5 }}>
                        已开启
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
                    开启后会隐藏对话、应急原因和专注任务中的网址路径及本地文件路径。
                  </div>
                </div>
                <input
                  type="checkbox"
                  className="switch-input"
                  style={{ flexShrink: 0 }}
                  checked={Boolean(runtime.privacyMode)}
                  onChange={(e) => void onTogglePrivacyMode(e.target.checked)}
                />
              </label>

              {runtime.isDesktop && (
                <label
                  className="drawer-section interactive"
                  style={{ display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 14 }}
                >
                  <div>
                    <strong style={{ fontSize: 13.5 }}>开机自动启动守护</strong>
                    <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                      静默驻留系统托盘，开机即守护
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    className="switch-input"
                    style={{ flexShrink: 0 }}
                    checked={runtime.launchOnBoot}
                    onChange={(e) => void onToggleLaunchOnBoot(e.target.checked)}
                  />
                </label>
              )}

              <div className="drawer-section">
                <div className="drawer-section-title">
                  <span>规则备份与导入</span>
                  <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
                    <button
                      type="button"
                      className={`pill-choice ${exportFormat === 'config' ? 'active' : ''}`}
                      onClick={() => setExportFormat('config')}
                    >
                      config.txt
                    </button>
                    <button
                      type="button"
                      className={`pill-choice ${exportFormat === 'json' ? 'active' : ''}`}
                      onClick={() => setExportFormat('json')}
                    >
                      JSON
                    </button>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      const blob = new Blob([exportText], { type: 'text/plain;charset=utf-8' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = exportFormat === 'config' ? 'config.txt' : 'vigil_policy.json';
                      a.click();
                      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                    }}
                  >
                    <Download size={13} />
                    导出规则
                  </button>
                  {canImportPolicy && (
                    <label className="btn btn-sm" style={{ cursor: 'pointer' }}>
                      <Upload size={13} />
                      导入 config.txt
                      <input
                        type="file"
                        accept=".txt"
                        style={{ display: 'none' }}
                        onChange={async (e) => {
                          const f = e.target.files?.[0];
                          e.target.value = '';
                          if (!f) return;
                          try {
                            setImportErr('');
                            const parsed = parseAgentLockConfig(await f.text(), snapshot.policy);
                            await onUpdateConfig(parsed, '已导入 config.txt', '已重新签名并生效');
                          } catch (err) {
                            setImportErr(err instanceof Error ? err.message : '导入 config.txt 失败');
                          }
                        }}
                      />
                    </label>
                  )}
                </div>
                {importErr && <div style={{ fontSize: 12, color: 'var(--crimson)', marginTop: 6 }}>{importErr}</div>}
              </div>

              {!isLocalGuardianActive && (
                <button type="button" className="btn" onClick={onRestartOnboarding}>
                  <Compass size={15} />
                  重新打开初始引导
                </button>
              )}

              <div className="drawer-section">
                <div className="drawer-section-title">
                  <RotateCcw size={15} />
                  <span>重置本机数据</span>
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
                  清除本机保存的规则、专注记录与缓存，恢复到初始空白引导页。
                </div>
                {!confirmReset ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ alignSelf: 'flex-start' }}
                    onClick={() => setConfirmReset(true)}
                  >
                    <RotateCcw size={13} />
                    重置为初始空白状态
                  </button>
                ) : (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-vermilion btn-sm"
                      onClick={async () => {
                        setConfirmReset(false);
                        await onResetLocalState();
                      }}
                    >
                      确认清空并回到初始引导
                    </button>
                    <button type="button" className="btn btn-sm" onClick={() => setConfirmReset(false)}>
                      取消
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
