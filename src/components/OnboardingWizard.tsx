import { Orbit } from './Orbit';
import { BookOpenText, CodeXml, Feather, Unplug } from 'lucide-react';
import { guardianStatus } from '../../server/status';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  FileJson,
  FolderOpen,
  Globe,
  KeyRound,
  Laptop,
  Loader2,
  Monitor,
  RefreshCw,
  Server,
  Shield,
  Sparkles,
  Zap,
} from 'lucide-react';
import type {
  DesktopRuntimeStatus,
  ExternalLocalPreset,
  LlmTestResult,
  PublicLlmConfig,
  SaveLlmConfigInput,
  VerifiedServerSnapshot,
  VisibleWindowInfo,
} from '../types';
import type { InitialPolicyPayload } from '../engine/client';
import {
  AGENT_APPS,
  createDeveloperFocusPolicy,
  createFocusStudyPolicy,
  formatAppLabel,
  isValidDomainHost,
  normalizeProcessName,
} from '../engine/policy';
import {
  buildExtensionSetupPrompt,
  buildManualCommands,
  buildServerDeployCommands,
  buildServerDeployPrompt,
  buildServerUpdatePrompt,
  normalizeDomainInput,
} from '../engine/setupGuides';
import { GuardianBrainSetup } from './GuardianBrainSetup';

interface OnboardingWizardProps {
  runtime: DesktopRuntimeStatus;
  snapshot: VerifiedServerSnapshot | null;
  initialStep?: number;
  onConnectLocal: () => Promise<void>;
  onPairRemote: (url: string, code: string) => Promise<VerifiedServerSnapshot>;
  onRefreshState: () => Promise<void>;
  onListWindows: () => Promise<VisibleWindowInfo[]>;
  onOpenExtensionFolder: () => Promise<void>;
  onCopyText: (text: string) => Promise<void>;
  onCopyBridgeToken: () => Promise<{ ok: boolean; tokenPreview: string }>;
  onToggleLaunchOnBoot: (enabled: boolean) => Promise<void>;
  onLoadLlmConfig: () => Promise<PublicLlmConfig | null>;
  onSaveLlmConfig: (input: SaveLlmConfigInput) => Promise<PublicLlmConfig>;
  onTestLlmConnection: (draft?: { baseUrl?: string; apiKey?: string; model?: string }) => Promise<LlmTestResult>;
  onGetExternalPreset: () => Promise<ExternalLocalPreset>;
  onFinishExistingPolicy: () => Promise<void>;
  onCompleteOnboarding: (payload: InitialPolicyPayload) => Promise<void>;
}

type ScenarioPresetKey = 'focus_study' | 'developer_focus' | 'light_blacklist' | 'local_custom';

export function getDefaultAllowedAppsForPreset(key: ScenarioPresetKey): string[] {
  if (key === 'focus_study') return [...createFocusStudyPolicy().allowed];
  if (key === 'developer_focus') return [...createDeveloperFocusPolicy().allowed];
  return [];
}

const SCENARIO_PRESETS: Array<{
  key: Exclude<ScenarioPresetKey, 'local_custom'>;
  title: string;
  badge: string;
  desc: string;
}> = [
  {
    key: 'focus_study',
    title: '专注学习',
    badge: '白名单 · 30m',
    desc: '文档、阅读与常用 IDE 不限时，其余应用与网站共享每日 30 分钟。',
  },
  {
    key: 'developer_focus',
    title: '开发者专注',
    badge: '白名单 · Agent 0m',
    desc: '终端与编辑器不限时，可选将主流 AI 编码 Agent 进程设为每日 0 分钟独立管控。',
  },
  {
    key: 'light_blacklist',
    title: '轻量黑名单',
    badge: '仅限勾选',
    desc: '默认放行常规应用与网页，仅限制下方勾选的娱乐应用与域名。',
  },
];

const QUICK_DISTRACTION_SITES = [
  'bilibili.com',
  'douyin.com',
  'zhihu.com',
  'weibo.com',
  'youtube.com',
  'reddit.com',
  'x.com',
];

const EXCLUDED_PROCS = new Set(['explorer', 'vigil', 'electron', 'chrome', 'msedge', 'firefox', 'brave']);

