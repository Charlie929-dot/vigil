import type { useAppUpdate } from '../engine/useAppUpdate';
import { preferences, inTour } from '../engine/tourFrame';
import { buildProtectedActionPromptForAgent } from '../engine/agentPrompts';
import { GuardianInference, defaultGuardianConfig, describeGuardianProvider } from './GuardianInference';
import { modalFocus } from './modalFocus';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AssistantPreviewContext } from '../engine/devDesktopBridge';
import {
  BookOpen,
  Check,
  CheckCircle2,
  Compass,
  Copy,
  Download,
  EyeOff,
  FolderOpen,
  Globe,
  Loader2,
  Moon,
  Pencil,
  Power,
  RotateCcw,
  Settings2,
  ShieldCheck,
  Sliders,
  Sparkles,
  Sun,
  Upload,
  Users,
  X,
} from 'lucide-react';
import type {
  CompanionStatus,
  DesktopRuntimeStatus,
  LocalGuardianConfig,
  LocalModelCandidate,
  PolicyConfig,
  VerifiedServerSnapshot,
} from '../types';
import { parseAgentLockConfig, serializeAgentLockConfig, serializeMcpConfigPayload } from '../engine/policy';
import { extensionPages } from '../engine/extensionPages';
import { CompanionPanel } from './CompanionPanel';

export type SettingsTab = 'guardian' | 'companion' | 'extension' | 'general';

interface SettingsDrawerProps {
  updates: ReturnType<typeof useAppUpdate>;
  updateRequest: number;
  open: boolean;
  closing?: boolean;
  initialTab?: SettingsTab;
  theme: 'day' | 'night';
  runtime: DesktopRuntimeStatus;
  snapshot: VerifiedServerSnapshot;
  onClose: () => void;
  onGuide: (tab: SettingsTab) => void;
  onToggleTheme: (next: 'day' | 'night') => void;
  onUpdateConfig: (next: PolicyConfig, auditTitle: string, auditDetail: string) => Promise<void>;
  onOpenExtensionFolder: () => Promise<void>;
  onCopyText: (text: string) => Promise<void>;
  onToggleLaunchOnBoot: (enabled: boolean) => Promise<void>;
  onTogglePrivacyMode: (enabled: boolean) => Promise<void>;
  onToggleAutoDetectApps?: (enabled: boolean) => Promise<void>;
  onConnectLocal: () => Promise<void>;
  onLoadLocalGuardianConfig?: () => Promise<LocalGuardianConfig | null>;
  onSaveLocalGuardianConfig?: (config: LocalGuardianConfig) => Promise<LocalGuardianConfig>;
  onProbeLocalModels?: () => Promise<LocalModelCandidate[]>;
  onManageCompanions?: (input: unknown) => Promise<CompanionStatus>;
  onGetBridgeToken: () => Promise<string>;
  onCopyBridgeToken: () => Promise<{ ok: boolean; tokenPreview: string }>;
  onRestartOnboarding: () => void;
  onResetLocalState: () => Promise<void>;
}

function maskTokenPreview(token: string): string {
  const clean = token.trim();
  if (!clean) return '尚未生成';
  if (clean.length <= 10) return '••••••••';
  return `${clean.slice(0, 6)}••••${clean.slice(-4)}`;
}

function guardianConfigChanged(draft: LocalGuardianConfig, saved: LocalGuardianConfig | null): boolean {
  if (!saved) return true;
  return (
    draft.enabled !== saved.enabled ||
    (draft.inference ?? 'local') !== (saved.inference ?? 'local') ||
    draft.url.trim() !== saved.url.trim() ||
    draft.model.trim() !== saved.model.trim() ||
    draft.dailyMinutes !== saved.dailyMinutes ||
    draft.backgroundService !== saved.backgroundService ||
    Boolean(draft.cloudKey?.trim()) ||
    draft.windowEvidence.enabled !== saved.windowEvidence.enabled ||
    Boolean(draft.windowEvidence.useApprovalModel) !== Boolean(saved.windowEvidence.useApprovalModel)
  );
}

