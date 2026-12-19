import { guardianStatus } from '../../server/status';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Compass,
  Copy,
  Download,
  EyeOff,
  FolderOpen,
  Globe,
  KeyRound,
  Loader2,
  Monitor,
  Moon,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  Sun,
  Upload,
  X,
} from 'lucide-react';
import type {
  DesktopRuntimeStatus,
  HealthLevel,
  KeyRecoveryState,
  LlmTestResult,
  PolicyConfig,
  PublicLlmConfig,
  RuntimeHealthStatus,
  SaveLlmConfigInput,
  VerifiedServerSnapshot,
} from '../types';
import { formatFingerprint } from '../engine/crypto';
import {
  evaluatePolicy,
  parseAgentLockConfig,
  serializeAgentLockConfig,
  serializeMcpConfigPayload,
} from '../engine/policy';
import {
  buildExtensionSetupPrompt,
  buildManualCommands,
  buildRecoveryHandoverGuide,
  buildServerDeployCommands,
  buildServerDeployPrompt,
  buildServerUpdatePrompt,
} from '../engine/setupGuides';
import { evaluateServerCompatibility } from '../engine/version';
import { GuardianBrainSetup } from './GuardianBrainSetup';

interface SettingsDrawerProps {
  open: boolean;
  initialConnectStep?: 1 | 2 | 3;
  initialSubTab?: 'connect' | 'advanced' | 'prefs';
  theme: 'day' | 'night';
  runtime: DesktopRuntimeStatus;
  snapshot: VerifiedServerSnapshot;
  onClose: () => void;
  onToggleTheme: (next: 'day' | 'night') => void;
  onConnectLocal: () => Promise<void>;
  onPairRemote: (url: string, code: string) => Promise<void>;
  onUpdateConfig: (next: PolicyConfig, auditTitle: string, auditDetail: string) => Promise<void>;
  onOpenExtensionFolder: () => Promise<void>;
  onCopyText: (text: string) => Promise<void>;
  onToggleLaunchOnBoot: (enabled: boolean) => Promise<void>;
  onTogglePrivacyMode: (enabled: boolean) => Promise<void>;
  onLoadLlmConfig: () => Promise<PublicLlmConfig | null>;
  onSaveLlmConfig: (input: SaveLlmConfigInput) => Promise<PublicLlmConfig>;
  onTestLlmConnection: (draft?: { baseUrl?: string; apiKey?: string; model?: string }) => Promise<LlmTestResult>;
  onGetBridgeToken: () => Promise<string>;
  onCopyBridgeToken: () => Promise<{ ok: boolean; tokenPreview: string }>;
  onGetHealthStatus: () => Promise<RuntimeHealthStatus>;
  onRestartWatcher: () => Promise<RuntimeHealthStatus>;
  onRefreshState: () => Promise<void>;
  onRestartOnboarding: () => void;
  onResetLocalState: () => Promise<void>;
  onRecoveryAction: (
    action: 'challenge' | 'inspect' | 'confirm' | 'veto' | 'cancel',
    payload?: unknown,
  ) => Promise<void>;
}

function maskTokenPreview(token: string): string {
  const clean = token.trim();
  if (!clean) return '尚未生成';
  if (clean.length <= 10) return '••••••••';
  return `${clean.slice(0, 6)}••••${clean.slice(-4)}`;
}

function levelClass(level: HealthLevel): string {
  if (level === 'ok') return 'is-ok';
  if (level === 'error') return 'is-error';
  return 'is-warn';
}