export function OnboardingWizard({
  runtime,
  snapshot,
  initialStep = 1,
  onConnectLocal,
  onPairRemote,
  onRefreshState,
  onListWindows,
  onOpenExtensionFolder,
  onCopyText,
  onCopyBridgeToken,
  onToggleLaunchOnBoot,
  onLoadLlmConfig,
  onSaveLlmConfig,
  onTestLlmConnection,
  onGetExternalPreset,
  onFinishExistingPolicy,
  onCompleteOnboarding,
}: OnboardingWizardProps) {
  const [panel, setPanel] = useState(initialStep > 1);
  const [step, setStep] = useState(() => Math.min(3, Math.max(1, initialStep)));

  // Seamless engine auto-bootstrap & optional remote server switcher
  const [autoBooting, setAutoBooting] = useState(false);
  const [showRemotePanel, setShowRemotePanel] = useState(false);
  const [remoteStage, setRemoteStage] = useState<'pair' | 'deploy'>('pair');
  const [deployTab, setDeployTab] = useState<'prompt' | 'cmd'>('prompt');
  const [serverUrl, setServerUrl] = useState(
    runtime.serverUrl && runtime.connectionMode === 'remote' ? runtime.serverUrl : 'http://',
  );
  const [pairingCode, setPairingCode] = useState('');

  // Step 1: Generic scenario presets + optional external local preset + assistantDomains
  const [overrideExisting, setOverrideExisting] = useState(false);
  const [presetKey, setPresetKey] = useState<ScenarioPresetKey>('focus_study');
  const [externalPreset, setExternalPreset] = useState<ExternalLocalPreset | null>(null);
  const [externalApplied, setExternalApplied] = useState(false);
  const [showAdvancedRules, setShowAdvancedRules] = useState(false);

  const [curfewEnabled, setCurfewEnabled] = useState(false);
  const [curfewStart, setCurfewStart] = useState('23:30');
  const [curfewEnd, setCurfewEnd] = useState('06:30');
  const [dailyLimitMinutes, setDailyLimitMinutes] = useState<number | undefined>(undefined);
  const [allowedApps, setAllowedApps] = useState<string[]>(() =>
    getDefaultAllowedAppsForPreset('focus_study'),
  );
  const [customAllowedApp, setCustomAllowedApp] = useState('');
  const [allowedSites, setAllowedSites] = useState<string[]>([]);
  const [selectedApps, setSelectedApps] = useState<string[]>([]);
  const [customApp, setCustomApp] = useState('');
  const [selectedSites, setSelectedSites] = useState<string[]>([]);
  const [customSite, setCustomSite] = useState('');
  const [customSiteErr, setCustomSiteErr] = useState('');
  const [assistantDomains, setAssistantDomains] = useState<string[]>([]);
  const [customAssistantDomain, setCustomAssistantDomain] = useState('');
  const [customAssistantErr, setCustomAssistantErr] = useState('');
  const [runningWindows, setRunningWindows] = useState<VisibleWindowInfo[]>([]);

  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [copiedKey, setCopiedKey] = useState('');
  const copyTimerRef = useRef<number | null>(null);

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

  const onConnectLocalRef = useRef(onConnectLocal);
  onConnectLocalRef.current = onConnectLocal;
  const onRefreshStateRef = useRef(onRefreshState);
  onRefreshStateRef.current = onRefreshState;
  const onListWindowsRef = useRef(onListWindows);
  onListWindowsRef.current = onListWindows;
  const onGetExternalPresetRef = useRef(onGetExternalPreset);
  onGetExternalPresetRef.current = onGetExternalPreset;
  const autoBootInFlightRef = useRef(false);
  const autoBootDoneRef = useRef(false);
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

  // Auto-bootstrap bundled local server on first mount when unconfigured so users never hit a manual server step.
  // Clear autoBooting whenever runtime.paired becomes true (e.g. IPC status push arrives before invoke resolves)
  // and decouple cleanup from [runtime.paired] so StrictMode / status events never leave autoBooting stuck true.
  useEffect(() => {
    if (runtime.paired) {
      setAutoBooting(false);
      autoBootDoneRef.current = true;
      return;
    }
    if (autoBootInFlightRef.current || autoBootDoneRef.current) return;
    autoBootInFlightRef.current = true;
    setAutoBooting(true);
    setErrorMsg('');
    void onConnectLocalRef
      .current()
      .then(() => {
        autoBootDoneRef.current = true;
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : '本机守护引擎自动启动失败，请点击重试或改连个人服务器');
      })
      .finally(() => {
        autoBootInFlightRef.current = false;
        if (mountedRef.current) setAutoBooting(false);
      });
  }, [runtime.paired]);

  // Poll guardian status while on Step 2 (so external PA or built-in LLM updates appear live)
  useEffect(() => {
    if (step !== 2 || !runtime.paired) return;
    const id = window.setInterval(() => {
      void onRefreshStateRef.current();
    }, 3000);
    return () => window.clearInterval(id);
  }, [step, runtime.paired]);

  // Load visible windows & optional external local preset on Step 1
  useEffect(() => {
    if (step !== 1) return;
    let alive = true;
    void onListWindowsRef.current().then((list) => {
      if (!alive) return;
      setRunningWindows(list.filter((w) => !EXCLUDED_PROCS.has(w.process.toLowerCase())));
    });
    void onGetExternalPresetRef
      .current()
      .then((preset) => {
        if (!alive) return;
        if (preset?.available) {
          setExternalPreset(preset);
        } else {
          setExternalPreset(null);
        }
      })
      .catch(() => {
        if (alive) setExternalPreset(null);
      });
    return () => {
      alive = false;
    };
  }, [step]);

  const handleSelectScenario = (nextKey: Exclude<ScenarioPresetKey, 'local_custom'>) => {
    setPresetKey(nextKey);
    setExternalApplied(false);
    setAllowedApps(getDefaultAllowedAppsForPreset(nextKey));
    setAllowedSites([]);
    setDailyLimitMinutes(undefined);
    if (nextKey === 'developer_focus') {
      setSelectedApps([...AGENT_APPS]);
      setShowAdvancedRules(true);
    } else {
      setSelectedApps([]);
    }
  };

  function chooseMode(mode: Exclude<ScenarioPresetKey, 'local_custom'>) {
    if (presetKey !== mode) handleSelectScenario(mode);
    setShowRemotePanel(false);
    setStep(1);
    setPanel(true);
  }

  const handleApplyExternalPreset = () => {
    if (!externalPreset?.available) return;
    setPresetKey('local_custom');
    setExternalApplied(true);
    setAssistantDomains([...(externalPreset.assistantDomains || [])]);
    setAllowedSites([...(externalPreset.allowedDomains || [])]);
    setSelectedSites([...(externalPreset.blockedDomains || [])]);
    setAllowedApps(
      externalPreset.allowedApps?.length > 0
        ? [...externalPreset.allowedApps]
        : getDefaultAllowedAppsForPreset('focus_study'),
    );
    const presetApps =
      externalPreset.agentApps?.length > 0
        ? externalPreset.agentApps
        : externalPreset.blockedApps || [];
    setSelectedApps([...presetApps]);
    if (typeof externalPreset.dailyLimitMinutes === 'number') {
      setDailyLimitMinutes(externalPreset.dailyLimitMinutes);
    }
    if (externalPreset.curfew) {
      if (typeof externalPreset.curfew.enabled === 'boolean') {
        setCurfewEnabled(externalPreset.curfew.enabled);
      }
      if (externalPreset.curfew.weekdayStart) setCurfewStart(externalPreset.curfew.weekdayStart);
      if (externalPreset.curfew.end) setCurfewEnd(externalPreset.curfew.end);
    }
  };

  const handleConnectLocal = async () => {
    setErrorMsg('');
    setBusy(true);
    try {
      await onConnectLocal();
      setShowRemotePanel(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '启动本机守护失败');
    } finally {
      setBusy(false);
    }
  };

  const handlePairRemote = async () => {
    setErrorMsg('');
    if (!serverUrl.trim() || serverUrl.trim() === 'http://') {
      setErrorMsg('请先填写服务器地址，例如 http://192.168.1.10:47820');
      return;
    }
    if (!pairingCode.trim()) {
      setErrorMsg('请填写服务端打印的 6 位配对码');
      return;
    }
    setBusy(true);
    try {
      const pairedSnap = await onPairRemote(serverUrl.trim(), pairingCode.trim());
      const pairedOutdated = !pairedSnap.serverVersion && !pairedSnap.agentBrain;
      if (!pairedOutdated) {
        setShowRemotePanel(false);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '连接服务器失败');
    } finally {
      setBusy(false);
    }
  };

  const ensureServerReady = async (): Promise<boolean> => {
    if (runtime.paired) return true;
    try {
      await onConnectLocal();
      return true;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '请先启动本机守护引擎或连接个人服务器');
      return false;
    }
  };

  const buildInitialPolicyPayload = (): InitialPolicyPayload => {
    const isDevFocus = presetKey === 'developer_focus';
    const isLocalCustom = presetKey === 'local_custom';
    const isWhitelistPreset = presetKey !== 'light_blacklist';
    return {
      presetKey,
      curfew: {
        enabled: curfewEnabled,
        weekdayStart: curfewStart,
        weekendStart: curfewStart,
        end: curfewEnd,
      },
      dailyLimitMinutes,
      allowedApps: isWhitelistPreset ? allowedApps : undefined,
      replaceAllowed: isWhitelistPreset,
      allowedDomains: isLocalCustom ? allowedSites : allowedSites.length > 0 ? allowedSites : undefined,
      assistantDomains,
      includeAgentGroup: isDevFocus ? selectedApps.length > 0 : undefined,
      agentApps: isDevFocus || isLocalCustom ? selectedApps : undefined,
      blockedApps: isDevFocus ? undefined : selectedApps,
      blockedDomains: selectedSites,
    };
  };

  const handleFinishRules = async () => {
    setBusy(true);
    setErrorMsg('');
    try {
      const ready = await ensureServerReady();
      if (!ready) return;
      if (hasExistingServerPolicy && !overrideExisting) {
        await onFinishExistingPolicy();
      } else {
        await onCompleteOnboarding(buildInitialPolicyPayload());
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '保存规则失败');
    } finally {
      setBusy(false);
    }
  };

  const toggleItem = (list: string[], setList: (v: string[]) => void, item: string) => {
    setList(list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);
  };

  const isOutdatedServer = Boolean(snapshot && !snapshot.serverVersion && !snapshot.agentBrain);
  const { llmReady, paOnline, online: guardianReady } = guardianStatus(snapshot?.agentBrain, runtime, isOutdatedServer);
  const guardianDisplayName =
    snapshot?.agentName && snapshot.agentName !== 'Personal Agent'
      ? snapshot.agentName
      : llmReady
        ? 'Vigil 助手'
        : 'Personal Agent';

  const hasExistingServerPolicy = Boolean(
    snapshot &&
      snapshot.onboardingDone &&
      (snapshot.policy.appGroups.length > 0 ||
        snapshot.policy.blockedDomains.length > 0 ||
        snapshot.policy.allowedDomains.length > 0 ||
        (snapshot.policy.assistantDomains?.length ?? 0) > 0 ||
        snapshot.policy.curfew.enabled),
  );

  const guideCtx = {
    serverUrl: runtime.serverUrl || 'http://127.0.0.1:47820',
    adminToken: runtime.localAdminToken,
    isLocal: runtime.connectionMode === 'local',
  };
  const manualCmds = buildManualCommands(guideCtx);
  const deployCmds = buildServerDeployCommands();

  const suggestedControlProcs = Array.from(
    new Set([
      ...(presetKey === 'developer_focus' ? AGENT_APPS : []),
      ...runningWindows.map((w) => normalizeProcessName(w.process)).filter(Boolean),
    ]),
  ).filter((proc) => !selectedApps.includes(proc));

  return (
    <div className="onboarding-shell">
      <Orbit panel={panel} onBack={() => setPanel(false)}
        hint="选择专注模式 · 点击悬浮球收起"
        actions={[
          ['专注学习', '阅读与文档', BookOpenText, () => chooseMode('focus_study')],
          ['开发专注', '编辑器与终端', CodeXml, () => chooseMode('developer_focus')],
          ['轻量限制', '仅限制所选项', Feather, () => chooseMode('light_blacklist')],
          ['连接设置', '本机或服务器', Unplug, () => { setShowRemotePanel(true); setStep(1); setPanel(true); }],
        ]} />
      <div hidden={!panel} className="onboarding-card">
        <div className="onboarding-progress" aria-label="引导步骤">
          {[1, 2, 3].map((num) => (
            <div key={num} className={`step-dot ${step === num ? 'active' : step > num ? 'done' : ''}`}>
              <span>{step > num ? <Check size={12} /> : num}</span>
              <span className="step-dot-label">
                {num === 1 ? '选择专注规则' : num === 2 ? (snapshot?.agentBrain?.localGuardian ? '本地审批' : '配置 AI 家长') : '浏览器与自启'}
              </span>
            </div>
          ))}
        </div>

        {/* ==================== STEP 1: ZERO-FRICTION PRESET & AUTO-LOCAL ENGINE ==================== */}
        {step === 1 && (
          <div className="onboarding-body">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div className="onboarding-hero-mark">
                <Shield size={24} />
              </div>
              <div>
                <h1 className="onboarding-title" style={{ fontSize: 22 }}>
                  欢迎使用 VIGIL · 选择你的专注模式
                </h1>
                <p className="onboarding-step-sub" style={{ margin: '2px 0 0' }}>
                  {snapshot?.agentBrain?.localGuardian ? '选好预设即可开启本地独立审批。' : '零服务器开箱即用：选好预设即可立刻开启守护，或继续一步接入内置 LLM / Personal Agent。'}
                </p>
              </div>
            </div>

            {/* Subtle Auto-Boot Engine Status Bar + Optional Remote Server Switcher */}
            <div className="step-context-bar" style={{ flexWrap: 'wrap', gap: 8 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {autoBooting ? (
                  <>
                    <Loader2 size={13} className="spin" />
                    正在自动启动本机守护引擎…
                  </>
                ) : runtime.paired ? (
                  <>
                    <CheckCircle2 size={14} style={{ color: 'var(--accent)' }} />
                    {runtime.connectionMode === 'remote'
                      ? `已连接自托管服务器（${runtime.serverUrl}）`
                      : '本机守护引擎已自动就绪（零配置 · 数据纯本地）'}
                  </>
                ) : (
                  <>
                    <Laptop size={14} />
                    本机守护引擎尚未就绪
                  </>
                )}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {!runtime.paired && !autoBooting && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busy}
                    onClick={handleConnectLocal}
                  >
                    重试本机启动
                  </button>
                )}
                <button
                  type="button"
                  className="text-link"
                  aria-expanded={showRemotePanel}
                  style={{ fontSize: 12 }}
                  onClick={() => {
                    setShowRemotePanel((v) => !v);
                    setErrorMsg('');
                  }}
                >
                  <Server size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />
                  {showRemotePanel
                    ? '收起服务器设置'
                    : runtime.connectionMode === 'remote'
                      ? '切换服务端'
                      : '我有自托管个人服务器'}
                </button>
              </div>
            </div>

            {/* Collapsible Remote Server Pairing & Deployment Panel (for self-hosters) */}
            {showRemotePanel && (
              <div className="connect-option">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <div className="guide-tab-row">
                    <button
                      type="button"
                      className={`pill-choice sm ${remoteStage === 'pair' ? 'active' : ''}`}
                      onClick={() => setRemoteStage('pair')}
                    >
                      填写地址与配对码
                    </button>
                    <button
                      type="button"
                      className={`pill-choice sm ${remoteStage === 'deploy' ? 'active' : ''}`}
                      onClick={() => setRemoteStage('deploy')}
                    >
                      部署个人服务端指南
                    </button>
                  </div>
                  {runtime.connectionMode === 'remote' && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={handleConnectLocal}
                    >
                      <Laptop size={13} />
                      切回本机内置服务
                    </button>
                  )}
                </div>

                {remoteStage === 'pair' ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <label className="field-group">
                      <span className="field-label">服务器地址</span>
                      <input
                        className="text-input mono"
                        value={serverUrl}
                        onChange={(e) => setServerUrl(e.target.value)}
                        placeholder="http://your-server:47820"
                      />
                    </label>

                    <label className="field-group">
                      <span className="field-label">6 位配对码</span>
                      <input
                        className="text-input mono"
                        value={pairingCode}
                        onChange={(e) => setPairingCode(e.target.value.toUpperCase())}
                        placeholder="例如 ABC-234"
                        maxLength={10}
                      />
                    </label>

                    <button className="btn btn-primary btn-sm" disabled={busy} onClick={handlePairRemote}>
                      {busy ? '正在验证并配对…' : '验证并配对服务器'}
                    </button>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
                      在个人服务器上部署 VIGIL（零依赖 Node.js 20+ 或 Docker Compose）。启动后记住屏幕打印的访问地址和 6 位配对码：
                    </div>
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
                        手动命令
                      </button>
                    </div>

                    {deployTab === 'prompt' ? (
                      <>
                        <pre className="code-block" style={{ maxHeight: 125, whiteSpace: 'pre-wrap' }}>
                          {buildServerDeployPrompt()}
                        </pre>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => void markCopied('srv-prompt', buildServerDeployPrompt())}
                          >
                            {copiedKey === 'srv-prompt' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                            {copiedKey === 'srv-prompt' ? '已复制提示词' : '复制部署提示词'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setRemoteStage('pair')}
                          >
                            已拿到地址与配对码，去填写 →
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <div style={{ fontSize: 12, fontWeight: 600 }}>Docker Compose（推荐）：</div>
                        <pre className="code-block" style={{ whiteSpace: 'pre-wrap' }}>{deployCmds.dockerCmd}</pre>
                        <div style={{ fontSize: 12, fontWeight: 600 }}>Node.js 20+（Linux/macOS Bash）：</div>
                        <pre className="code-block" style={{ whiteSpace: 'pre-wrap' }}>{deployCmds.nodeCmd}</pre>
                        <div style={{ fontSize: 12, fontWeight: 600 }}>Node.js 20+（Windows PowerShell）：</div>
                        <pre className="code-block" style={{ whiteSpace: 'pre-wrap' }}>{deployCmds.nodeCmdPs}</pre>
                        <div style={{ fontSize: 11.5, color: 'var(--ink-tertiary)', lineHeight: 1.5 }}>
                          提示：Docker 默认开启 <code>VIGIL_QUIET_TOKENS=1</code>，日志会隐藏 Admin Token；后续接入 PA 时可从 <code>./vigil-server-data/state.json</code> 读取。
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => void markCopied('srv-cmd-prompt', buildServerDeployPrompt())}
                          >
                            {copiedKey === 'srv-cmd-prompt' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                            {copiedKey === 'srv-cmd-prompt' ? '已复制提示词' : '复制给 Agent 的部署提示词'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void markCopied('srv-docker', deployCmds.dockerCmd)}
                          >
                            {copiedKey === 'srv-docker' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                            {copiedKey === 'srv-docker' ? '已复制 Docker 命令' : '复制 Docker 命令'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void markCopied('srv-cmd', deployCmds.nodeCmd)}
                          >
                            {copiedKey === 'srv-cmd' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                            {copiedKey === 'srv-cmd' ? '已复制 Bash 命令' : '复制 Node (Bash)'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void markCopied('srv-cmd-ps', deployCmds.nodeCmdPs)}
                          >
                            {copiedKey === 'srv-cmd-ps' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                            {copiedKey === 'srv-cmd-ps' ? '已复制 PowerShell 命令' : '复制 Node (PS)'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setRemoteStage('pair')}
                          >
                            已拿到地址与配对码，去填写 →
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            {isOutdatedServer && runtime.paired && (
              <div className="soft-banner tone-amber" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div>
                  当前连接的 <code>{runtime.serverUrl}</code> 仍为旧版服务端（缺少实时中继与状态接口），请升级后点击重新检查再继续：
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void markCopied('upd-prompt', buildServerUpdatePrompt(runtime.serverUrl))}
                  >
                    {copiedKey === 'upd-prompt' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                    {copiedKey === 'upd-prompt' ? '已复制升级提示词' : '复制服务端升级提示词'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void markCopied('upd-cmd', manualCmds.updateServerCmd)}
                  >
                    {copiedKey === 'upd-cmd' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                    {copiedKey === 'upd-cmd' ? '已复制命令' : '复制升级命令'}
                  </button>
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void onRefreshState()}>
                    <RefreshCw size={13} />
                    升级后重新检查
                  </button>
                </div>
              </div>
            )}

            {hasExistingServerPolicy && !overrideExisting ? (
              <>
                <div className="setup-section" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ fontWeight: 600 }}>检测到服务端已有守护规则（{guardianDisplayName}）</div>
                  <div style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
                    · 受控应用分组：{snapshot!.policy.appGroups.length} 个（
                    {snapshot!.policy.appGroups.map((g) => g.label).join('、') || '无'}）
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
                    · 网页黑名单 {snapshot!.policy.blockedDomains.length} 项 / 允许白名单{' '}
                    {snapshot!.policy.allowedDomains.length} 项 / 助手免锁{' '}
                    {snapshot!.policy.assistantDomains?.length ?? 0} 项
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
                    · 夜间休息宵禁：
                    {snapshot!.policy.curfew.enabled
                      ? `已开启（${snapshot!.policy.curfew.weekdayStart}–${snapshot!.policy.curfew.end}）`
                      : '未开启'}
                  </div>

                  {runtime.connectionMode !== 'remote' && (
                    <button
                      type="button"
                      className="text-link"
                      style={{ marginTop: 4 }}
                      onClick={() => setOverrideExisting(true)}
                    >
                      我要清空并重新设定本机规则
                    </button>
                  )}
                </div>

                {errorMsg && <div className="soft-banner tone-crimson">{errorMsg}</div>}

                <div className="onboarding-footer">
                  <button
                    className="btn btn-ghost"
                    disabled={busy || isOutdatedServer}
                    onClick={() => setStep(2)}
                  >
                    调整 AI 家长与扩展
                    <ArrowRight size={15} />
                  </button>
                  <button
                    className="btn btn-primary"
                    disabled={busy || isOutdatedServer}
                    onClick={() => void handleFinishRules()}
                  >
                    {busy ? '正在进入…' : '沿用现有规则并进入 VIGIL'}
                    <Check size={15} />
                  </button>
                </div>
              </>
            ) : (
              <>
                {/* External Local Preset Banner (if detected via VIGIL_PRESET_FILE / VIGIL_ASSISTANT_DOMAINS) */}
                {externalPreset?.available && (
                  <div className={`local-preset-banner ${externalApplied ? 'is-applied' : ''}`}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 13 }}>
                        <FileJson size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                        <span>检测到本地自定义预设：{externalPreset.name || '本地预设'}</span>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginTop: 2 }}>
                        包含助手域名 {externalPreset.assistantDomains.length} 项 · 白名单域名{' '}
                        {externalPreset.allowedDomains.length} 项 · 管控应用{' '}
                        {externalPreset.agentApps.length || externalPreset.blockedApps.length} 项
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`btn btn-sm ${externalApplied ? '' : 'btn-primary'}`}
                      onClick={handleApplyExternalPreset}
                    >
                      <Sparkles size={13} />
                      {externalApplied ? '已加载本地自定义预设 ✓' : '加载本地自定义预设'}
                    </button>
                  </div>
                )}

                {/* Generic Scenario Presets */}
                <div className="preset-grid" role="radiogroup" aria-label="通用场景预设">
                  {SCENARIO_PRESETS.map((p) => {
                    const active = presetKey === p.key;
                    return (
                      <button
                        key={p.key}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`preset-card ${active ? 'active' : ''}`}
                        onClick={() => handleSelectScenario(p.key)}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 6 }}>
                          <strong>{p.title}</strong>
                          <span className={`chip ${active ? 'chip-emerald' : ''}`} style={{ fontSize: 10.5, padding: '2px 7px' }}>
                            {p.badge}
                          </span>
                        </div>
                        <span>{p.desc}</span>
                      </button>
                    );
                  })}
                </div>

                {/* Quick Distraction Sites */}
                <div className="setup-section">
                  <div className="setup-row-head">
                    <strong>容易分心的网站（一键勾选，可随时修改）</strong>
                    <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                      {selectedSites.length > 0 ? `已选 ${selectedSites.length} 个` : '可选'}
                    </span>
                  </div>
                  <div className="pill-wrap" style={{ marginBottom: 8 }}>
                    {selectedSites
                      .filter((s) => !QUICK_DISTRACTION_SITES.includes(s))
                      .map((site) => (
                        <button
                          key={site}
                          type="button"
                          className="pill-choice sm active"
                          onClick={() => toggleItem(selectedSites, setSelectedSites, site)}
                          title="点击移除"
                        >
                          {site} ×
                        </button>
                      ))}
                    {QUICK_DISTRACTION_SITES.map((site) => {
                      const active = selectedSites.includes(site);
                      return (
                        <button
                          key={site}
                          type="button"
                          className={`pill-choice sm ${active ? 'active' : ''}`}
                          onClick={() => toggleItem(selectedSites, setSelectedSites, site)}
                        >
                          {active ? `${site} ×` : `+ ${site}`}
                        </button>
                      );
                    })}
                  </div>
                  <form
                    style={{ display: 'flex', gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      const clean = normalizeDomainInput(customSite);
                      if (clean && clean.includes('.') && isValidDomainHost(clean)) {
                        if (!selectedSites.includes(clean)) setSelectedSites([...selectedSites, clean]);
                        setCustomSite('');
                        setCustomSiteErr('');
                      } else if (customSite.trim()) {
                        setCustomSiteErr('请输入有效域名，例如 twitch.tv 或 example.com');
                      }
                    }}
                  >
                    <input
                      className="text-input mono"
                      style={{ height: 34, fontSize: 12.5 }}
                      placeholder="添加其他域名，例如 twitch.tv"
                      value={customSite}
                      onChange={(e) => {
                        setCustomSite(e.target.value);
                        if (customSiteErr) setCustomSiteErr('');
                      }}
                    />
                    <button type="submit" className="btn btn-sm">
                      添加
                    </button>
                  </form>
                  {customSiteErr && (
                    <div style={{ fontSize: 11.5, color: 'var(--crimson)', marginTop: 4 }}>{customSiteErr}</div>
                  )}
                </div>

                {/* Curfew */}
                <div className="setup-section">
                  <div className="setup-row-head" style={{ marginBottom: curfewEnabled ? 8 : 0 }}>
                    <strong>夜间休息守护（宵禁）</strong>
                    <input
                      type="checkbox"
                      className="switch-input"
                      aria-label="开启夜间休息守护（宵禁）"
                      checked={curfewEnabled}
                      onChange={(e) => setCurfewEnabled(e.target.checked)}
                    />
                  </div>
                  {curfewEnabled && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>每晚</span>
                      <input
                        type="time"
                        aria-label="宵禁开始时间"
                        className="text-input mono"
                        style={{ width: 118, height: 34 }}
                        value={curfewStart}
                        onChange={(e) => setCurfewStart(e.target.value)}
                      />
                      <span style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>到次日</span>
                      <input
                        type="time"
                        aria-label="宵禁结束时间"
                        className="text-input mono"
                        style={{ width: 118, height: 34 }}
                        value={curfewEnd}
                        onChange={(e) => setCurfewEnd(e.target.value)}
                      />
                    </div>
                  )}
                </div>

                {/* Collapsible Advanced Rules */}
                <div>
                  <button
                    type="button"
                    className="text-link"
                    aria-expanded={showAdvancedRules}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12.5 }}
                    onClick={() => setShowAdvancedRules((v) => !v)}
                  >
                    {showAdvancedRules ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                    {showAdvancedRules
                      ? '收起精细应用与宵禁白名单设置'
                      : `展开精细设置（不限时应用 ${allowedApps.length} / 管控应用 ${selectedApps.length} / 助手域名 ${assistantDomains.length}）`}
                  </button>
                </div>

                {showAdvancedRules && (
                  <>
                    {/* Editable Whitelist Apps */}
                    {presetKey !== 'light_blacklist' && (
                      <div className="setup-section">
                        <div className="setup-row-head">
                          <strong>不限时学习 / 工具应用（可增删）</strong>
                          <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                            已选 {allowedApps.length} 个
                          </span>
                        </div>
                        <div className="pill-wrap setup-pill-scroll" style={{ marginBottom: 8 }}>
                          {allowedApps.length === 0 && (
                            <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>暂未添加不限时应用</span>
                          )}
                          {allowedApps.map((proc) => (
                            <button
                              key={proc}
                              type="button"
                              className="pill-choice sm active"
                              onClick={() => toggleItem(allowedApps, setAllowedApps, proc)}
                              title={`${proc}（点击移除）`}
                            >
                              {formatAppLabel(proc)} ×
                            </button>
                          ))}
                        </div>
                        <form
                          style={{ display: 'flex', gap: 8 }}
                          onSubmit={(e) => {
                            e.preventDefault();
                            const clean = normalizeProcessName(customAllowedApp);
                            if (clean && !allowedApps.includes(clean)) {
                              setAllowedApps([...allowedApps, clean]);
                            }
                            setCustomAllowedApp('');
                          }}
                        >
                          <input
                            className="text-input mono"
                            style={{ height: 34, fontSize: 12.5 }}
                            placeholder="添加不限时进程名，如 obsidian、pycharm64"
                            value={customAllowedApp}
                            onChange={(e) => setCustomAllowedApp(e.target.value)}
                          />
                          <button type="submit" className="btn btn-sm">
                            添加
                          </button>
                        </form>
                      </div>
                    )}

                    {/* App Control */}
                    <div className="setup-section">
                      <div className="setup-row-head">
                        <strong>
                          {presetKey === 'developer_focus'
                            ? 'AI Agent 管控分组（每日 0 分钟）'
                            : '需要重点管控的应用'}
                        </strong>
                        <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                          {selectedApps.length > 0 ? `已选 ${selectedApps.length} 个` : '暂不添加'}
                        </span>
                      </div>
                      {(selectedApps.length > 0 || suggestedControlProcs.length > 0) && (
                        <div className="pill-wrap setup-pill-scroll" style={{ marginBottom: 8 }}>
                          {selectedApps.map((proc) => (
                            <button
                              key={`sel-${proc}`}
                              type="button"
                              className="pill-choice sm active"
                              onClick={() => toggleItem(selectedApps, setSelectedApps, proc)}
                              title={`${proc}（点击移除）`}
                            >
                              {formatAppLabel(proc)} ×
                            </button>
                          ))}
                          {suggestedControlProcs.map((proc) => (
                            <button
                              key={`sug-${proc}`}
                              type="button"
                              className="pill-choice sm"
                              onClick={() => toggleItem(selectedApps, setSelectedApps, proc)}
                              title={`${proc}（点击添加）`}
                            >
                              + {formatAppLabel(proc)}
                            </button>
                          ))}
                        </div>
                      )}
                      <form
                        style={{ display: 'flex', gap: 8 }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          const clean = normalizeProcessName(customApp);
                          if (clean && !selectedApps.includes(clean)) {
                            setSelectedApps([...selectedApps, clean]);
                          }
                          setCustomApp('');
                        }}
                      >
                        <input
                          className="text-input mono"
                          style={{ height: 34, fontSize: 12.5 }}
                          placeholder="输入进程名，如 steam"
                          value={customApp}
                          onChange={(e) => setCustomApp(e.target.value)}
                        />
                        <button type="submit" className="btn btn-sm">
                          添加
                        </button>
                      </form>
                    </div>

                    {/* Optional Assistant Domains (Curfew-exempt) */}
                    <div className="setup-section">
                      <div className="setup-row-head">
                        <strong>助手联络域名（宵禁期间仍可访问）</strong>
                        <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                          {assistantDomains.length > 0 ? `已添 ${assistantDomains.length} 项` : '可选，默认为空'}
                        </span>
                      </div>
                      {assistantDomains.length > 0 && (
                        <div className="pill-wrap" style={{ marginBottom: 8 }}>
                          {assistantDomains.map((dom) => (
                            <button
                              key={dom}
                              type="button"
                              className="pill-choice sm active"
                              onClick={() => toggleItem(assistantDomains, setAssistantDomains, dom)}
                              title="点击移除"
                            >
                              {dom} ×
                            </button>
                          ))}
                        </div>
                      )}
                      <form
                        style={{ display: 'flex', gap: 8 }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          const clean = normalizeDomainInput(customAssistantDomain);
                          if (clean && clean.includes('.') && isValidDomainHost(clean)) {
                            if (!assistantDomains.includes(clean)) {
                              setAssistantDomains([...assistantDomains, clean]);
                            }
                            setCustomAssistantDomain('');
                            setCustomAssistantErr('');
                          } else if (customAssistantDomain.trim()) {
                            setCustomAssistantErr('请输入有效域名，例如 assistant.example.com');
                          }
                        }}
                      >
                        <input
                          className="text-input mono"
                          style={{ height: 34, fontSize: 12.5 }}
                          placeholder="输入助手或联络域名，如 assistant.example.com"
                          value={customAssistantDomain}
                          onChange={(e) => {
                            setCustomAssistantDomain(e.target.value);
                            if (customAssistantErr) setCustomAssistantErr('');
                          }}
                        />
                        <button type="submit" className="btn btn-sm">
                          添加
                        </button>
                      </form>
                      {customAssistantErr && (
                        <div style={{ fontSize: 11.5, color: 'var(--crimson)', marginTop: 4 }}>{customAssistantErr}</div>
                      )}
                    </div>
                  </>
                )}

                {errorMsg && <div className="soft-banner tone-crimson">{errorMsg}</div>}

                <div className="onboarding-footer">
                  <button
                    className="btn btn-ghost"
                    disabled={busy || autoBooting || isOutdatedServer}
                    onClick={() => void handleFinishRules()}
                    title="直接以当前规则启动本地守护，AI 家长与扩展随时可在设置中配置"
                  >
                    <Zap size={14} />
                    {busy ? '正在启动…' : '直接开始守护'}
                  </button>
                  <button
                    className="btn btn-primary"
                    disabled={busy || autoBooting || isOutdatedServer}
                    onClick={async () => {
                      const ok = await ensureServerReady();
                      if (ok) setStep(2);
                    }}
                  >
                    下一步 · {snapshot?.agentBrain?.localGuardian ? '本地审批' : '配置 AI 家长'}
                    <ArrowRight size={15} />
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* ==================== STEP 2: DUAL-TRACK DIGITAL PARENT ==================== */}
        {step === 2 && (
          <div className="onboarding-body">
            <div className="step-context-bar">
              <span>
                ✓ 专注规则已选定（{SCENARIO_PRESETS.find((p) => p.key === presetKey)?.title || '本地预设'}）
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className={`chip ${guardianReady ? 'chip-emerald' : 'chip-brass'}`}>
                  {paOnline
                    ? `${guardianDisplayName}（PA）已上线 ✓`
                    : snapshot?.agentBrain?.localGuardian ? '本地审批已就绪' : llmReady
                      ? `${guardianDisplayName}（内置 LLM）已就绪 ✓`
                      : '可选 · 稍后也可配置'}
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void onRefreshState()}
                  title="刷新连接状态"
                  aria-label="刷新连接状态"
                >
                  <RefreshCw size={13} />
                </button>
              </div>
            </div>

            {snapshot?.agentBrain?.localGuardian ? <h2>本机独立审批已启用，无需配置助手</h2> : <>
            <div>
              <h2 className="onboarding-step-title">第 2 步 · {runtime.isDesktop ? '配置 AI 数字家长（可选）' : '查看 AI 数字家长状态'}</h2>
              <p className="onboarding-step-sub" style={{ margin: '4px 0 0' }}>
                {runtime.isDesktop ? '使用 OpenAI 兼容 API、本机 Ollama 或自有 Personal Agent。' : '连接状态由配对的服务器提供。'}
              </p>
            </div>

            <GuardianBrainSetup
              runtime={runtime}
              snapshot={snapshot}
              onLoadLlmConfig={onLoadLlmConfig}
              onSaveLlmConfig={onSaveLlmConfig}
              onTestLlmConnection={onTestLlmConnection}
              onCopyText={onCopyText}
            /></>}

            <div className="onboarding-footer">
              <button className="btn btn-ghost" onClick={() => setStep(1)}>
                <ArrowLeft size={15} />
                上一步
              </button>
              <button className="btn btn-primary" onClick={() => setStep(3)}>
                {guardianReady ? `${guardianDisplayName} 已就绪，继续最后一步` : '先跳过，进入最后一步'}
                <ArrowRight size={15} />
              </button>
            </div>
          </div>
        )}

        {/* ==================== STEP 3: LOCAL & BROWSER ENFORCEMENT + FINISH ==================== */}
        {step === 3 && (
          <div className="onboarding-body">
            <div className="step-context-bar">
              <span>
                ✓ 本机引擎就绪 ·{' '}
                {guardianReady ? `✓ ${guardianDisplayName} 已就绪` : 'AI 家长可稍后在设置中配置'}
              </span>
            </div>

            <div>
              <h2 className="onboarding-step-title">第 3 步 · 启用浏览器守护与开机自启</h2>
              <p className="onboarding-step-sub" style={{ margin: '4px 0 0' }}>
                桌面端已自动守护应用窗口；如需在浏览器网络层精准拦截分心网站与内嵌页面，可按以下 3 步加载扩展。
              </p>
            </div>

            <div className="check-list">
              <div className="check-row">
                <div className="check-row-main">
                  <div className="check-row-title">
                    <Monitor size={17} />
                    <strong>桌面应用窗口守护</strong>
                    <span className={`chip ${runtime.watcherReady ? 'chip-emerald' : ''}`}>
                      {runtime.isDesktop ? (runtime.watcherReady ? '运行中 ✓' : '准备中') : '仅桌面端可用'}
                    </span>
                  </div>
                  <p>原生 Win32/UIA 助手读取前台窗口与浏览器地址栏，拦截判定在本机完成，默认无第三方外发；如启用远程服务器或云端 LLM，可在「设置 → 系统偏好」开启隐私保护模式剥离标题与网址路径。</p>
                </div>
              </div>

              <div className="check-row column">
                <div className="check-row-title">
                  <Globe size={17} />
                  <strong>Chrome / Edge 浏览器扩展（可选）</strong>
                  <span className={`chip ${runtime.extensionConnected ? 'chip-emerald' : 'chip-brass'}`}>
                    {runtime.extensionConnected ? '已连接 ✓' : '未连接'}
                  </span>
                </div>

                <ol className="mini-steps">
                  <li>打开 <code>chrome://extensions</code> 或 <code>edge://extensions</code>，开启右上角「开发者模式」。</li>
                  <li>点击「加载已解压的扩展程序」，选择下方扩展目录。</li>
                  <li>点击浏览器工具栏的 VIGIL 扩展图标，粘贴下方复制的 <strong>Bridge Token</strong> 并点击「保存」完成鉴权连接。</li>
                </ol>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <code className="path-chip">{runtime.extensionPath}</code>
                  {runtime.isDesktop && (
                    <button className="btn btn-sm" onClick={() => void onOpenExtensionFolder()}>
                      <FolderOpen size={14} />
                      打开文件夹
                    </button>
                  )}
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
                    {copiedKey === 'ext-prompt' ? <CheckCircle2 size={14} /> : <Sparkles size={14} />}
                    {copiedKey === 'ext-prompt' ? '已复制提示词 ✓' : '复制给 Agent 的安装提示词'}
                  </button>
                  <button
                    className="btn btn-sm"
                    onClick={() => void markCopied('ext-path', runtime.extensionPath)}
                  >
                    {copiedKey === 'ext-path' ? <CheckCircle2 size={14} /> : <Copy size={14} />}
                    {copiedKey === 'ext-path' ? '已复制路径' : '复制路径'}
                  </button>
                  {runtime.isDesktop && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={async () => {
                        const res = await onCopyBridgeToken();
                        if (res.ok) {
                          flashCopied('ext-token');
                        }
                      }}
                    >
                      {copiedKey === 'ext-token' ? <CheckCircle2 size={14} /> : <KeyRound size={14} />}
                      {copiedKey === 'ext-token' ? '已复制 Token' : '复制 Bridge Token'}
                    </button>
                  )}
                </div>
              </div>

              {runtime.isDesktop && (
                <label className="check-row interactive">
                  <div className="check-row-main">
                    <div className="check-row-title">
                      <strong>开机时静默启动并常驻托盘</strong>
                    </div>
                    <p>推荐开启，系统启动后自动维持守护状态。</p>
                  </div>
                  <input
                    type="checkbox"
                    className="switch-input"
                    checked={runtime.launchOnBoot}
                    onChange={(e) => void onToggleLaunchOnBoot(e.target.checked)}
                  />
                </label>
              )}
            </div>

            {errorMsg && <div className="soft-banner tone-crimson">{errorMsg}</div>}

            <div className="onboarding-footer">
              <button className="btn btn-ghost" onClick={() => setStep(2)}>
                <ArrowLeft size={15} />
                上一步
              </button>
              <button
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void handleFinishRules()}
              >
                {busy ? '正在保存并开启守护…' : '完成设置，开始专注守护'}
                <Check size={15} />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