export function SettingsDrawer({
  updates,
  updateRequest,
  open,
  closing,
  initialTab,
  theme,
  runtime,
  snapshot,
  onClose,
  onGuide,
  onToggleTheme,
  onUpdateConfig,
  onOpenExtensionFolder,
  onCopyText,
  onToggleLaunchOnBoot,
  onTogglePrivacyMode,
  onToggleAutoDetectApps,
  onConnectLocal,
  onLoadLocalGuardianConfig,
  onSaveLocalGuardianConfig,
  onProbeLocalModels,
  onManageCompanions,
  onGetBridgeToken,
  onCopyBridgeToken,
  onRestartOnboarding,
  onResetLocalState,
}: SettingsDrawerProps) {
  const [tab, setTab] = useState<SettingsTab>('guardian');
  const [page, setPage] = useState<typeof extensionPages[number]>(extensionPages[0]);
  const [launch, setLaunch] = useState<'idle' | 'pending' | 'sent' | 'failed'>('idle');
  const [missing, setMissing] = useState(false);
  const simulatedPage = inTour || (import.meta.env.DEV && !window.vigilDesktop);
  const launchSequence = useRef(0);
  useEffect(() => {
    setLaunch('idle');
    return () => { launchSequence.current++; };
  }, [open, tab, page, missing]);

  async function openPage() {
    const sequence = ++launchSequence.current;
    setLaunch('pending');
    try {
      const sent = simulatedPage ? !missing : await window.vigilDesktop?.openExtensionPage(page.id, false);
      if (sequence === launchSequence.current) setLaunch(sent ? 'sent' : 'failed');
    } catch {
      if (sequence === launchSequence.current) setLaunch('failed');
    }
  }
  const [breathGate, setBreathGate] = useState(() => {
    try {
      return preferences.getItem('vigil-breath-gate') === '1';
    } catch {
      return false;
    }
  });
  const toggleBreathGate = (enabled: boolean) => {
    setBreathGate(enabled);
    try {
      preferences.setItem('vigil-breath-gate', enabled ? '1' : '0');
    } catch {
      // ignore storage failure
    }
  };
  const { updateState, handleCheckUpdate, handleDownloadUpdate, handleInstallUpdate, simulated } = updates;
  const updateSection = useRef<HTMLDivElement>(null);
  const lastRequest = useRef(0);
  useEffect(() => {
    if (!open || tab !== 'general' || updateRequest === lastRequest.current) return;
    const frame = requestAnimationFrame(() => {
      updateSection.current?.scrollIntoView({ block: 'center' });
      lastRequest.current = updateRequest;
    });
    return () => cancelAnimationFrame(frame);
  }, [open, tab, updateRequest]);
  const [demoExport, setDemoExport] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState('');
  const needsConnection = runtime.isDesktop && (runtime.connectionMode !== 'local' || !runtime.paired);
  const previewAssistant = useContext(AssistantPreviewContext);

  // Local Guardian state (preserve saved snapshot separately from editable draft to prevent flicker)
  const [savedLgConfig, setSavedLgConfig] = useState<LocalGuardianConfig | null>(null);
  const [lgConfig, setLgConfig] = useState<LocalGuardianConfig>(defaultGuardianConfig);
  const [lgHydrated, setLgHydrated] = useState(false);
  const [lgLoading, setLgLoading] = useState(false);
  const [lgSaving, setLgSaving] = useState(false);
  const [editingGuardian, setEditingGuardian] = useState(false);
  const [lgFeedback, setLgFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // External Companion state
  const [companionStatus, setCompanionStatus] = useState<CompanionStatus | null>(null);
  const [remoteAgent, setRemoteAgent] = useState(false);
  const [editingCompanionPort, setEditingCompanionPort] = useState(false);
  const [companionPortSaving, setCompanionPortSaving] = useState(false);
  const [companionPortFeedback, setCompanionPortFeedback] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);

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
      try {
        if (tab === 'extension' && !runtime.isDesktop && !inTour) await navigator.clipboard.writeText(text);
        else await onCopyText(text);
      } catch {
        if (mountedRef.current) setCopiedKey('failed');
        return;
      }
      if (!mountedRef.current) return;
      setCopiedKey(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopiedKey('');
      }, 2000);
    },
    [onCopyText, tab, runtime.isDesktop, inTour],
  );

  // Hydrate settings on open without flashing blank state
  useEffect(() => {
    if (!open) {
      setCopiedKey('');
      setConfirmReset(false);
      return;
    }
    let active = true;
    setConnectionError('');
    setTab(initialTab || 'guardian');
    setImportErr('');
    setLgFeedback(null);
    setCompanionPortFeedback(null);

    if (runtime.isDesktop) {
      void onGetBridgeToken()
        .then((tok) => {
          if (mountedRef.current) setBridgeTokenPreview(maskTokenPreview(tok));
        })
        .catch(() => {
          if (mountedRef.current) setBridgeTokenPreview('');
        });

      if (onLoadLocalGuardianConfig && !needsConnection) {
        setLgLoading(true);
        void onLoadLocalGuardianConfig()
          .then((cfg) => {
            if (!active) return;
            if (cfg) {
              setSavedLgConfig(cfg);
              setLgConfig(cfg);
              setRemoteAgent(Boolean(cfg.tailscaleServeUrl?.trim()));
              // Show form automatically only if not configured yet
              setEditingGuardian(!cfg.enabled && !cfg.model.trim());
              setEditingCompanionPort(false);
            } else {
              setEditingGuardian(true);
            }
            setLgHydrated(true);
          })
          .catch(() => {
            if (active) setLgFeedback({ tone: 'err', text: '未能读取审核配置，请重新打开设置。' });
          })
          .finally(() => {
            if (active) setLgLoading(false);
          });
      }
    }
    return () => {
      active = false;
    };
  }, [open, initialTab, needsConnection]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !document.querySelector('.modal-backdrop')) onClose();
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
    (!isLocalGuardianActive || inTour) &&
    runtime.authorityMode !== 'external_pa' &&
    !snapshot.serverCapabilities?.includes('client-policy-readonly');

  const activeConfig = savedLgConfig ?? lgConfig;
  const hasActiveFileProfile = Boolean(savedLgConfig?.enabled && savedLgConfig.model.trim());
  const hasSavedGuardianProfile = Boolean(savedLgConfig?.model.trim());
  const lgDirty = guardianConfigChanged(lgConfig, savedLgConfig);
  const lgFormValid = Boolean(
    lgConfig.url.trim() &&
      lgConfig.model.trim() &&
      (lgConfig.inference !== 'cloud' || lgConfig.cloudKey || lgConfig.hasCloudKey),
  );

  const saveGuardianPayload = async (nextCfg: LocalGuardianConfig, successMsg: string) => {
    if (!onSaveLocalGuardianConfig) return;
    setLgSaving(true);
    setLgFeedback(null);
    try {
      const saved = await onSaveLocalGuardianConfig(nextCfg);
      if (!mountedRef.current) return;
      setSavedLgConfig(saved);
      setLgConfig(saved);
      setRemoteAgent(Boolean(saved.tailscaleServeUrl?.trim()));
      setEditingGuardian(false);
      setLgFeedback({ tone: 'ok', text: successMsg });
    } catch (err) {
      if (mountedRef.current) {
        setLgFeedback({
          tone: 'err',
          text: err instanceof Error ? err.message : '保存内部守护者配置失败',
        });
      }
    } finally {
      if (mountedRef.current) setLgSaving(false);
    }
  };

  const saveCompanionEndpoint = async (overrides: {
    companionEnabled: boolean;
    companionPort: number;
    tailscaleServeUrl: string;
  }) => {
    if (!onSaveLocalGuardianConfig) return;
    setCompanionPortSaving(true);
    setCompanionPortFeedback(null);
    try {
      const base = (await onLoadLocalGuardianConfig?.()) ?? savedLgConfig;
      if (!base?.enabled) throw new Error('请先确认内部守护者已启用');
      const saved = await onSaveLocalGuardianConfig({
        ...base,
        companionEnabled: overrides.companionEnabled,
        companionPort: overrides.companionPort,
        tailscaleServeUrl: overrides.tailscaleServeUrl.trim(),
      });
      if (!mountedRef.current) return;
      setSavedLgConfig(saved);
      setLgConfig(saved);
      setRemoteAgent(Boolean(saved.tailscaleServeUrl?.trim()));
      if (saved.companionEnabled) setEditingCompanionPort(false);
      setCompanionPortFeedback({
        tone: 'ok',
        text: saved.companionEnabled
          ? `外部助手已开启（端口 ${saved.companionPort}）`
          : '已关闭外部助手监听',
      });
    } catch (err) {
      if (mountedRef.current) {
        setCompanionPortFeedback({
          tone: 'err',
          text: err instanceof Error ? err.message : '保存外部助手接入设置失败',
        });
      }
    } finally {
      if (mountedRef.current) setCompanionPortSaving(false);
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

  const pairedCount = companionStatus?.active.length ?? 0;
  const companionEnabledSaved = Boolean(savedLgConfig?.companionEnabled);

  return (
    <div
      className={`drawer-backdrop${closing ? ' is-retracting' : ''}`}
      ref={modalFocus}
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
              守护者模型、外部助手、浏览器扩展与外观偏好
            </div>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }}
            onClick={() => onGuide(tab)} title="功能探索 · F1">
            <BookOpen size={14} /> 查看指引
          </button>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭设置">
            <X size={16} />
          </button>
        </div>

        <div className="settings-tab-bar" role="tablist" aria-label="设置分类">
          <button
            type="button"
            role="tab"
            data-tour="settings-tab-guardian"
            aria-selected={tab === 'guardian'}
            className={`pill-choice ${tab === 'guardian' ? 'active' : ''}`}
            onClick={() => setTab('guardian')}
          >
            <ShieldCheck size={13} />
            内部守护者
            {isLocalGuardianActive && <span className="tab-live-dot" title="已启用" aria-hidden="true" />}
          </button>
          <button
            type="button"
            role="tab"
            data-tour="settings-tab-companion"
            aria-selected={tab === 'companion'}
            className={`pill-choice ${tab === 'companion' ? 'active' : ''}`}
            onClick={() => setTab('companion')}
          >
            <Users size={13} />
            外部助手
            {companionEnabledSaved && (
              <span className="tab-live-dot" title={pairedCount > 0 ? `已配对 ${pairedCount} 个` : '已开启'} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            role="tab"
            data-tour="settings-tab-extension"
            aria-selected={tab === 'extension'}
            className={`pill-choice ${tab === 'extension' ? 'active' : ''}`}
            onClick={() => setTab('extension')}
          >
            <Globe size={13} />
            浏览器扩展
            {runtime.extensionConnected && <span className="tab-live-dot" title="已连接" aria-hidden="true" />}
          </button>
          <button
            type="button"
            role="tab"
            data-tour="settings-tab-general"
            aria-selected={tab === 'general'}
            className={`pill-choice ${tab === 'general' ? 'active' : ''}`}
            onClick={() => setTab('general')}
          >
            <Sliders size={13} />
            外观与基础
          </button>
        </div>

        <div className="drawer-body" key={tab}>
          {/* ==================== NEEDS CONNECTION ==================== */}
          {needsConnection && (tab === 'guardian' || tab === 'companion') && (
            <div className="drawer-section lg-settings-body">
              <strong>连接这台电脑的守护服务</strong>
              <p className="lg-subtext">
                {runtime.connectionMode === 'remote'
                  ? '当前使用旧版远端服务。切换后执行此设备的规则，远端数据不会迁移。'
                  : '连接后即可配置审核模型和配对外部助手。'}
              </p>
              <button
                className="btn btn-primary"
                disabled={connecting}
                onClick={async () => {
                  setConnecting(true);
                  setConnectionError('');
                  try {
                    await onConnectLocal();
                  } catch (err) {
                    setConnectionError(err instanceof Error ? err.message : '连接失败，请重试');
                  } finally {
                    setConnecting(false);
                  }
                }}
              >
                {connecting
                  ? '连接中…'
                  : runtime.connectionMode === 'remote'
                    ? '切换到此设备'
                    : '连接守护服务'}
              </button>
              {connectionError && (
                <p role="alert" className="soft-banner tone-crimson">
                  {connectionError}
                </p>
              )}
            </div>
          )}

          {/* ==================== TAB 1: INTERNAL GUARDIAN ==================== */}
          {!needsConnection && tab === 'guardian' && (
            <div className="drawer-stack" data-tour="settings-guardian">
              {!runtime.isDesktop ? (
                <div className="soft-banner">内部 Guardian 仅在 VIGIL 桌面应用中可用。</div>
              ) : lgLoading && !lgHydrated ? (
                <div className="drawer-section" style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--ink-secondary)' }}>
                  <Loader2 size={15} className="spin" />
                  <span>正在读取内部守护者配置…</span>
                </div>
              ) : (
                <>
                  {/* Status Summary Card */}
                  {isLocalGuardianActive ? (
                    <div className="agent-status-card is-active">
                      <div className="agent-status-head">
                        <div className="agent-status-title">
                          <span className="agent-live-dot" aria-hidden="true" />
                          <strong>内部守护者运行中</strong>
                          {hasActiveFileProfile && (
                            <span className="chip chip-emerald" style={{ fontSize: 11, padding: '1px 8px' }}>
                              {activeConfig.inference === 'cloud' ? '云端 API' : '本机模型'}
                            </span>
                          )}
                        </div>
                        <div className="agent-status-actions">
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={lgSaving}
                            onClick={() => {
                              setLgFeedback(null);
                              if (editingGuardian && savedLgConfig) setLgConfig(savedLgConfig);
                              setEditingGuardian((v) => !v);
                            }}
                          >
                            <Pencil size={12} />
                            {editingGuardian ? '收起编辑' : '修改配置'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            disabled={lgSaving}
                            title="停用内部守护者"
                            onClick={() =>
                              void saveGuardianPayload(
                                { ...activeConfig, enabled: false },
                                '已停用内部守护者（原配置已保留，可随时一键恢复）。',
                              )
                            }
                          >
                            <Power size={12} />
                            停用
                          </button>
                        </div>
                      </div>

                      {hasActiveFileProfile ? (
                        <div className="agent-meta-grid">
                          <div className="agent-meta-item">
                            <span className="agent-meta-label">当前模型</span>
                            <strong className="mono">{activeConfig.model}</strong>
                          </div>
                          <div className="agent-meta-item">
                            <span className="agent-meta-label">接口来源</span>
                            <strong title={activeConfig.url}>
                              {describeGuardianProvider(activeConfig.url, activeConfig.inference)}
                            </strong>
                          </div>
                          <div className="agent-meta-item">
                            <span className="agent-meta-label">每日额外额度</span>
                            <strong className="mono">{activeConfig.dailyMinutes} 分钟/天</strong>
                          </div>
                          <div className="agent-meta-item">
                            <span className="agent-meta-label">附图审核</span>
                            <strong>{activeConfig.windowEvidence.enabled ? '已开启' : '未开启'}</strong>
                          </div>
                          <div className="agent-meta-item">
                            <span className="agent-meta-label">运行方式</span>
                            <strong>{activeConfig.backgroundService ? '独立后台' : '随桌面运行'}</strong>
                          </div>
                          {activeConfig.inference === 'cloud' && (
                            <div className="agent-meta-item">
                              <span className="agent-meta-label">API Key</span>
                              <strong style={{ color: activeConfig.hasCloudKey ? 'var(--accent)' : 'var(--crimson)' }}>
                                {activeConfig.hasCloudKey ? '已加密保存 ✓' : '未保存'}
                              </strong>
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="lg-field-hint">
                          {snapshot.agentBrain?.llmModel
                            ? `当前由守护服务托管（模型：${snapshot.agentBrain.llmModel}）。点击「修改配置」可在此桌面端重新指定模型。`
                            : '当前内部守护者正在运行（未在本机配置文件中读到模型明细）。点击「修改配置」可查看或更新审核模型。'}
                        </div>
                      )}
                    </div>
                  ) : hasSavedGuardianProfile ? (
                    <div className="agent-status-card is-paused">
                      <div className="agent-status-head">
                        <div className="agent-status-title">
                          <span className="agent-live-dot is-off" aria-hidden="true" />
                          <strong>已保存配置 · 当前已停用</strong>
                        </div>
                        <div className="agent-status-actions">
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={lgSaving}
                            onClick={() =>
                              void saveGuardianPayload(
                                { ...activeConfig, enabled: true },
                                `已重新启用内部守护者（${activeConfig.model}）。`,
                              )
                            }
                          >
                            {lgSaving ? <Loader2 size={12} className="spin" /> : <Power size={12} />}
                            一键启用
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={lgSaving}
                            onClick={() => {
                              setLgFeedback(null);
                              setLgConfig({ ...activeConfig, enabled: true });
                              setEditingGuardian((v) => !v);
                            }}
                          >
                            <Pencil size={12} />
                            {editingGuardian ? '收起' : '修改配置'}
                          </button>
                        </div>
                      </div>
                      <div className="lg-field-hint">
                        已保存模型：<code className="mono">{activeConfig.model}</code> ·{' '}
                        {describeGuardianProvider(activeConfig.url, activeConfig.inference)} · 每日 {activeConfig.dailyMinutes} 分钟
                      </div>
                    </div>
                  ) : (
                    <div className="agent-status-card is-empty">
                      <div className="agent-status-title">
                        <span className="agent-live-dot is-off" aria-hidden="true" />
                        <strong>尚未配置内部守护者</strong>
                      </div>
                      <div className="lg-field-hint">
                        选择本机模型或云端 API 后保存，即可由内部守护者审核临时延时申请，并支持配对外部助手。
                      </div>
                    </div>
                  )}

                  {lgFeedback && (
                    <div
                      className={`soft-banner ${lgFeedback.tone === 'err' ? 'tone-crimson' : 'tone-emerald'}`}
                      style={{ fontSize: 12 }}
                    >
                      {lgFeedback.text}
                    </div>
                  )}

                  {/* Configuration Editor (expanded when unconfigured or editing) */}
                  {editingGuardian && (
                    <div className="drawer-section lg-settings-body">
                      <div className="agent-edit-head">
                        <strong>{isLocalGuardianActive ? '修改审核模型配置' : '配置审核模型'}</strong>
                        {lgDirty && isLocalGuardianActive && (
                          <span className="chip chip-brass" style={{ fontSize: 11, padding: '1px 8px' }}>
                            有未保存更改
                          </span>
                        )}
                      </div>

                      <GuardianInference
                        config={lgConfig}
                        setConfig={(updater) => {
                          setLgFeedback(null);
                          setLgConfig((prev) => {
                            const next = typeof updater === 'function' ? updater(prev) : updater;
                            return { ...next, enabled: true };
                          });
                        }}
                        busy={lgSaving || lgLoading}
                        probe={onProbeLocalModels}
                      />

                      <label className="lg-toggle-row is-compact">
                        <div>
                          <strong>后台独立运行</strong>
                          <div className="lg-field-hint">
                            完全退出桌面后不再拦截或计时；用量心跳超过 30 秒，后台将暂停签发。
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          className="switch-input"
                          disabled={lgSaving}
                          checked={lgConfig.backgroundService}
                          onChange={(e) =>
                            setLgConfig((prev) => ({
                              ...prev,
                              enabled: true,
                              backgroundService: e.target.checked,
                            }))
                          }
                        />
                      </label>

                      <div className="agent-edit-footer">
                        {(isLocalGuardianActive || hasSavedGuardianProfile) && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={lgSaving}
                            onClick={() => {
                              if (savedLgConfig) setLgConfig(savedLgConfig);
                              setEditingGuardian(false);
                              setLgFeedback(null);
                            }}
                          >
                            取消
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={
                            lgSaving ||
                            lgLoading ||
                            !onSaveLocalGuardianConfig ||
                            !lgFormValid ||
                            (isLocalGuardianActive && !lgDirty)
                          }
                          onClick={() =>
                            void saveGuardianPayload(
                              { ...lgConfig, enabled: true },
                              `已保存并启用内部守护者（${lgConfig.model.trim()}）。`,
                            )
                          }
                        >
                          {lgSaving && <Loader2 size={13} className="spin" />}
                          {lgSaving
                            ? '正在应用并重启本机守护…'
                            : isLocalGuardianActive
                              ? lgDirty
                                ? '保存更改并应用'
                                : '当前配置已生效'
                              : '保存并启用'}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* ==================== TAB 2: EXTERNAL COMPANION ==================== */}
          {!needsConnection && tab === 'companion' && (
            <div className="drawer-stack" data-tour="settings-companion">
              {import.meta.env.DEV && previewAssistant ? (
                <div className="agent-status-card">
                  <strong>外部助手 · 网页预览</strong>
                  <div className="lg-field-hint">可体验目标写入、修改历史和版本恢复。真实配对请在桌面端运行 npm run dev:app。</div>
                  <button className="btn btn-sm btn-primary" type="button" onClick={previewAssistant}>
                    <Users size={14} /> 助手同步演示
                  </button>
                </div>
              ) : isLocalGuardianActive && onManageCompanions ? (
                <>
                  {/* External Agent Top Status Card */}
                  <div
                    className={`agent-status-card ${
                      companionStatus?.listenError
                        ? 'is-error'
                        : companionEnabledSaved
                          ? 'is-active'
                          : 'is-paused'
                    }`}
                  >
                    <div className="agent-status-head">
                      <div className="agent-status-title">
                        <span
                          className={`agent-live-dot ${
                            companionStatus?.listenError
                              ? 'is-err'
                              : companionEnabledSaved
                                ? ''
                                : 'is-off'
                          }`}
                          aria-hidden="true"
                        />
                        <strong>
                          {companionStatus?.listenError
                            ? '外部助手端口异常'
                            : companionEnabledSaved
                              ? '外部助手已开启'
                              : '外部助手未开启'}
                        </strong>
                        {companionEnabledSaved && !companionStatus?.listenError && (
                          <span
                            className={`chip ${pairedCount > 0 ? 'chip-emerald' : ''}`}
                            style={{ fontSize: 11, padding: '1px 8px' }}
                          >
                            {pairedCount > 0 ? `已配对 ${pairedCount} 个` : '等待配对'}
                          </span>
                        )}
                      </div>

                      <div className="agent-status-actions">
                        {companionEnabledSaved ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={companionPortSaving || lgLoading}
                              onClick={() => setEditingCompanionPort((v) => !v)}
                            >
                              <Settings2 size={12} />
                              {editingCompanionPort ? '收起设置' : '端口与接入'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={companionPortSaving || lgLoading}
                              onClick={() =>
                                void saveCompanionEndpoint({
                                  companionEnabled: false,
                                  companionPort: lgConfig.companionPort,
                                  tailscaleServeUrl: lgConfig.tailscaleServeUrl ?? '',
                                })
                              }
                            >
                              <Power size={12} />
                              关闭
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={companionPortSaving || lgLoading}
                            onClick={() =>
                              void saveCompanionEndpoint({
                                companionEnabled: true,
                                companionPort: lgConfig.companionPort || 47829,
                                tailscaleServeUrl: lgConfig.tailscaleServeUrl ?? '',
                              })
                            }
                          >
                            {companionPortSaving ? <Loader2 size={12} className="spin" /> : <Power size={12} />}
                            开启外部助手
                          </button>
                        )}
                      </div>
                    </div>

                    {companionEnabledSaved ? (
                      <div className="agent-meta-grid is-compact">
                        <div className="agent-meta-item">
                          <span className="agent-meta-label">本机专用端口</span>
                          <strong className="mono">127.0.0.1:{savedLgConfig?.companionPort ?? lgConfig.companionPort}</strong>
                        </div>
                        <div className="agent-meta-item">
                          <span className="agent-meta-label">接入方式</span>
                          <strong title={savedLgConfig?.tailscaleServeUrl || ''}>
                            {savedLgConfig?.tailscaleServeUrl?.trim()
                              ? `远端 · ${savedLgConfig.tailscaleServeUrl.trim().replace(/^https?:\/\//, '')}`
                              : '仅本机助手'}
                          </strong>
                        </div>
                      </div>
                    ) : (
                      <div className="lg-field-hint">
                        开启后可配对 Claude Code、Muse、DeepSeek harness 等外部 Agent，代办申请或协同修改规则。
                      </div>
                    )}
                  </div>

                  {companionPortFeedback && (
                    <div
                      className={`soft-banner ${companionPortFeedback.tone === 'err' ? 'tone-crimson' : 'tone-emerald'}`}
                      style={{ fontSize: 12 }}
                    >
                      {companionPortFeedback.text}
                    </div>
                  )}

                  {/* Collapsible Port & Tailscale Editor */}
                  {runtime.isDesktop &&
                    onSaveLocalGuardianConfig &&
                    companionEnabledSaved &&
                    (editingCompanionPort || Boolean(companionStatus?.listenError)) && (
                      <div className="drawer-section lg-settings-body">
                        <div className="agent-edit-head">
                          <strong>端口与远端接入设置</strong>
                        </div>

                        <div className="field-group">
                          <span className="field-label">助手运行位置</span>
                          <div className="lg-mode-switcher">
                            <button
                              type="button"
                              aria-pressed={!remoteAgent}
                              className={`lg-mode-btn ${!remoteAgent ? 'is-active' : ''}`}
                              onClick={() => setRemoteAgent(false)}
                            >
                              这台电脑（本机）
                            </button>
                            <button
                              type="button"
                              aria-pressed={remoteAgent}
                              className={`lg-mode-btn ${remoteAgent ? 'is-active' : ''}`}
                              onClick={() => setRemoteAgent(true)}
                            >
                              其他电脑或服务器（Tailscale）
                            </button>
                          </div>
                        </div>

                        {remoteAgent && (
                          <div className="lg-settings-body" style={{ gap: 8 }}>
                            <ol className="mini-steps" style={{ margin: 0 }}>
                              <li>
                                在本机终端运行：
                                <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 4, flexWrap: 'wrap' }}>
                                  <code style={{ userSelect: 'all', fontSize: 11.5 }}>
                                    tailscale serve --bg --https=443 http://127.0.0.1:{lgConfig.companionPort}
                                  </code>
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    onClick={() =>
                                      void markCopied(
                                        'ts-cmd',
                                        `tailscale serve --bg --https=443 http://127.0.0.1:${lgConfig.companionPort}`,
                                      )
                                    }
                                  >
                                    {copiedKey === 'ts-cmd' ? <Check size={12} /> : <Copy size={12} />}
                                    {copiedKey === 'ts-cmd' ? '已复制' : '复制'}
                                  </button>
                                </div>
                              </li>
                              <li>将输出的 <code>https://电脑名.私网名.ts.net</code> 填入下方并保存。</li>
                            </ol>
                            <label className="field-group">
                              <span className="field-label">Tailscale Serve 地址</span>
                              <input
                                className="text-input mono"
                                placeholder="https://电脑名.私网名.ts.net"
                                disabled={companionPortSaving || lgLoading || lgSaving}
                                value={lgConfig.tailscaleServeUrl ?? ''}
                                onChange={(e) => setLgConfig({ ...lgConfig, tailscaleServeUrl: e.target.value })}
                              />
                            </label>
                          </div>
                        )}

                        <label className="field-group">
                          <span className="field-label">本机监听端口（仅 127.0.0.1）</span>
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
                              className="btn btn-primary btn-sm"
                              disabled={companionPortSaving || lgLoading || lgSaving}
                              onClick={() =>
                                void saveCompanionEndpoint({
                                  companionEnabled: true,
                                  companionPort: lgConfig.companionPort,
                                  tailscaleServeUrl: remoteAgent ? (lgConfig.tailscaleServeUrl ?? '') : '',
                                })
                              }
                            >
                              {companionPortSaving ? <Loader2 size={12} className="spin" /> : null}
                              {companionPortSaving ? '保存中…' : '保存接入设置'}
                            </button>
                          </div>
                        </label>
                      </div>
                    )}

                  {/* Paired Agents & Invite Panel */}
                  {companionEnabledSaved && (
                    <CompanionPanel
                      remoteMode={remoteAgent}
                      expectedRemote={savedLgConfig?.tailscaleServeUrl?.trim() ?? ''}
                      expectedPort={savedLgConfig?.companionPort ?? lgConfig.companionPort}
                      manage={onManageCompanions}
                      copy={onCopyText}
                      onStatusChange={setCompanionStatus}
                      standalone
                    />
                  )}
                </>
              ) : (
                <div className="agent-status-card is-empty">
                  <div className="agent-status-title">
                    <span className="agent-live-dot is-off" aria-hidden="true" />
                    <strong>需先启用内部守护者</strong>
                  </div>
                  <div className="lg-field-hint">
                    外部助手需配合「内部守护者」使用，配对后可代办延时申请或协作修改规则。
                  </div>
                  <div style={{ marginTop: 4 }}>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => {
                        setLgConfig((prev) => ({ ...prev, enabled: true }));
                        setEditingGuardian(true);
                        setTab('guardian');
                      }}
                    >
                      <ShieldCheck size={14} />
                      前往配置内部守护者
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ==================== TAB 3: EXTENSION ==================== */}
          {tab === 'extension' && (
            <div className="drawer-stack extension-setup" data-tour="settings-extension">
              <div className="drawer-section">
                <div className="drawer-section-title">
                  <Globe size={15} />
                  <span>网页守护</span>
                  <span className={`chip ${runtime.extensionConnected ? 'chip-emerald' : 'chip-brass'}`}>
                    {runtime.extensionConnected ? '已连接 ✓' : '未连接'}
                  </span>
                </div>
                <p className="lg-subtext" style={{ margin: '4px 0 0' }}>
                  {runtime.extensionConnected ? '已有浏览器连接。添加其他浏览器时，请分别安装并保存令牌。' : '让浏览器执行网站规则。每个浏览器只需单独配置一次。'}
                </p>
              </div>

              <div className="drawer-section">
                <div className="drawer-section-title">
                  <b>1</b> 选择浏览器
                </div>
                <div className="extension-options">
                  {extensionPages.map(item => (
                    <button key={item.id} type="button" aria-pressed={page === item}
                      className={page === item ? 'pill-choice active' : 'pill-choice'}
                      onClick={() => setPage(item)}>{item.name}</button>
                  ))}
                </div>
              </div>
              <div className="drawer-section">
                <div className="drawer-section-title"><b>2</b> 安装到 {page.name}</div>
                {page.id === 'firefox' ? (
                  <>
                    <strong>正式安装 · Firefox 142+{inTour && '（示例路径）'}</strong>
                    {runtime.firefoxXpi ? (
                      <>
                        <code className="path-chip">{runtime.firefoxXpi}</code>
                        <button type="button" className="btn btn-primary btn-sm" onClick={() => void markCopied('xpi', runtime.firefoxXpi!)}>
                          <Copy size={13} />{copiedKey === 'xpi' ? '已复制' : '复制 XPI 路径'}
                        </button>
                        <p className="lg-subtext">签名版 2.6.0 可长期使用，暂不支持指定网站的应急放行。已安装此版本可直接跳到第 3 步。</p>
                      </>
                    ) : <p className="lg-subtext">未找到随附的签名包。已有 .xpi 文件时，按 Ctrl+J 查看下载位置。</p>}
                    <ol className="mini-steps">
                      <li>在 Firefox 按 Ctrl+Shift+A 打开附加组件管理器。</li>
                      <li>点击齿轮 → 从文件安装附加组件，在文件名栏粘贴 XPI 路径，点击「打开」。</li>
                      <li>核对扩展名称和权限，确认添加 VIGIL。若 Firefox 拒绝安装，请勿关闭签名检查。</li>
                    </ol>
                    <details>
                    <summary>开发测试 · 临时加载 ZIP</summary>
                    <strong>临时加载 · 重启 Firefox 后失效{inTour && '（示例路径）'}</strong>
                    {runtime.firefoxZip ? (
                      <>
                        <code className="path-chip">{runtime.firefoxZip}</code>
                        <button type="button" className="btn btn-sm" onClick={() => void markCopied('zip', runtime.firefoxZip!)}>
                          <Copy size={13} />{copiedKey === 'zip' ? '已复制' : '复制 ZIP 路径'}
                        </button>
                      </>
                    ) : <p className="lg-subtext">请先从 VIGIL 发布包获取 Firefox 版 ZIP，不能使用 Chrome 的扩展目录。</p>}
                    <code className="path-chip">about:debugging#/runtime/this-firefox</code>
                    <button type="button" className="btn btn-sm" onClick={() => void markCopied('debug', 'about:debugging#/runtime/this-firefox')}>
                      {copiedKey === 'debug' ? '已复制' : '复制临时加载地址'}
                    </button>
                    <p className="lg-subtext">将地址粘贴到 Firefox 地址栏，点击「临时载入附加组件」，选择上面的 ZIP，无需解压。</p>
                    </details>
                  </>
                ) : (
                  <>
                    <strong>{inTour ? '示例目录' : runtime.isDesktop || import.meta.env.DEV ? '扩展目录 · 选择整个文件夹' : '桌面端扩展目录示例'}</strong>
                    <code className="path-chip">{runtime.extensionPath}</code>
                    <div className="extension-actions">
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => void markCopied('ext-path', runtime.extensionPath)}>
                        {copiedKey === 'ext-path' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                        {copiedKey === 'ext-path' ? '已复制' : '复制路径'}
                      </button>
                      {runtime.isDesktop && !inTour && (
                        <button type="button" className="btn btn-sm" onClick={() => void onOpenExtensionFolder()}>
                          <FolderOpen size={13} />打开扩展目录
                        </button>
                      )}
                    </div>
                    <ol className="mini-steps">
                      <li>复制下方管理页地址，粘贴到 {page.name} 地址栏并回车。</li>
                      <li>开启「开发者模式」，点击「加载已解压的扩展程序」。</li>
                      <li>粘贴上方目录路径，选择包含 manifest.json 的文件夹，确认列表中出现 VIGIL。</li>
                    </ol>
                  </>
                )}
                <div className="extension-actions">
                  <code>{page.url}</code>
                  <button type="button" className="btn btn-sm" onClick={() => void markCopied(page.id, page.url)}>
                    <Copy size={13} />{copiedKey === page.id ? '已复制' : '复制管理页地址'}
                  </button>
                  {(runtime.isDesktop || simulatedPage) && (page.id === 'firefox' || runtime.extensionConnected || simulatedPage) && (
                    <button type="button" className="btn btn-sm" disabled={launch === 'pending'} onClick={() => void openPage()}>
                      <Globe size={13} />{simulatedPage ? '模拟打开' : '打开'} {page.name} 扩展管理页
                    </button>
                  )}
                </div>
                {simulatedPage && (
                  <label className="lg-subtext">
                    <input type="checkbox" checked={missing} onChange={e => setMissing(e.target.checked)} />
                    模拟未安装浏览器（演示不会启动本机程序）
                  </label>
                )}
                {copiedKey === 'failed' && <p role="alert">无法复制，请选中上方路径或地址后按 Ctrl+C。</p>}
                <div role="status" className="lg-subtext" data-launch={launch}>
                  {launch === 'pending' && '正在请求浏览器打开页面…'}
                  {launch === 'failed' && (page.id === 'firefox' || simulatedPage
                    ? '未找到浏览器或启动失败，请确认已安装，再将上方地址粘贴到对应浏览器地址栏。'
                    : '扩展未响应，请确认浏览器正在运行且扩展已连接，或复制地址手动打开。')}
                  {launch === 'sent' && (simulatedPage ? '已模拟打开 ' + page.url : '已发送打开请求。若未跳转，请复制地址到对应浏览器。')}
                  {!runtime.isDesktop && !simulatedPage && '请复制地址到浏览器打开，连接令牌需从桌面端获取。'}
                </div>
              </div>
              <div className="drawer-section">
                <div className="drawer-section-title"><b>3</b> 连接桌面端</div>
                <p className="lg-subtext">{!runtime.isDesktop && '请先打开 VIGIL 桌面端，在同一设置页复制令牌。'}在 {page.name} 工具栏打开 VIGIL，粘贴桌面端令牌并保存。请勿将令牌发给他人。</p>
                {runtime.isDesktop && (
                <div className="bridge-token-box">
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 600 }}>扩展连接令牌</div>
                    <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                      {bridgeTokenPreview || '尚未生成'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleCopyToken()}
                  >
                    {copiedKey === 'bridge-tok' ? <Check size={13} /> : <Copy size={13} />}
                    {copiedKey === 'bridge-tok' ? '已复制' : '复制令牌'}
                  </button>
                </div>
              )}


                <div>
                  {inTour && (
                    <button type="button" className="btn btn-sm" onClick={() => void onOpenExtensionFolder()}>
                      {runtime.extensionConnected ? '模拟断开' : '模拟加载扩展并连接'}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ==================== TAB 4: GENERAL ==================== */}
          {tab === 'general' && (
            <div className="drawer-stack" data-tour="settings-general">
              <div className="drawer-section" data-tour="settings-theme">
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
                data-tour="settings-breath"
                style={{
                  display: 'flex',
                  flexDirection: 'row',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 14,
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Sparkles size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                    <strong style={{ fontSize: 13.5 }}>拦截页 4 秒呼吸缓冲</strong>
                    {breathGate && (
                      <span className="chip chip-emerald" style={{ padding: '1px 7px', fontSize: 10.5 }}>
                        已开启
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
                    在拦截页快捷申请或离线自律确认前，进行一次 4 秒呼吸倒计时。
                  </div>
                </div>
                <input
                  type="checkbox"
                  className="switch-input"
                  style={{ flexShrink: 0 }}
                  checked={breathGate}
                  onChange={(e) => toggleBreathGate(e.target.checked)}
                />
              </label>

              <label
                className="drawer-section interactive"
                data-tour="settings-privacy"
                style={{
                  display: 'flex',
                  flexDirection: 'row',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 14,
                }}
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

              {onToggleAutoDetectApps && (
                <label
                  className="drawer-section interactive"
                  data-tour="settings-app-detect"
                  style={{
                    display: 'flex',
                    flexDirection: 'row',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 14,
                  }}
                >
                  <div>
                    <strong style={{ fontSize: 13.5 }}>自动检测应用安装与卸载</strong>
                    <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                      后台监测新安装或已卸载的应用并提示编辑规则组
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    className="switch-input"
                    style={{ flexShrink: 0 }}
                    checked={runtime.autoDetectAppChanges !== false}
                    onChange={(e) => void onToggleAutoDetectApps(e.target.checked)}
                  />
                </label>
              )}

              {runtime.isDesktop && (
                <label
                  className="drawer-section interactive"
                  style={{
                    display: 'flex',
                    flexDirection: 'row',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 14,
                  }}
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

              <div ref={updateSection} className="drawer-section" data-tour="settings-update-backup">
                <div className="drawer-section-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span>应用版本与更新</span>
                  <span className="chip" style={{ padding: '1px 7px', fontSize: 10.5 }}>
                    v{updateState.currentVersion}
                  </span>
                  {updateState.phase === 'up_to_date' && (
                    <span className="chip chip-emerald" style={{ padding: '1px 7px', fontSize: 10.5 }}>
                      已是最新
                    </span>
                  )}
                  {(updateState.phase === 'available' || updateState.phase === 'ready') && updateState.latestVersion && (
                    <span className="chip chip-emerald" style={{ padding: '1px 7px', fontSize: 10.5 }}>
                      新版本 v{updateState.latestVersion}
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.55, marginTop: 4 }}>
                  {simulated ? '模拟更新 · 仅演示版本变化，不联网、不下载文件、不重启。' : '启动 5 秒后检查更新，此后每 10 分钟检查一次。唤醒或恢复联网时立即检查，失败后依次间隔 1、5、10 分钟重试。最小化后，小悬浮球会显示更新角标。下载并通过 SHA-256 校验后，可手动安装并重启。'}
                </div>

                {updateState.releaseNotes && (updateState.phase === 'available' || updateState.phase === 'ready' || updateState.phase === 'downloading') && (
                  <div
                    style={{
                      marginTop: 8,
                      padding: '8px 10px',
                      borderRadius: 10,
                      background: 'var(--surface-soft)',
                      border: '1px solid var(--border)',
                      fontSize: 12,
                      color: 'var(--ink-secondary)',
                      whiteSpace: 'pre-line',
                      maxHeight: 110,
                      overflowY: 'auto',
                      lineHeight: 1.55,
                    }}
                  >
                    {updateState.releaseNotes}
                  </div>
                )}

                {(updateState.phase === 'downloading' || updateState.phase === 'verifying') && (
                  <div style={{ marginTop: 10, display: 'grid', gap: 4 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--ink-secondary)' }}>
                      <span>{updateState.phase === 'verifying' ? '正在校验 SHA-256 哈希…' : `正在下载 ${updateState.assetName || '安装包'}…`}</span>
                      <span>{updateState.percent ?? 0}%</span>
                    </div>
                    <div style={{ height: 6, borderRadius: 999, background: 'var(--surface-muted)', overflow: 'hidden' }}>
                      <div
                        style={{
                          width: `${updateState.percent ?? 0}%`,
                          height: '100%',
                          background: 'var(--accent)',
                          transition: 'width 0.18s ease-out',
                        }}
                      />
                    </div>
                  </div>
                )}

                {updateState.phase === 'ready' && updateState.verifiedSha256 && (
                  <div style={{ marginTop: 8, fontSize: 11.5, color: 'var(--accent)' }}>
                    {simulated ? '模拟校验通过，可以体验安装。' : `✓ SHA-256 校验通过（${updateState.verifiedSha256.slice(0, 12)}…），点击下方按钮将自动替换并重启。`}
                  </div>
                )}

                {updateState.phase === 'error' && updateState.error && (
                  <div style={{ marginTop: 8, fontSize: 12, color: 'var(--crimson)' }}>
                    {updateState.error}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={updateState.phase === 'checking' || updateState.phase === 'downloading' || updateState.phase === 'verifying' || updateState.phase === 'installing'}
                    onClick={() => void handleCheckUpdate()}
                  >
                    {updateState.phase === 'checking' ? <Loader2 size={14} className="spin" /> : <RotateCcw size={14} />}
                    {updateState.phase === 'checking' ? '正在检查…' : '检查更新'}
                  </button>

                  {updateState.phase === 'available' && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => void handleDownloadUpdate()}
                    >
                      <Download size={14} />
                      下载 v{updateState.latestVersion}
                    </button>
                  )}

                  {updateState.phase === 'ready' && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => void handleInstallUpdate()}
                    >
                      <CheckCircle2 size={14} />
                      {simulated ? '模拟安装并重启' : updateState.isPortable ? '启动新版便携程序' : '立即覆盖更新并重启（免退出令）'}
                    </button>
                  )}

                  {updateState.phase === 'installing' && (
                    <span style={{ fontSize: 12, color: 'var(--accent)', alignSelf: 'center' }}>
                      {simulated ? '正在模拟安装…' : '正在安全替换程序并重启…'}
                    </span>
                  )}
                </div>
              </div>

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
                      if (inTour) {
                        setImportErr('');
                        setDemoExport(exportText);
                        return;
                      }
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
                    {inTour ? '预览导出规则' : '导出规则'}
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
                {inTour && demoExport && <textarea className="text-input" readOnly rows={5} value={demoExport} aria-label="导出内容预览" />}
                {importErr && (
                  <div style={{ fontSize: 12, color: 'var(--crimson)', marginTop: 6 }}>{importErr}</div>
                )}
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
                  {inTour ? '仅清除本轮示例，重新载入当前演示。' : '清除本机保存的规则、专注记录与缓存，恢复到初始空白引导页。'}
                </div>
                {!confirmReset ? (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setConfirmReset(true)}
                    >
                      <RotateCcw size={13} />
                      重置为初始空白状态
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        void markCopied(
                          'reset-quit-prompt',
                          buildProtectedActionPromptForAgent({ actionLabel: '重置本地状态 / 切换守护服务' }),
                        )
                      }
                    >
                      {copiedKey === 'reset-quit-prompt' ? <Check size={13} /> : <Copy size={13} />}
                      {copiedKey === 'reset-quit-prompt' ? '已复制提示词' : '复制退出令提示词给外部家长'}
                    </button>
                  </div>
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
                      {inTour ? '确认重新载入演示' : '确认清空并回到初始引导'}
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