export function SettingsDrawer({
  open,
  initialConnectStep,
  initialSubTab,
  theme,
  runtime,
  snapshot,
  onClose,
  onToggleTheme,
  onConnectLocal,
  onPairRemote,
  onUpdateConfig,
  onOpenExtensionFolder,
  onCopyText,
  onToggleLaunchOnBoot,
  onTogglePrivacyMode,
  onLoadLlmConfig,
  onSaveLlmConfig,
  onTestLlmConnection,
  onGetBridgeToken,
  onCopyBridgeToken,
  onGetHealthStatus,
  onRestartWatcher,
  onRefreshState,
  onRestartOnboarding,
  onResetLocalState,
  onRecoveryAction,
}: SettingsDrawerProps) {
  const [subTab, setSubTab] = useState<'connect' | 'advanced' | 'prefs'>('connect');
  const [activeConnectStep, setActiveConnectStep] = useState<1 | 2 | 3 | null>(1);
  const [brainTrackToggleCount, setBrainTrackToggleCount] = useState(0);
  const step1Ref = useRef<HTMLDivElement>(null);
  const step2Ref = useRef<HTMLDivElement>(null);
  const [showDeployGuide, setShowDeployGuide] = useState(false);
  const [deployTab, setDeployTab] = useState<'prompt' | 'cmd'>('prompt');

  const [remoteUrl, setRemoteUrl] = useState(
    runtime.connectionMode === 'remote' ? runtime.serverUrl : 'http://',
  );
  const [pairCode, setPairCode] = useState('');
  const [connBusy, setConnBusy] = useState(false);
  const [connMsg, setConnMsg] = useState('');
  const [copiedKey, setCopiedKey] = useState('');
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const [confirmReset, setConfirmReset] = useState(false);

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

  // Runtime self-check & bridge token state
  const [health, setHealth] = useState<RuntimeHealthStatus | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);
  const [restartingWatcher, setRestartingWatcher] = useState(false);
  const [bridgeTokenPreview, setBridgeTokenPreview] = useState('');

  // Rule probe tester
  const [probeProc, setProbeProc] = useState('');
  const [probeUrl, setProbeUrl] = useState('');
  const [probeSubFrame, setProbeSubFrame] = useState(false);
  const [exportFormat, setExportFormat] = useState<'config' | 'mcp'>('config');

  // 72h recovery
  const [pkgInput, setPkgInput] = useState('');
  const [tailInput, setTailInput] = useState('');
  const [vetoTokenInput, setVetoTokenInput] = useState('');
  const [recoveryErr, setRecoveryErr] = useState('');
  const [importErr, setImportErr] = useState('');

  const serverCompat = evaluateServerCompatibility(snapshot);
  const isOutdatedServer = serverCompat.isLegacyIncompatible;
  const serverNeedsUpgrade = Boolean(runtime.serverOnline && serverCompat.needsUpgrade);
  const guardian = guardianStatus(snapshot.agentBrain, runtime, isOutdatedServer);
  const { llmReady, online: brainOnline } = guardian;

  const refreshHealth = useCallback(async () => {
    setHealthLoading(true);
    try {
      const next = await onGetHealthStatus();
      setHealth(next);
    } catch {
      // fallback derived from runtime & snapshot
    } finally {
      setHealthLoading(false);
    }
  }, [onGetHealthStatus]);

  // Auto-select tab, progressive step, and refresh health + bridge token preview on open
  useEffect(() => {
    if (!open) {
      setBrainTrackToggleCount(0);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      setCopiedKey('');
      return;
    }
    setBrainTrackToggleCount(0);
    setSubTab(initialSubTab || 'connect');
    setRemoteUrl(runtime.connectionMode === 'remote' ? runtime.serverUrl : 'http://');
    setImportErr('');
    setRecoveryErr('');
    const isLocalGuardian = Boolean(snapshot.agentBrain?.localGuardian);
    if (initialConnectStep && !(isLocalGuardian && initialConnectStep === 2)) {
      setActiveConnectStep(initialConnectStep);
    } else if (!runtime.serverOnline || serverNeedsUpgrade) {
      setActiveConnectStep(1);
    } else if (!isLocalGuardian && !brainOnline) {
      setActiveConnectStep(2);
    } else if (runtime.isDesktop && !runtime.extensionConnected) {
      setActiveConnectStep(3);
    } else {
      setActiveConnectStep(isLocalGuardian ? 1 : 2);
    }
    void refreshHealth();
    if (runtime.isDesktop) {
      void onGetBridgeToken()
        .then((tok) => setBridgeTokenPreview(maskTokenPreview(tok)))
        .catch(() => setBridgeTokenPreview(''));
    }
  }, [open, initialConnectStep, initialSubTab]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const now = new Date();
  const nowMs = now.getTime();
  const probeEval = useMemo(() => {
    if (!probeProc.trim()) return null;
    const evalNow = new Date();
    const evalNowMs = evalNow.getTime();
    return evaluatePolicy(snapshot.policy, {
      processName: probeProc,
      url: probeUrl || undefined,
      isSubFrame: probeSubFrame,
      minuteOfDay: evalNow.getHours() * 60 + evalNow.getMinutes(),
      dayOfWeek: evalNow.getDay(),
      nowMs: evalNowMs,
      emergencyActive:
        snapshot.emergency.releaseEndsAt > evalNowMs &&
        (snapshot.emergency.phase === 'approved' || snapshot.emergency.phase === 'auto_released'),
      legacyUnlocked: Boolean(snapshot.legacyUnlocked && (snapshot.legacyUnlockUntil || 0) > evalNowMs),
      activeGrant: snapshot.activeGrant,
      bonusGrant: snapshot.bonusGrant || null,
      tempGrants: snapshot.tempGrants || [],
      policyDigest: snapshot.signedPolicy.digest,
      curfewPass: Boolean(snapshot.curfewPassActive && (snapshot.curfewPassUntil || 0) > evalNowMs),
      offline: runtime.isDesktop && !runtime.serverOnline,
    });
  }, [snapshot, probeProc, probeUrl, probeSubFrame, runtime.isDesktop, runtime.serverOnline, Math.floor(nowMs / 30_000)]);

  const exportText = useMemo(
    () =>
      exportFormat === 'config'
        ? serializeAgentLockConfig(snapshot.policy)
        : serializeMcpConfigPayload(snapshot.policy),
    [snapshot.policy, exportFormat],
  );

  if (!open) return null;

  const recovery: KeyRecoveryState = snapshot.recovery;
  const isRemote = runtime.connectionMode === 'remote';
  const authorityMode = snapshot.authorityMode || runtime.authorityMode || 'server';
  const guardianDisplayName =
    snapshot.agentName && snapshot.agentName !== 'Personal Agent'
      ? snapshot.agentName
      : llmReady
        ? 'Vigil 助手'
        : 'Personal Agent';

  const guideCtx = {
    serverUrl: runtime.serverUrl || 'http://127.0.0.1:47820',
    adminToken: runtime.localAdminToken,
    isLocal: !isRemote,
  };
  const manualCmds = buildManualCommands(guideCtx);
  const deployCmds = buildServerDeployCommands();
  const recoveryGuide = recovery.challenge ? buildRecoveryHandoverGuide(recovery.challenge) : null;

  const flashCopied = (key: string) => {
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

  const markCopied = async (key: string, text: string) => {
    await onCopyText(text);
    flashCopied(key);
  };

  const handleCopyBridgeToken = async (key: string) => {
    const res = await onCopyBridgeToken();
    if (!mountedRef.current) return;
    if (res.ok) {
      if (res.tokenPreview) setBridgeTokenPreview(res.tokenPreview);
      flashCopied(key);
    }
  };

  const handleRestartWatcher = async () => {
    setRestartingWatcher(true);
    try {
      const next = await onRestartWatcher();
      setHealth(next);
      await onRefreshState();
    } finally {
      setRestartingWatcher(false);
    }
  };

  // Derive 4-item runtime health view (prefers live IPC health, falls back gracefully to runtime/snapshot)
  const watcherCheck = health?.watcher ?? {
    status: (runtime.isDesktop ? (runtime.watcherReady ? 'ok' : 'error') : 'warn') as HealthLevel,
    label: runtime.isDesktop ? (runtime.watcherReady ? '运行中' : '未就绪') : '仅桌面端',
    detail: runtime.isDesktop ? 'Win32 前台窗口监听' : '浏览器预览模式',
    alive: runtime.watcherReady,
    canRestart: runtime.isDesktop,
    binaryExists: runtime.watcherReady,
  };
  const serverCheck = health?.server ?? {
    status: (!runtime.signatureValid || !runtime.serverOnline
      ? 'error'
      : serverNeedsUpgrade
        ? 'warn'
        : 'ok') as HealthLevel,
    label: !runtime.signatureValid
      ? '验签异常'
      : serverNeedsUpgrade
        ? serverCompat.badgeLabel || '需升级'
        : runtime.serverOnline
          ? '在线 · 验签正常'
          : '离线',
    detail: runtime.serverUrl,
    online: runtime.serverOnline,
    signatureValid: runtime.signatureValid,
    connectionMode: runtime.connectionMode,
    serverUrl: runtime.serverUrl,
  };
  const guardianCheck = {
    status: (brainOnline ? 'ok' : 'warn') as HealthLevel,
    label: guardian.label,
    detail: guardianDisplayName,
    online: brainOnline,
  };
  const extensionCheck = health?.extension ?? {
    status: (runtime.extensionConnected ? 'ok' : 'warn') as HealthLevel,
    label: runtime.extensionConnected ? '已连接' : '未连接',
    detail: '127.0.0.1:47821',
    connected: runtime.extensionConnected,
    lastSeenAt: 0,
    bridgePort: 47821,
  };

  const step1Done = serverCheck.online && serverCheck.signatureValid && !isOutdatedServer;
  const step2Done = guardianCheck.online;
  const step3Done = !runtime.isDesktop || extensionCheck.connected;

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside
        className="settings-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="设置与连接管理"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="drawer-header">
          <h2 style={{ margin: 0, fontSize: 17 }}>设置与工具</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭设置">
            <X size={16} />
          </button>
        </div>

        <div className="drawer-tabs" role="tablist" aria-label="设置分类">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'connect'}
            className={`pill-choice ${subTab === 'connect' ? 'active' : ''}`}
            onClick={() => setSubTab('connect')}
          >
            连接与守护
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'advanced'}
            className={`pill-choice ${subTab === 'advanced' ? 'active' : ''}`}
            onClick={() => setSubTab('advanced')}
          >
            安全与高级
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'prefs'}
            className={`pill-choice ${subTab === 'prefs' ? 'active' : ''}`}
            onClick={() => setSubTab('prefs')}
          >
            系统偏好
          </button>
        </div>

        <div className="drawer-body">
          {subTab === 'connect' && (
            <div className="step-accordion-list">
              {/* P2.2: Compact 4-Item Runtime Health Self-Check Bar */}
              <section className="health-check-panel" aria-label="运行态自检">
                <div className="health-check-head">
                  <span>运行态自检</span>
                  <button
                    type="button"
                    className="health-refresh-btn"
                    disabled={healthLoading}
                    onClick={() => void refreshHealth()}
                    title="重新自检"
                  >
                    <RefreshCw size={12} className={healthLoading ? 'spin' : ''} />
                    {healthLoading ? '检查中' : '刷新'}
                  </button>
                </div>

                <div className="health-check-grid">
                  {/* 1. Native Watcher */}
                  <div className={`health-tile ${levelClass(watcherCheck.status)}`}>
                    <div className="health-tile-top">
                      <span className="health-tile-name">
                        <Monitor size={12} />
                        原生监听助手
                      </span>
                      <span className="health-tile-dot" />
                    </div>
                    <div className="health-tile-bottom">
                      <span className="health-tile-val" title={watcherCheck.detail || watcherCheck.label}>
                        {watcherCheck.label}
                      </span>
                      {runtime.isDesktop && (
                        <button
                          type="button"
                          className="health-tile-act"
                          disabled={restartingWatcher}
                          onClick={() => void handleRestartWatcher()}
                          title="重启原生窗口监听助手"
                        >
                          {restartingWatcher ? <Loader2 size={11} className="spin" /> : <RotateCcw size={11} />}
                          重启
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 2. Server & Signature */}
                  <div className={`health-tile ${levelClass(serverCheck.status)}`}>
                    <div className="health-tile-top">
                      <span className="health-tile-name">
                        <Server size={12} />
                        服务端与签名
                      </span>
                      <span className="health-tile-dot" />
                    </div>
                    <div className="health-tile-bottom">
                      <span className="health-tile-val" title={serverCheck.detail || serverCheck.label}>
                        {serverCheck.label}
                      </span>
                      <button
                        type="button"
                        className="health-tile-act"
                        onClick={() => {
                          setActiveConnectStep(1);
                          setBrainTrackToggleCount(0);
                          window.requestAnimationFrame(() => {
                            step1Ref.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                          });
                        }}
                      >
                        配置
                      </button>
                    </div>
                  </div>

                  {/* 3. Guardian Brain */}
                  {!snapshot.agentBrain?.localGuardian && <div className={`health-tile ${levelClass(guardianCheck.status)}`}>
                    <div className="health-tile-top">
                      <span className="health-tile-name">
                        <Bot size={12} />
                        家长大脑
                      </span>
                      <span className="health-tile-dot" />
                    </div>
                    <div className="health-tile-bottom">
                      <span className="health-tile-val" title={guardianCheck.detail || guardianCheck.label}>
                        {guardianCheck.label}
                      </span>
                      <button
                        type="button"
                        className="health-tile-act"
                        onClick={() => {
                          setActiveConnectStep(2);
                          setBrainTrackToggleCount((c) => c + 1);
                          window.requestAnimationFrame(() => {
                            step2Ref.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                          });
                        }}
                      >
                        {runtime.isDesktop ? '切换' : '查看'}
                      </button>
                    </div>
                  </div>}

                  {/* 4. Browser Extension + Bridge Token Copy */}
                  <div className={`health-tile ${levelClass(extensionCheck.status)}`}>
                    <div className="health-tile-top">
                      <span className="health-tile-name">
                        <Globe size={12} />
                        浏览器扩展
                      </span>
                      <span className="health-tile-dot" />
                    </div>
                    <div className="health-tile-bottom">
                      <span className="health-tile-val" title={extensionCheck.detail || extensionCheck.label}>
                        {extensionCheck.label}
                      </span>
                      {runtime.isDesktop ? (
                        <button
                          type="button"
                          className="health-tile-act"
                          onClick={() => void handleCopyBridgeToken('hc-bridge-tok')}
                          title="复制 Bridge Token 粘贴到扩展弹窗"
                        >
                          {copiedKey === 'hc-bridge-tok' ? <Check size={11} /> : <Copy size={11} />}
                          {copiedKey === 'hc-bridge-tok' ? '已复制' : 'Token'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="health-tile-act"
                          onClick={() => setActiveConnectStep(3)}
                        >
                          详情
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </section>

              {/* STEP 1: VIGIL SERVER */}
              <div ref={step1Ref} className={`step-accordion-item ${activeConnectStep === 1 ? 'is-open' : ''}`}>
                <button
                  type="button"
                  className="step-accordion-head"
                  aria-expanded={activeConnectStep === 1}
                  onClick={() => {
                    setActiveConnectStep((current) => current === 1 ? null : 1);
                    setBrainTrackToggleCount(0);
                  }}
                >
                  <div className="step-accordion-left">
                    <span
                      className={`step-num-badge ${
                        step1Done ? 'is-done' : activeConnectStep === 1 ? 'is-active' : ''
                      }`}
                    >
                      {step1Done ? <Check size={12} /> : '1'}
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 13.5 }}>守护服务端</div>
                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {isRemote ? '远程' : '本机'} · {runtime.serverUrl}
                      </div>
                    </div>
                  </div>
                  {activeConnectStep === 1 ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                </button>

                {activeConnectStep === 1 && (
                  <div className="step-accordion-body">
                    {serverNeedsUpgrade && (
                      <div className="soft-banner tone-amber" style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div>{serverCompat.summary || '当前服务端版本较旧，请升级服务端并重启 PA Bridge。'}</div>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          <button
                            className="btn btn-sm"
                            onClick={() =>
                              void markCopied(
                                'sd-upd-prompt',
                                buildServerUpdatePrompt(runtime.serverUrl, serverCompat),
                              )
                            }
                          >
                            {copiedKey === 'sd-upd-prompt' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                            {copiedKey === 'sd-upd-prompt' ? '已复制升级指令' : '复制 Agent 升级指令'}
                          </button>
                          <button
                            className="btn btn-sm"
                            onClick={() => void markCopied('sd-upd-cmd', manualCmds.updateServerCmd)}
                          >
                            {copiedKey === 'sd-upd-cmd' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                            {copiedKey === 'sd-upd-cmd' ? '已复制命令' : '复制升级命令'}
                          </button>
                        </div>
                      </div>
                    )}

                    <input
                      className="text-input mono"
                      style={{ height: 34, fontSize: 12.5 }}
                      aria-label="远程服务器地址"
                      placeholder="远程服务器地址，例如 http://192.168.1.10:47820"
                      value={remoteUrl}
                      onChange={(e) => setRemoteUrl(e.target.value)}
                    />
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        className="text-input mono"
                        style={{ height: 34, fontSize: 12.5 }}
                        aria-label="6 位配对码"
                        placeholder="6 位配对码"
                        value={pairCode}
                        onChange={(e) => setPairCode(e.target.value.toUpperCase())}
                      />
                      <button
                        className="btn btn-primary btn-sm"
                        disabled={connBusy}
                        onClick={async () => {
                          setConnBusy(true);
                          setConnMsg('');
                          try {
                            await onPairRemote(remoteUrl, pairCode);
                            await refreshHealth();
                            setConnMsg('已切换到远程服务器');
                          } catch (err) {
                            setConnMsg(err instanceof Error ? err.message : '连接失败');
                          } finally {
                            setConnBusy(false);
                          }
                        }}
                      >
                        配对远程
                      </button>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                      {isRemote && (
                        <button
                          className="btn btn-sm"
                          disabled={connBusy}
                          onClick={async () => {
                            setConnBusy(true);
                            setConnMsg('');
                            try {
                              await onConnectLocal();
                              await refreshHealth();
                              setConnMsg('已切回本机守护服务端');
                            } catch (err) {
                              setConnMsg(err instanceof Error ? err.message : '切回本机服务失败');
                            } finally {
                              setConnBusy(false);
                            }
                          }}
                        >
                          切回本机服务
                        </button>
                      )}
                      <button
                        type="button"
                        className="text-link"
                        aria-expanded={showDeployGuide}
                        onClick={() => setShowDeployGuide((v) => !v)}
                      >
                        {showDeployGuide ? '收起部署指引' : '还未部署个人服务器？查看部署方法'}
                      </button>
                    </div>

                    {showDeployGuide && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4 }}>
                        <div className="guide-tab-row">
                          <button
                            type="button"
                            className={`pill-choice sm ${deployTab === 'prompt' ? 'active' : ''}`}
                            onClick={() => setDeployTab('prompt')}
                          >
                            部署提示词
                          </button>
                          <button
                            type="button"
                            className={`pill-choice sm ${deployTab === 'cmd' ? 'active' : ''}`}
                            onClick={() => setDeployTab('cmd')}
                          >
                            Docker / Node 命令
                          </button>
                        </div>
                        {deployTab === 'prompt' ? (
                          <>
                            <pre className="code-block" style={{ maxHeight: 120, whiteSpace: 'pre-wrap' }}>
                              {buildServerDeployPrompt()}
                            </pre>
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ alignSelf: 'flex-start' }}
                              onClick={() => void markCopied('sd-srv-prompt', buildServerDeployPrompt())}
                            >
                              {copiedKey === 'sd-srv-prompt' ? '已复制提示词' : '复制部署提示词'}
                            </button>
                          </>
                        ) : (
                          <>
                            <pre className="code-block" style={{ whiteSpace: 'pre-wrap' }}>
                              {`# Docker Compose（推荐）：\n${deployCmds.dockerCmd}\n\n# Node.js 20+ (Bash)：\n${deployCmds.nodeCmd}\n\n# Node.js 20+ (Windows PowerShell)：\n${deployCmds.nodeCmdPs}`}
                            </pre>
                            <div style={{ fontSize: 11.5, color: 'var(--ink-tertiary)', lineHeight: 1.5 }}>
                              提示：Docker 默认开启 <code>VIGIL_QUIET_TOKENS=1</code>，日志会隐藏 Admin Token；接入 PA 时请从 <code>./vigil-server-data/state.json</code> 读取。
                            </div>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                onClick={() => void markCopied('sd-srv-cmd-prompt', buildServerDeployPrompt())}
                              >
                                {copiedKey === 'sd-srv-cmd-prompt' ? '已复制提示词' : '复制给 Agent 的提示词'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void markCopied('sd-srv-docker', deployCmds.dockerCmd)}
                              >
                                {copiedKey === 'sd-srv-docker' ? '已复制 Docker 命令' : '复制 Docker 命令'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void markCopied('sd-srv-cmd', deployCmds.nodeCmd)}
                              >
                                {copiedKey === 'sd-srv-cmd' ? '已复制 Bash 命令' : '复制 Node (Bash)'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void markCopied('sd-srv-cmd-ps', deployCmds.nodeCmdPs)}
                              >
                                {copiedKey === 'sd-srv-cmd-ps' ? '已复制 PS 命令' : '复制 Node (PS)'}
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    )}

                    {connMsg && (
                      <div style={{ fontSize: 12, color: 'var(--accent)' }}>{connMsg}</div>
                    )}
                  </div>
                )}
              </div>

              {/* STEP 2: DUAL-TRACK DIGITAL PARENT (REUSED COMPONENT) */}
              {!snapshot.agentBrain?.localGuardian && <div ref={step2Ref} className={`step-accordion-item ${activeConnectStep === 2 ? 'is-open' : ''}`}>
                <button
                  type="button"
                  className="step-accordion-head"
                  aria-expanded={activeConnectStep === 2}
                  onClick={() => setActiveConnectStep((current) => current === 2 ? null : 2)}
                >
                  <div className="step-accordion-left">
                    <span
                      className={`step-num-badge ${
                        step2Done ? 'is-done' : activeConnectStep === 2 ? 'is-active' : ''
                      }`}
                    >
                      {step2Done ? <Check size={12} /> : '2'}
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 13.5 }}>数字家长（内置 LLM / PA）</div>
                      <div style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                        {brainOnline ? `当前：${guardianDisplayName}` : runtime.isDesktop ? '支持 API Key 直连或接入自有 PA' : guardian.label}
                      </div>
                    </div>
                  </div>
                  {activeConnectStep === 2 ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                </button>

                {activeConnectStep === 2 && (
                  <div className="step-accordion-body">
                    <GuardianBrainSetup
                      runtime={runtime}
                      snapshot={snapshot}
                      compact
                      toggleTrackSignal={brainTrackToggleCount}
                      onLoadLlmConfig={onLoadLlmConfig}
                      onSaveLlmConfig={onSaveLlmConfig}
                      onTestLlmConnection={onTestLlmConnection}
                      onCopyText={onCopyText}
                      onSaved={refreshHealth}
                    />
                  </div>
                )}
              </div>}

              {/* STEP 3: BROWSER EXTENSION & BRIDGE TOKEN */}
              <div className={`step-accordion-item ${activeConnectStep === 3 ? 'is-open' : ''}`}>
                <button
                  type="button"
                  className="step-accordion-head"
                  aria-expanded={activeConnectStep === 3}
                  onClick={() => {
                    setActiveConnectStep((current) => current === 3 ? null : 3);
                    setBrainTrackToggleCount(0);
                  }}
                >
                  <div className="step-accordion-left">
                    <span
                      className={`step-num-badge ${
                        step3Done ? 'is-done' : activeConnectStep === 3 ? 'is-active' : ''
                      }`}
                    >
                      {step3Done ? <Check size={12} /> : '3'}
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 13.5 }}>浏览器扩展与桥接令牌</div>
                      <div style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                        扩展目录与本地桥接 Bridge Token
                      </div>
                    </div>
                  </div>
                  {activeConnectStep === 3 ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                </button>

                {activeConnectStep === 3 && (
                  <div className="step-accordion-body">
                    {runtime.isDesktop && (
                      <div className="bridge-token-box">
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 5 }}>
                            <KeyRound size={12} style={{ color: 'var(--accent)' }} />
                            Bridge Token（粘贴到扩展弹窗）
                          </div>
                          <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-tertiary)', marginTop: 2 }}>
                            {bridgeTokenPreview || (runtime.hasBridgeToken ? '已加密生成（••••）' : '未就绪')}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => void handleCopyBridgeToken('sd-bridge-tok')}
                        >
                          {copiedKey === 'sd-bridge-tok' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                          {copiedKey === 'sd-bridge-tok' ? '已复制 ✓' : '复制 Token'}
                        </button>
                      </div>
                    )}

                    <ol className="mini-steps" style={{ margin: '2px 0' }}>
                      <li>打开 <code>chrome://extensions</code> 或 <code>edge://extensions</code>，开启「开发者模式」。</li>
                      <li>点击「加载已解压的扩展程序」，选择下方扩展目录。</li>
                      <li>点击扩展图标，粘贴上方 <strong>Bridge Token</strong> 并点击「保存」完成连接。</li>
                    </ol>
                    <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-tertiary)', wordBreak: 'break-all' }}>
                      扩展目录：{runtime.extensionPath}
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() =>
                          void markCopied(
                            'ext-prompt',
                            buildExtensionSetupPrompt(runtime.extensionPath, Boolean(runtime.hasBridgeToken)),
                          )
                        }
                      >
                        {copiedKey === 'ext-prompt' ? <CheckCircle2 size={13} /> : <Bot size={13} />}
                        {copiedKey === 'ext-prompt' ? '已复制提示词 ✓' : '复制给 Agent 的提示词'}
                      </button>
                      {runtime.isDesktop && (
                        <button className="btn btn-sm" onClick={() => void onOpenExtensionFolder()}>
                          <FolderOpen size={13} />
                          打开扩展目录
                        </button>
                      )}
                      <button
                        className="btn btn-sm"
                        onClick={() => void markCopied('ext', runtime.extensionPath)}
                      >
                        {copiedKey === 'ext' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                        {copiedKey === 'ext' ? '已复制' : '复制路径'}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {!snapshot.agentBrain?.localGuardian && (
                <button className="btn" onClick={onRestartOnboarding}>
                  <Compass size={15} />
                  重新打开完整引导向导
                </button>
              )}
            </div>
          )}

          {subTab === 'advanced' && (
            <div className="drawer-stack">
              <div className="drawer-section">
                <div className="drawer-section-title">
                  <ShieldCheck size={15} />
                  <span>签名权威与兼容导出</span>
                  <span className={`chip ${runtime.signatureValid ? 'chip-emerald' : 'chip-crimson'}`}>
                    {runtime.signatureValid ? 'ECDSA P-256 正常' : '验签异常'}
                  </span>
                </div>
                <div className="drawer-kv">
                  <span>签名权威模式</span>
                  <span className={`chip ${authorityMode === 'external_pa' ? 'chip-emerald' : ''}`}>
                    {authorityMode === 'external_pa' ? 'PA 独立私钥 · 中继零权威' : '服务端托管签名'}
                  </span>
                </div>
                {runtime.isDesktop && (
                  <div className="drawer-kv">
                    <span>本地信任库保护</span>
                    <span className={`chip ${runtime.dpapiProtected ? 'chip-emerald' : ''}`}>
                      {runtime.dpapiProtected ? 'DPAPI 已加密 ✓' : '本地文件'}
                    </span>
                  </div>
                )}
                <div className="mono" style={{ fontSize: 11, color: 'var(--ink-secondary)', wordBreak: 'break-all' }}>
                  权威公钥指纹：{formatFingerprint(snapshot.serverFingerprint)}
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      className={`pill-choice sm ${exportFormat === 'config' ? 'active' : ''}`}
                      onClick={() => setExportFormat('config')}
                    >
                      config.txt
                    </button>
                    <button
                      className={`pill-choice sm ${exportFormat === 'mcp' ? 'active' : ''}`}
                      onClick={() => setExportFormat('mcp')}
                    >
                      MCP JSON
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button className="btn btn-sm" onClick={() => void markCopied('cfg', exportText)}>
                      {copiedKey === 'cfg' ? '已复制' : '复制'}
                    </button>
                    <button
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
                      导出
                    </button>
                    {!isRemote &&
                      !snapshot.agentBrain?.localGuardian &&
                      runtime.authorityMode !== 'external_pa' &&
                      !snapshot.serverCapabilities?.includes('client-policy-readonly') && (
                      <label className="btn btn-sm" style={{ cursor: 'pointer' }}>
                        <Upload size={13} />
                        导入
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
                </div>
                {importErr && <div style={{ fontSize: 12, color: 'var(--crimson)', marginTop: 6 }}>{importErr}</div>}
                <pre className="code-block" style={{ maxHeight: 150, marginTop: 8 }}>
                  {exportText}
                </pre>
              </div>

              <div className="drawer-section">
                <div className="drawer-section-title">
                  <span>规则即时试测</span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <input
                    className="text-input mono"
                    style={{ height: 34, fontSize: 12 }}
                    aria-label="试测进程名"
                    value={probeProc}
                    onChange={(e) => setProbeProc(e.target.value)}
                    placeholder="进程名，如 steam"
                  />
                  <input
                    className="text-input mono"
                    style={{ height: 34, fontSize: 12 }}
                    aria-label="试测网址"
                    value={probeUrl}
                    onChange={(e) => setProbeUrl(e.target.value)}
                    placeholder="可选网址，如 https://..."
                  />
                </div>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ink-secondary)' }}>
                  <input
                    type="checkbox"
                    checked={probeSubFrame}
                    onChange={(e) => setProbeSubFrame(e.target.checked)}
                  />
                  作为页面内嵌子框架（sub_frame）
                </label>
                {probeEval && (
                  <div className="probe-result-mini">
                    <span className={`chip ${probeEval.verdict === 'ALLOW' ? 'chip-emerald' : 'chip-vermilion'}`}>
                      {probeEval.verdict}
                    </span>
                    <span style={{ fontSize: 12.5 }}>{probeEval.headline}</span>
                  </div>
                )}
              </div>

              <div className="drawer-section">
                <div className="drawer-section-title">
                  <KeyRound size={15} />
                  <span>72 小时密钥接续</span>
                  <span className="chip">{recovery.step}</span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
                  仅在使用 PA 独立私钥权威模式且需要更换密钥时使用：提交新密钥接续包后进入 72 小时冷静期，期间原密钥可随时否决。
                </div>
                {recovery.step === 'idle' || recovery.step === 'vetoed' ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {recoveryErr && <div style={{ fontSize: 12, color: 'var(--crimson)' }}>{recoveryErr}</div>}
                    <button
                      className="btn btn-sm"
                      style={{ alignSelf: 'flex-start' }}
                      onClick={async () => {
                        try {
                          setRecoveryErr('');
                          await onRecoveryAction('challenge');
                        } catch (err) {
                          setRecoveryErr(err instanceof Error ? err.message : '生成挑战码失败');
                        }
                      }}
                    >
                      生成本机挑战码（更换 PA 密钥）
                    </button>
                  </div>
                ) : recovery.step === 'completed' ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="soft-banner tone-emerald" style={{ fontSize: 12 }}>
                      72 小时密钥接续已完成，新权威公钥已生效。
                    </div>
                    {recoveryErr && <div style={{ fontSize: 12, color: 'var(--crimson)' }}>{recoveryErr}</div>}
                    <button
                      className="btn btn-sm"
                      style={{ alignSelf: 'flex-start' }}
                      onClick={async () => {
                        try {
                          setRecoveryErr('');
                          await onRecoveryAction('challenge');
                        } catch (err) {
                          setRecoveryErr(err instanceof Error ? err.message : '生成挑战码失败');
                        }
                      }}
                    >
                      发起新一轮密钥更换
                    </button>
                  </div>
                ) : recovery.step === 'challenge' ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="code-block" style={{ maxHeight: 54, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                      {recovery.challenge}
                    </div>
                    {recoveryGuide && (
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          className="btn btn-sm"
                          onClick={() => void markCopied('rec-cmd', recoveryGuide.command)}
                        >
                          {copiedKey === 'rec-cmd' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                          {copiedKey === 'rec-cmd' ? '已复制命令' : '复制 PA 签名命令'}
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={() => void markCopied('rec-prompt', recoveryGuide.prompt)}
                        >
                          {copiedKey === 'rec-prompt' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                          {copiedKey === 'rec-prompt' ? '已复制提示词' : '复制给新 PA 的提示词'}
                        </button>
                      </div>
                    )}
                    <input
                      className="text-input mono"
                      style={{ height: 32, fontSize: 11.5 }}
                      aria-label="新 PA 接续包"
                      placeholder="粘贴新 PA 返回的 handover1 接续包"
                      value={pkgInput}
                      onChange={(e) => setPkgInput(e.target.value)}
                    />
                    {recoveryErr && <div style={{ fontSize: 12, color: 'var(--crimson)' }}>{recoveryErr}</div>}
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="btn btn-primary btn-sm"
                        disabled={!pkgInput.trim()}
                        onClick={async () => {
                          try {
                            setRecoveryErr('');
                            await onRecoveryAction('inspect', { packageText: pkgInput });
                          } catch (err) {
                            setRecoveryErr(err instanceof Error ? err.message : '接续包格式或签名无效');
                          }
                        }}
                      >
                        校验接续包
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={async () => {
                          try {
                            setRecoveryErr('');
                            await onRecoveryAction('cancel');
                          } catch (err) {
                            setRecoveryErr(err instanceof Error ? err.message : '取消失败');
                          }
                        }}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                ) : recovery.step === 'review' ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>
                      新指纹：{recovery.candidateFingerprint}
                    </div>
                    <input
                      className="text-input mono"
                      style={{ height: 32, fontSize: 12 }}
                      aria-label="新指纹最后 8 位"
                      placeholder="输入上方新指纹的最后 8 位以确认"
                      value={tailInput}
                      onChange={(e) => setTailInput(e.target.value)}
                    />
                    {recoveryErr && <div style={{ fontSize: 12, color: 'var(--crimson)' }}>{recoveryErr}</div>}
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={async () => {
                        try {
                          setRecoveryErr('');
                          await onRecoveryAction('confirm', { tail: tailInput });
                        } catch (err) {
                          setRecoveryErr(err instanceof Error ? err.message : '核对失败');
                        }
                      }}
                    >
                      开启 72 小时冷静期
                    </button>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
                      冷静期中，预计接管：{new Date(recovery.unlocksAt).toLocaleString()}
                    </div>
                    <input
                      className="text-input mono"
                      style={{ height: 32, fontSize: 11.5 }}
                      aria-label="原密钥否决令牌"
                      placeholder="若由原密钥否决，请粘贴签名 veto1 令牌"
                      value={vetoTokenInput}
                      onChange={(e) => setVetoTokenInput(e.target.value)}
                    />
                    {recoveryErr && <div style={{ fontSize: 12, color: 'var(--crimson)' }}>{recoveryErr}</div>}
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="btn btn-vermilion btn-sm"
                        onClick={async () => {
                          try {
                            setRecoveryErr('');
                            await onRecoveryAction(
                              'veto',
                              vetoTokenInput.trim() ? { token: vetoTokenInput.trim() } : undefined,
                            );
                            setVetoTokenInput('');
                          } catch (err) {
                            setRecoveryErr(err instanceof Error ? err.message : '原密钥否决失败');
                          }
                        }}
                      >
                        原密钥否决
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={async () => {
                          try {
                            setRecoveryErr('');
                            await onRecoveryAction('cancel');
                          } catch (err) {
                            setRecoveryErr(err instanceof Error ? err.message : '撤回失败');
                          }
                        }}
                      >
                        撤回
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {subTab === 'prefs' && (
            <div className="drawer-stack">
              <div className="drawer-section">
                <div className="drawer-section-title">
                  <span>护眼外观</span>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    className={`pill-choice ${theme === 'day' ? 'active' : ''}`}
                    onClick={() => onToggleTheme('day')}
                  >
                    <Sun size={14} />
                    暖纸日间模式
                  </button>
                  <button
                    className={`pill-choice ${theme === 'night' ? 'active' : ''}`}
                    onClick={() => onToggleTheme('night')}
                  >
                    <Moon size={14} />
                    低蓝光夜巡模式
                  </button>
                </div>
              </div>

              {/* P1.3: Privacy Protection Mode Toggle */}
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
                    开启后会隐藏聊天、应急原因和专注任务中的网址路径及本地文件路径。
                    {runtime.isDesktop && '窗口上报仅保留进程名与顶级主机名，本机白名单匹配不受影响。'}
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
                  <RotateCcw size={15} />
                  <span>重置本机客户端状态</span>
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
                  清除本机保存的服务器配对凭据、本地服务端数据与信任库缓存，恢复到初始空白引导页。
                </div>
                {!confirmReset ? (
                  <button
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
                      className="btn btn-vermilion btn-sm"
                      onClick={async () => {
                        setConfirmReset(false);
                        await onResetLocalState();
                      }}
                    >
                      确认清空并回到初始引导
                    </button>
                    <button className="btn btn-sm" onClick={() => setConfirmReset(false)}>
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
