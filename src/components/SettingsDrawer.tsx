import type { useAppUpdate } from '../engine/useAppUpdate';
import { preferences, inTour } from '../engine/tourFrame';
import { buildProtectedActionPromptForAgent } from '../engine/agentPrompts';
import { defaultGuardianConfig } from './assistantDefaults';
import { ModalLayer } from './ModalLayer';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AssistantPreviewContext } from '../engine/devDesktopBridge';
import {
  BookOpen,
  Check,
  CheckCircle2,
  Compass,
  Copy,
  Download,
  ExternalLink,
  EyeOff,
  FolderOpen,
  Globe,
  KeyRound,
  Loader2,
  Moon,
  Power,
  RotateCcw,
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
  PolicyConfig,
  VerifiedServerSnapshot,
} from '../types';
import { parseAgentLockConfig, serializeAgentLockConfig, serializeMcpConfigPayload } from '../engine/policy';
import { extensionPages } from '../engine/extensionPages';
import {
  buildBridgeSetupPrompt,
  buildExtensionSetupPrompt,
  buildManualCommands,
  buildMcpSetupPrompt,
  buildPaConnectPrompt,
  buildRecoveryHandoverGuide,
  buildServerDeployPrompt,
  buildServerUpdatePrompt,
} from '../engine/setupGuides';
import { describeServerUpgrade, evaluateServerCompatibility } from '../engine/version';
import { companionSummary } from '../engine/companionView';
import { CompanionPanel } from './CompanionPanel';
import { PairedDevicesSection } from './PairedDevicesSection';

export type SettingsTab = 'guardian' | 'companion' | 'extension' | 'general';

function formatUpdateBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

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
  onManageCompanions?: (input: unknown) => Promise<CompanionStatus>;
  onListDevices?: () => Promise<VerifiedServerSnapshot['devices']>;
  onRevokeDevice?: (deviceId: string) => Promise<{ ok: boolean; devices: VerifiedServerSnapshot['devices'] }>;
  onRotateDevice?: (deviceId: string) => Promise<{
    ok: boolean;
    deviceId: string;
    deviceToken: string;
    devices: VerifiedServerSnapshot['devices'];
  }>;
  onRecoveryAction?: (
    action: 'challenge' | 'inspect' | 'confirm' | 'cancel',
    payload?: unknown,
  ) => Promise<void>;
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
  onManageCompanions,
  onListDevices,
  onRevokeDevice,
  onRotateDevice,
  onRecoveryAction,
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
  const {
    updateState,
    browserDownloadNote,
    handleCheckUpdate,
    handleDownloadUpdate,
    handleCancelDownload,
    handleOpenBrowserDownload,
    handleInstallUpdate,
    simulated,
  } = updates;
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
  const [lgLoading, setLgLoading] = useState(false);
  const [lgFeedback, setLgFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // External Companion state
  const [companionStatus, setCompanionStatus] = useState<CompanionStatus | null>(null);
  const [remoteAgent, setRemoteAgent] = useState(false);
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const portValue = portDraft ?? String(lgConfig.companionPort);
  const validPort = /^\d+$/.test(portValue) && Number(portValue) >= 1 && Number(portValue) <= 65535;
  const [advancedOpen, setAdvancedOpen] = useState(false);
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
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryErr, setRecoveryErr] = useState('');
  const [pkgInput, setPkgInput] = useState('');
  const [tailInput, setTailInput] = useState('');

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
              setPortDraft(null);
              setRemoteAgent(Boolean(cfg.tailscaleServeUrl?.trim()));
              // Show advanced connection settings automatically if listening failed
              setAdvancedOpen(false);
            }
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
    if (companionStatus?.listenError) setAdvancedOpen(true);
  }, [companionStatus?.listenError]);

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
      if (!base) throw new Error('无法读取助手设置');
      const saved = await onSaveLocalGuardianConfig({
        ...defaultGuardianConfig, enabled: true, dailyMinutes: base.dailyMinutes, backgroundService: base.backgroundService,
        companionEnabled: overrides.companionEnabled,
        companionPort: overrides.companionEnabled ? overrides.companionPort : base.companionPort,
        tailscaleServeUrl: overrides.companionEnabled ? overrides.tailscaleServeUrl.trim() : base.tailscaleServeUrl,
      });
      if (!mountedRef.current) return;
      setSavedLgConfig(saved);
      setLgConfig(saved);
      setPortDraft(null);
      setRemoteAgent(Boolean(saved.tailscaleServeUrl?.trim()));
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

  const summary = companionSummary({
    enabled: Boolean(savedLgConfig?.companionEnabled),
    status: companionStatus,
  });
  const companionEnabledSaved = Boolean(savedLgConfig?.companionEnabled);
  const serverUrl = /^https?:\/\//i.test(runtime.serverUrl || '')
    ? runtime.serverUrl.replace(/\/+$/, '')
    : 'http://127.0.0.1:47820';
  const guideCtx = { serverUrl, isLocal: runtime.connectionMode !== 'remote' };
  const serverCompat = evaluateServerCompatibility(snapshot);
  const upgradeAction = describeServerUpgrade(serverCompat);
  const recovery = snapshot.recovery;
  const recoveryGuide = recovery?.challenge ? buildRecoveryHandoverGuide(recovery.challenge) : null;
  const runRecovery = async (action: 'challenge' | 'inspect' | 'confirm' | 'cancel', payload?: unknown) => {
    if (!onRecoveryAction || recoveryBusy) return;
    setRecoveryBusy(true);
    setRecoveryErr('');
    try {
      await onRecoveryAction(action, payload);
    } catch (err) {
      setRecoveryErr(err instanceof Error ? err.message : '密钥接续操作失败');
    } finally {
      setRecoveryBusy(false);
    }
  };

  return (
    <ModalLayer
      className="drawer-backdrop"
      closing={closing}
      labelledBy="settings-drawer-title"
      onClose={onClose}
    >
      <aside className="drawer-panel settings-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head drawer-header">
          <div>
            <h2 id="settings-drawer-title" style={{ margin: 0, fontSize: 17 }}>
              设置
            </h2>
            <div style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
              助手、浏览器扩展与外观偏好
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
            data-tour="settings-tab-companion"
            aria-selected={tab === 'companion' || tab === 'guardian'}
            className={`pill-choice ${(tab === 'companion' || tab === 'guardian') ? 'active' : ''}`}
            onClick={() => setTab('companion')}
          >
            <Users size={13} />
            外部助手
            {companionEnabledSaved && (
              <span
                className={`tab-live-dot${summary.tone === 'online' ? '' : ' is-idle'}`}
                title={summary.title + (summary.chip ? ` · ${summary.chip}` : '')}
                aria-hidden="true"
              />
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
                  : '连接本机服务后即可连接助手。'}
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
          {!needsConnection && (tab === 'companion' || tab === 'guardian') && (
            <div className="drawer-stack" data-tour="settings-companion">
              {lgFeedback && <p>{lgFeedback.text}</p>}
              {import.meta.env.DEV && previewAssistant && !runtime.isDesktop ? (
                <div className="agent-status-card">
                  <strong>外部助手 · 网页预览</strong>
                  <div className="lg-field-hint">网页预览不会连接真实助手。可先用「助手同步演示」体验配对、权限、目标同步与历史；真实连接请在桌面端开启外部助手后操作。</div>
                  <button className="btn btn-sm btn-primary" type="button" onClick={previewAssistant}>
                    <Users size={14} /> 助手同步演示
                  </button>
                </div>
              ) : onManageCompanions ? (
                <>
                  {/* External Agent Top Status Card */}
                  <div
                    className={`agent-status-card is-${summary.tone}`}
                    role="status"
                    aria-live="polite"
                  >
                    <div className="agent-status-head">
                      <div className="agent-status-title">
                        <span
                          className={`agent-live-dot ${
                            summary.tone === 'error'
                              ? 'is-err'
                              : summary.tone === 'offline' || summary.tone === 'off'
                                ? 'is-off'
                                : summary.tone === 'online'
                                  ? ''
                                  : 'is-idle'
                          }`}
                          aria-hidden="true"
                        />
                        <strong>{summary.title}</strong>
                        {summary.chip && (
                          <span
                            className={`chip ${summary.tone === 'online' ? 'chip-emerald' : summary.tone === 'offline' ? 'chip-brass' : ''}`}
                            style={{ fontSize: 11, padding: '1px 8px' }}
                          >
                            {summary.chip}
                          </span>
                        )}
                      </div>

                      <div className="agent-status-actions">
                        {companionEnabledSaved ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            disabled={companionPortSaving || lgLoading}
                            title="停止监听后，已连接的助手暂时无法访问；重新开启后恢复"
                            onClick={() =>
                              void saveCompanionEndpoint({
                                companionEnabled: false,
                                companionPort: lgConfig.companionPort,
                                tailscaleServeUrl: lgConfig.tailscaleServeUrl ?? '',
                              })
                            }
                          >
                            {companionPortSaving ? <Loader2 size={12} className="spin" /> : <Power size={12} />}
                            关闭外部助手
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={companionPortSaving || lgLoading}
                            onClick={() =>
                              void saveCompanionEndpoint({
                                companionEnabled: true,
                                companionPort: lgConfig.companionPort,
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
                    <p className="agent-status-detail">{summary.detail}</p>
                  </div>

                  {!advancedOpen && companionPortFeedback && (
                    <div
                      role={companionPortFeedback.tone === 'err' ? 'alert' : 'status'}
                      className={`soft-banner ${companionPortFeedback.tone === 'err' ? 'tone-crimson' : 'tone-emerald'}`}
                      style={{ fontSize: 12 }}
                    >
                      {companionPortFeedback.text}
                    </div>
                  )}

                  {/* Paired Agents, Invite & Advanced Connection Settings */}
                  {companionEnabledSaved && (
                    <CompanionPanel
                      remoteMode={remoteAgent}
                      expectedRemote={savedLgConfig?.tailscaleServeUrl?.trim() ?? ''}
                      expectedPort={savedLgConfig?.companionPort ?? lgConfig.companionPort}
                      manage={onManageCompanions}
                      copy={onCopyText}
                      onStatusChange={setCompanionStatus}
                      advancedOpen={advancedOpen}
                      onAdvancedOpenChange={setAdvancedOpen}
                      advancedExtra={
                        runtime.isDesktop && onSaveLocalGuardianConfig ? (
                          <div className="companion-connection-settings">
                            <div className="companion-card-head">
                              <strong>助手运行位置</strong>
                              <span className="lg-field-hint">选择后保存生效</span>
                            </div>

                            {companionPortFeedback && (
                              <div
                                role={companionPortFeedback.tone === 'err' ? 'alert' : 'status'}
                                className={`soft-banner ${companionPortFeedback.tone === 'err' ? 'tone-crimson' : 'tone-emerald'} companion-settings-feedback`}
                              >
                                {companionPortFeedback.text}
                              </div>
                            )}

                            <div className="companion-location-grid" role="group" aria-label="助手运行位置">
                              <button
                                type="button"
                                aria-pressed={!remoteAgent}
                                className={`companion-location ${!remoteAgent ? 'is-active' : ''}`}
                                onClick={() => setRemoteAgent(false)}
                              >
                                <strong>这台电脑（本机）</strong>
                                <span>助手与 VIGIL 在同一台电脑运行，无需额外网络配置。</span>
                              </button>
                              <button
                                type="button"
                                aria-pressed={remoteAgent}
                                className={`companion-location ${remoteAgent ? 'is-active' : ''}`}
                                onClick={() => setRemoteAgent(true)}
                              >
                                <strong>其他电脑或服务器（Tailscale）</strong>
                                <span>助手在另一台设备上，通过 Tailscale 私有网络连接。</span>
                              </button>
                            </div>

                            {remoteAgent && (
                              <div className="companion-remote-guide">
                                <ol className="companion-guide-steps">
                                  <li>
                                    <span>在本机终端运行 Tailscale Serve，让私网可以访问本机专用端口：</span>
                                    <div className="companion-cmd">
                                      <code>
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
                                  <li>把命令输出的地址填到下面并保存。</li>
                                </ol>
                                <label className="field-group">
                                  <span className="field-label">Tailscale Serve 地址</span>
                                  <input
                                    className="text-input mono"
                                    placeholder="https://电脑名.私网名.ts.net"
                                    disabled={companionPortSaving || lgLoading}
                                    value={lgConfig.tailscaleServeUrl ?? ''}
                                    onChange={(e) => setLgConfig({ ...lgConfig, tailscaleServeUrl: e.target.value })}
                                  />
                                </label>
                              </div>
                            )}

                            <label className="field-group">
                              <span className="field-label">本机监听端口（1–65535）</span>
                              <div className="companion-port-row">
                                <input
                                  type="number"
                                  min={1}
                                  max={65535}
                                  className="text-input mono"
                                  value={portValue}
                                  aria-invalid={!validPort}
                                  disabled={companionPortSaving || lgLoading}
                                  onChange={(e) => setPortDraft(e.target.value)}
                                />
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={companionPortSaving || lgLoading || !validPort}
                                  onClick={() =>
                                    void saveCompanionEndpoint({
                                      companionEnabled: true,
                                      companionPort: Number(portValue),
                                      tailscaleServeUrl: remoteAgent ? (lgConfig.tailscaleServeUrl ?? '') : '',
                                    })
                                  }
                                >
                                  {companionPortSaving ? <Loader2 size={12} className="spin" /> : null}
                                  {companionPortSaving ? '保存中…' : '保存连接设置'}
                                </button>
                              </div>
                            </label>
                          </div>
                        ) : undefined
                      }
                      standalone
                    />
                  )}

                  <details className="drawer-section companion-upgrade">
                    <summary>
                      <span>升级、迁移与手动接入</span>
                      <span className="lg-field-hint">提示词只复制到剪贴板，不会自动发送</span>
                    </summary>
                    <p className="lg-subtext companion-upgrade-intro">
                      需要把 VIGIL 服务端升级、搬到新设备，或改用其他接入方式时，复制对应提示词交给助手或运维终端。提示词不包含本机管理员令牌。
                    </p>
                    {serverCompat.needsUpgrade && (
                      <p role="status" className="soft-banner tone-brass companion-upgrade-alert">
                        {serverCompat.summary || '当前服务端或 PA Bridge 版本落后，请升级后重启。'}
                      </p>
                    )}
                    <div className="companion-upgrade-list">
                      <div className={`companion-upgrade-item${upgradeAction.highlight ? ' is-highlight' : ''}`}>
                        <div className="companion-upgrade-text">
                          <strong>
                            {upgradeAction.title}
                            {upgradeAction.badge && <span className="chip chip-brass">{upgradeAction.badge}</span>}
                          </strong>
                          <span>{upgradeAction.description}</span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void markCopied('srv-update', buildServerUpdatePrompt(serverUrl, serverCompat))}
                        >
                          {copiedKey === 'srv-update' ? <Check size={13} /> : <Copy size={13} />}
                          {copiedKey === 'srv-update' ? '已复制升级指令' : '复制升级指令'}
                        </button>
                      </div>

                      <div className="companion-upgrade-item">
                        <div className="companion-upgrade-text">
                          <strong>部署到新设备</strong>
                          <span>在新电脑或服务器上安装并启动 VIGIL 服务端。</span>
                        </div>
                        <button type="button" className="btn btn-sm" onClick={() => void markCopied('srv-deploy', buildServerDeployPrompt())}>
                          {copiedKey === 'srv-deploy' ? <Check size={13} /> : <Copy size={13} />}
                          {copiedKey === 'srv-deploy' ? '已复制部署提示词' : '复制部署提示词'}
                        </button>
                      </div>

                      <div className="companion-upgrade-item">
                        <div className="companion-upgrade-text">
                          <strong>手动接入已有服务</strong>
                          <span>使用 PA 独立签名或 Bridge 中继等旧式接入方式时复制。</span>
                        </div>
                        <div className="companion-actions-row">
                          <button type="button" className="btn btn-sm" onClick={() => void markCopied('pa-connect', buildPaConnectPrompt(guideCtx))}>
                            {copiedKey === 'pa-connect' ? <Check size={13} /> : <Copy size={13} />}
                            {copiedKey === 'pa-connect' ? '已复制 PA 接入提示词' : '复制 PA 接入提示词'}
                          </button>
                          <button type="button" className="btn btn-sm" onClick={() => void markCopied('bridge-setup', buildBridgeSetupPrompt(guideCtx))}>
                            {copiedKey === 'bridge-setup' ? <Check size={13} /> : <Copy size={13} />}
                            {copiedKey === 'bridge-setup' ? '已复制 Bridge 提示词' : '复制 Bridge 接入提示词'}
                          </button>
                        </div>
                      </div>

                      <details className="companion-subdetails companion-upgrade-more">
                        <summary>其他接入方式（Bridge 启动命令、MCP 配置）</summary>
                        <div className="companion-actions-row">
                          <button type="button" className="btn btn-sm" onClick={() => void markCopied('bridge-cmd', buildManualCommands(guideCtx).bridgeCmd)}>
                            {copiedKey === 'bridge-cmd' ? <Check size={13} /> : <Copy size={13} />}
                            {copiedKey === 'bridge-cmd' ? '已复制 Bridge 命令' : '复制 Bridge 启动命令'}
                          </button>
                          <button type="button" className="btn btn-sm" onClick={() => void markCopied('mcp-setup', buildMcpSetupPrompt(guideCtx))}>
                            {copiedKey === 'mcp-setup' ? <Check size={13} /> : <Copy size={13} />}
                            {copiedKey === 'mcp-setup' ? '已复制 MCP 提示词' : '复制 MCP 配置提示词'}
                          </button>
                        </div>
                      </details>
                    </div>
                  </details>
                </>
              ) : (
                <p>请在本机桌面端管理助手。</p>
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
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ marginTop: 8 }}
                  onClick={() =>
                    void markCopied(
                      'ext-setup-prompt',
                      buildExtensionSetupPrompt(runtime.extensionPath, Boolean(runtime.hasBridgeToken)),
                    )
                  }
                >
                  {copiedKey === 'ext-setup-prompt' ? <Check size={13} /> : <Copy size={13} />}
                  {copiedKey === 'ext-setup-prompt' ? '已复制扩展安装提示词' : '复制扩展安装提示词'}
                </button>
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
                    <strong>VIGIL · Firefox 142+</strong>
                    <p className="lg-subtext">Firefox 142+ 只支持临时加载 ZIP 或安装通过 Mozilla 审核分发的签名 .xpi（VIGIL 安装包不附带 .xpi 文件，也不提供签名 XPI 路径）。开发测试请展开下方「临时加载 ZIP」，点「复制 ZIP 路径」。</p>
                    <details><summary>开发测试 · 临时加载 ZIP</summary><p className="lg-subtext">重启 Firefox 后需要重新加载。{inTour && '（示例路径）'}</p>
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
                  {simulated ? '模拟更新，不影响真实安装。' : '发现新版本时，悬浮球会显示提醒。'}
                </div>

                <label style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 10 }}>
                  更新渠道
                  <select value={updateState.channel ?? 'stable'}
                    disabled={['checking', 'downloading', 'verifying', 'installing'].includes(updateState.phase)}
                    onChange={event => void handleCheckUpdate(event.target.value === 'nightly' ? 'nightly' : 'stable')}>
                    <option value="stable">稳定版</option>
                    <option value="nightly">Nightly</option>
                  </select>
                  {updateState.channel === 'nightly' && <small>此版本可能不稳定。</small>}
                </label>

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

                {(updateState.phase === 'downloading' || updateState.phase === 'verifying') && (() => {
                  const received = updateState.receivedBytes ?? 0;
                  const total = updateState.totalBytes ?? 0;
                  const sizeLabel = total > 0
                    ? `${formatUpdateBytes(received)} / ${formatUpdateBytes(total)}`
                    : `已下载 ${formatUpdateBytes(received)}`;
                  const detailLabel = updateState.retrying
                    ? `已保留 ${sizeLabel} · 等待重连…`
                    : updateState.bytesPerSecond && updateState.bytesPerSecond > 0
                      ? `${sizeLabel} · ${formatUpdateBytes(updateState.bytesPerSecond)}/s`
                      : received > 0
                        ? `${sizeLabel} · 等待数据…`
                        : '正在建立连接…';
                  return (
                    <div style={{ marginTop: 10, display: 'grid', gap: 4 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12, color: 'var(--ink-secondary)' }}>
                        <span>
                          {updateState.phase === 'verifying'
                            ? '正在校验 SHA-256 哈希…'
                            : updateState.retrying
                              ? `连接中断，正在重试 (${updateState.retryAttempt ?? 1}/${updateState.maxRetries ?? 3})…`
                              : `正在下载 ${updateState.assetName || '安装包'}…`}
                        </span>
                        <span style={{ fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>{updateState.percent ?? 0}%</span>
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
                      {updateState.phase === 'downloading' && (
                        <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', fontVariantNumeric: 'tabular-nums' }}>
                          {detailLabel}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {updateState.phase === 'available' && (updateState.receivedBytes ?? 0) > 0 && (
                  <div style={{ marginTop: 8, fontSize: 11.5, color: 'var(--ink-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                    已下载 {formatUpdateBytes(updateState.receivedBytes)}
                    {updateState.totalBytes ? ` / ${formatUpdateBytes(updateState.totalBytes)}` : ''}
                    （可继续下载）
                  </div>
                )}

                {updateState.phase === 'ready' && updateState.verifiedSha256 && (
                  <div style={{ marginTop: 8, fontSize: 11.5, color: 'var(--accent)' }}>
                    {simulated ? '模拟校验通过，可以体验安装。' : `✓ SHA-256 校验通过（${updateState.verifiedSha256.slice(0, 12)}…），点击下方按钮将自动替换并重启。`}
                  </div>
                )}

                {updateState.phase === 'error' && updateState.error && (
                  <div style={{ marginTop: 8, fontSize: 12, color: 'var(--crimson)', display: 'grid', gap: 2 }}>
                    <span>{updateState.error}</span>
                    {(updateState.receivedBytes ?? 0) > 0 && updateState.canRetryDownload && (
                      <span style={{ fontSize: 11.5, color: 'var(--ink-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                        已保留 {formatUpdateBytes(updateState.receivedBytes)} 进度，点击重试可继续下载。
                      </span>
                    )}
                  </div>
                )}

                {browserDownloadNote && (
                  <div style={{ marginTop: 8, fontSize: 11.5, color: 'var(--ink-secondary)' }}>
                    {browserDownloadNote}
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
                      {(updateState.receivedBytes ?? 0) > 0 ? `继续下载 v${updateState.latestVersion}` : `下载 v${updateState.latestVersion}`}
                    </button>
                  )}

                  {updateState.phase === 'downloading' && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleCancelDownload()}
                    >
                      <X size={14} />
                      取消下载
                    </button>
                  )}

                  {updateState.phase === 'error' && updateState.canRetryDownload && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => void handleDownloadUpdate()}
                    >
                      <Download size={14} />
                      {(updateState.receivedBytes ?? 0) > 0 ? '继续下载' : '重试下载'}
                    </button>
                  )}

                  {(updateState.phase === 'available' || updateState.phase === 'downloading' || updateState.phase === 'error')
                    && Boolean(updateState.releaseUrl || updateState.assetName) && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleOpenBrowserDownload()}
                      >
                        <ExternalLink size={14} />
                        在浏览器中下载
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

              {!isLocalGuardianActive && onRecoveryAction && recovery && (
                <details className="drawer-section">
                  <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
                    <KeyRound size={14} style={{ verticalAlign: '-2px', marginRight: 4 }} />
                    72 小时密钥接续
                  </summary>
                  <p className="lg-subtext" style={{ margin: '6px 0' }}>
                    仅在使用 PA 独立私钥权威模式且需要更换密钥时使用：提交新密钥接续包后进入 72 小时冷静期，期间原密钥可随时否决。
                  </p>
                  {recoveryErr && <div role="alert" style={{ fontSize: 12, color: 'var(--crimson)', marginBottom: 6 }}>{recoveryErr}</div>}
                  {(recovery.step === 'idle' || recovery.step === 'vetoed' || recovery.step === 'completed') && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={recoveryBusy}
                      onClick={() => void runRecovery('challenge')}
                    >
                      {recovery.step === 'completed' ? '发起新一轮密钥更换' : '生成本机挑战码（更换 PA 密钥）'}
                    </button>
                  )}
                  {recovery.step === 'pending_72h' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div className="soft-banner tone-emerald" style={{ fontSize: 12 }}>
                        冷静期至 {new Date(recovery.unlocksAt).toLocaleString()}，期间原密钥仍可一键否决。
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={recoveryBusy}
                        onClick={() => void runRecovery('cancel')}
                      >
                        撤回本次密钥接续
                      </button>
                    </div>
                  )}
                  {recovery.step === 'challenge' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <code className="path-chip" style={{ userSelect: 'all' }}>{recovery.challenge}</code>
                      {recoveryGuide && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          <button type="button" className="btn btn-sm" onClick={() => void markCopied('rec-cmd', recoveryGuide.command)}>
                            {copiedKey === 'rec-cmd' ? <Check size={13} /> : <Copy size={13} />}
                            {copiedKey === 'rec-cmd' ? '已复制命令' : '复制 PA 签名命令'}
                          </button>
                          <button type="button" className="btn btn-sm" onClick={() => void markCopied('rec-prompt', recoveryGuide.prompt)}>
                            {copiedKey === 'rec-prompt' ? <Check size={13} /> : <Copy size={13} />}
                            {copiedKey === 'rec-prompt' ? '已复制提示词' : '复制给新 PA 的提示词'}
                          </button>
                        </div>
                      )}
                      <textarea
                        className="text-input mono"
                        rows={2}
                        aria-label="新 PA 接续包"
                        placeholder="粘贴新 PA 返回的 handover1 五段式接续包"
                        value={pkgInput}
                        onChange={(e) => setPkgInput(e.target.value)}
                      />
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={recoveryBusy || !pkgInput.trim()}
                          onClick={() => void runRecovery('inspect', { packageText: pkgInput })}
                        >
                          校验接续包
                        </button>
                        <button type="button" className="btn btn-sm" disabled={recoveryBusy} onClick={() => void runRecovery('cancel')}>
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                  {recovery.step === 'review' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div className="mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>
                        新指纹：{recovery.candidateFingerprint}
                      </div>
                      <input
                        className="text-input mono"
                        aria-label="新指纹最后 8 位"
                        placeholder="输入上方新指纹的最后 8 位以确认"
                        value={tailInput}
                        onChange={(e) => setTailInput(e.target.value)}
                      />
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={recoveryBusy || !tailInput.trim()}
                          onClick={() => void runRecovery('confirm', { tail: tailInput })}
                        >
                          确认并开始 72 小时冷静期
                        </button>
                        <button type="button" className="btn btn-sm" disabled={recoveryBusy} onClick={() => void runRecovery('cancel')}>
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                </details>
              )}

              {!isLocalGuardianActive && (
                <button type="button" className="btn" onClick={onRestartOnboarding}>
                  <Compass size={15} />
                  重新打开初始引导
                </button>
              )}

              <PairedDevicesSection
                devices={snapshot.devices || []}
                onList={
                  runtime.isDesktop && runtime.connectionMode === 'local' && onListDevices
                    ? onListDevices
                    : undefined
                }
                onRevoke={
                  runtime.isDesktop && runtime.connectionMode === 'local' && onRevokeDevice
                    ? onRevokeDevice
                    : undefined
                }
                onRotate={
                  runtime.isDesktop && runtime.connectionMode === 'local' && onRotateDevice
                    ? onRotateDevice
                    : undefined
                }
                onCopyText={onCopyText}
                simulated={
                  inTour ||
                  (import.meta.env.DEV &&
                    !(runtime.isDesktop && runtime.connectionMode === 'local' && Boolean(onListDevices)))
                }
                readOnlyNote={
                  runtime.connectionMode === 'remote'
                    ? '当前为远程连接，设备令牌请在本机桌面端的设置中管理。撤销后该设备立即失去访问权限。'
                    : undefined
                }
              />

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
    </ModalLayer>
  );
}
