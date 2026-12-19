import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpenText,
  Bot,
  Check,
  CheckCircle2,
  CodeXml,
  Feather,
  Loader2,
  Moon,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import type {
  DesktopRuntimeStatus,
  LlmTestResult,
  LocalGuardianConfig,
  LocalModelCandidate,
  SaveLlmConfigInput,
  VerifiedServerSnapshot,
} from '../types';
import type { InitialPolicyPayload } from '../engine/client';
import {
  createDeveloperFocusPolicy,
  createFocusStudyPolicy,
} from '../engine/policy';
import {
  LLM_PROVIDER_TEMPLATES,
  type LlmProviderId,
} from '../engine/setupGuides';
import { Orbit } from './Orbit';

interface OnboardingWizardProps {
  runtime: DesktopRuntimeStatus;
  snapshot: VerifiedServerSnapshot | null;
  initialStep?: number;
  onConnectLocal: () => Promise<void>;
  onSaveLlmConfig: (input: SaveLlmConfigInput) => Promise<unknown>;
  onTestLlmConnection: (draft?: { baseUrl?: string; apiKey?: string; model?: string }) => Promise<LlmTestResult>;
  onSaveLocalGuardianConfig?: (config: LocalGuardianConfig) => Promise<LocalGuardianConfig>;
  onProbeLocalModels?: () => Promise<LocalModelCandidate[]>;
  onFinish: () => void;
  onCompleteOnboarding: (payload: InitialPolicyPayload) => Promise<void>;
}

type ScenarioPresetKey = 'focus_study' | 'developer_focus' | 'light_blacklist' | 'local_custom';

export function getDefaultAllowedAppsForPreset(key: ScenarioPresetKey): string[] {
  if (key === 'focus_study') return [...createFocusStudyPolicy().allowed];
  if (key === 'developer_focus') return [...createDeveloperFocusPolicy().allowed];
  return [];
}

const SCENARIO_PRESETS: Array<{
  key: ScenarioPresetKey;
  title: string;
  badge: string;
  desc: string;
  defaultMinutes: number;
}> = [
  {
    key: 'focus_study',
    title: '专注学习',
    badge: '白名单 · 30m',
    desc: '文档、阅读与常用编辑工具不限时，其余应用与网站共享每日额度。',
    defaultMinutes: 30,
  },
  {
    key: 'developer_focus',
    title: '开发者模式',
    badge: '白名单 · 编码不限时',
    desc: '终端与 IDE 始终放行，其余娱乐与分心内容按每日额度温柔收束。',
    defaultMinutes: 30,
  },
  {
    key: 'light_blacklist',
    title: '轻度黑名单',
    badge: '仅限勾选',
    desc: '默认放行常规应用与网站，仅拦截下方勾选的常见分心站点。',
    defaultMinutes: 45,
  },
  {
    key: 'local_custom',
    title: '空白自定义',
    badge: '自由设定',
    desc: '从干净的初始规则出发，进入应用后可随时拖拽编排应用与网站。',
    defaultMinutes: 30,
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

export function OnboardingWizard({
  runtime,
  snapshot,
  initialStep = 1,
  onConnectLocal,
  onSaveLlmConfig,
  onTestLlmConnection,
  onSaveLocalGuardianConfig,
  onProbeLocalModels,
  onFinish, onCompleteOnboarding,
}: OnboardingWizardProps) {
  const [panel, setPanel] = useState(true);
  const [step, setStep] = useState<1 | 2>(initialStep >= 2 ? 2 : 1);
  const [autoBooting, setAutoBooting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  // Step 1: Rules preset & curfew
  const [presetKey, setPresetKey] = useState<ScenarioPresetKey>('focus_study');
  const [dailyLimitMinutes, setDailyLimitMinutes] = useState(30);
  const [curfewEnabled, setCurfewEnabled] = useState(false);
  const [curfewStart, setCurfewStart] = useState('23:30');
  const [curfewEnd, setCurfewEnd] = useState('06:30');
  const [selectedSites, setSelectedSites] = useState<string[]>(['bilibili.com', 'douyin.com', 'zhihu.com']);

  // Step 2: Optional Guardian choice
  const [guardianChoice, setGuardianChoice] = useState<'local_guardian' | 'chat_llm' | 'skip'>(
    runtime.isDesktop ? 'local_guardian' : 'skip',
  );

  // Step 2A: Local Guardian fields
  const [lgUrl, setLgUrl] = useState('http://127.0.0.1:11434/v1/chat/completions');
  const [lgModel, setLgModel] = useState('');
  const [lgDailyMinutes, setLgDailyMinutes] = useState(30);
  const [lgProbing, setLgProbing] = useState(false);
  const [lgCandidates, setLgCandidates] = useState<LocalModelCandidate[] | null>(null);

  // Step 2B: Chat LLM fields
  const [providerId, setProviderId] = useState<LlmProviderId>('openai');
  const [llmBaseUrl, setLlmBaseUrl] = useState('https://api.openai.com/v1');
  const [llmApiKey, setLlmApiKey] = useState('');
  const [llmModel, setLlmModel] = useState('gpt-4o-mini');
  const [llmTesting, setLlmTesting] = useState(false);
  const [llmTestMsg, setLlmTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const mountedRef = useRef(true);
  const bootAttemptedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Auto-start local engine silently
  useEffect(() => {
    if (runtime.paired || bootAttemptedRef.current) return;
    bootAttemptedRef.current = true;
    setAutoBooting(true);
    void onConnectLocal()
      .catch(() => {})
      .finally(() => {
        if (mountedRef.current) setAutoBooting(false);
      });
  }, [runtime.paired, onConnectLocal]);

  const choosePreset = (key: ScenarioPresetKey) => {
    if(policySaved.current){setPanel(true); setStep(2);return;}
    setPresetKey(key);
    const meta = SCENARIO_PRESETS.find((p) => p.key === key);
    if (meta) setDailyLimitMinutes(meta.defaultMinutes);
    setPanel(true);
    setStep(1);
    setErrorMsg('');
  };

  const ensureEngineReady = async (): Promise<boolean> => {
    if (runtime.paired) return true;
    try {
      await onConnectLocal();
      return true;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '本机守护引擎尚未就绪，请稍后重试');
      return false;
    }
  };

  const buildInitialPolicyPayload = (): InitialPolicyPayload => {
    const isWhitelist = presetKey !== 'light_blacklist';
    return {
      presetKey,
      curfew: {
        enabled: curfewEnabled,
        weekdayStart: curfewStart,
        weekendStart: curfewStart,
        end: curfewEnd,
      },
      dailyLimitMinutes,
      allowedApps: isWhitelist ? getDefaultAllowedAppsForPreset(presetKey) : undefined,
      replaceAllowed: isWhitelist,
      blockedDomains: selectedSites,
    };
  };

  const policySaved = useRef(false);
  async function savePolicy() {
    if (policySaved.current) return;
    await onCompleteOnboarding(buildInitialPolicyPayload());
    policySaved.current = true;
  }
  const handleFinishNow = async () => {
    setBusy(true);
    setErrorMsg('');
    try {
      const ready = await ensureEngineReady();
      if (!ready) return;
      await savePolicy();
      onFinish();
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '保存初始规则失败');
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleCompleteStep2 = async () => {
    setBusy(true);
    setErrorMsg('');
    try {
      const ready = await ensureEngineReady();
      if (!ready) return;

      // Apply initial policy first while onboarding is still open
      await savePolicy();

      if (guardianChoice === 'local_guardian' && runtime.isDesktop && onSaveLocalGuardianConfig) {
        await onSaveLocalGuardianConfig({
          enabled: true,
          url: lgUrl.trim(),
          model: lgModel.trim(),
          dailyMinutes: Math.max(1, Math.min(60, Math.round(lgDailyMinutes) || 30)),
          backgroundService: false,
          companionEnabled: false,
          companionPort: 47829,
          windowEvidence: {
            enabled: false,
            url: lgUrl.trim(),
            model: '',
          },
        });
      } else if (guardianChoice === 'chat_llm' && runtime.isDesktop) {
        await onSaveLlmConfig({
          mode: 'llm',
          provider: providerId,
          baseUrl: llmBaseUrl.trim(),
          apiKey: llmApiKey.trim() || undefined,
          model: llmModel.trim(),
          guardianName: 'Vigil 守护者',
          persona: 'clear',
        });
      }
      onFinish();
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '完成配置失败，请检查填写项');
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleProbe = async () => {
    if (!onProbeLocalModels) return;
    setLgProbing(true);
    setErrorMsg('');
    try {
      const list = await onProbeLocalModels();
      if (mountedRef.current) {
        setLgCandidates(list);
        if (list.length > 0 && !lgModel && list[0].models.length > 0) {
          setLgUrl(list[0].url);
          setLgModel(list[0].models[0]);
        }
      }
    } catch {
      if (mountedRef.current) setLgCandidates([]);
    } finally {
      if (mountedRef.current) setLgProbing(false);
    }
  };

  const toggleSite = (site: string) => {
    setSelectedSites((prev) => (prev.includes(site) ? prev.filter((s) => s !== site) : [...prev, site]));
  };

  return (
    <div className="onboarding-shell">
      <Orbit
        panel={panel}
        onBack={() => setPanel(false)}
        hint="选择初始专注模式 · 点击悬浮球收起"
        actions={[
          ['专注学习', '阅读与文档', BookOpenText, () => choosePreset('focus_study')],
          ['开发者模式', '终端与编辑器', CodeXml, () => choosePreset('developer_focus')],
          ['轻度黑名单', '仅限勾选网站', Feather, () => choosePreset('light_blacklist')],
          ['空白自定义', '自由编排规则', Shield, () => choosePreset('local_custom')],
        ]}
      />

      {panel && (
        <div className="onboarding-card">
          <div className="onboarding-top">
            <div className="onboarding-steps" role="tablist" aria-label="引导步骤">
              <button
                type="button"
                className={`onboarding-step-pill ${step === 1 ? 'active' : 'done'}`}
                disabled={busy || policySaved.current} onClick={() => setStep(1)}
              >
                <span className="step-dot">{step > 1 ? <Check size={11} /> : '1'}</span>
                选择初始规则
              </button>
              <button
                type="button"
                className={`onboarding-step-pill ${step === 2 ? 'active' : ''}`}
                onClick={() => setStep(2)}
              >
                <span className="step-dot">2</span>
                配置守护者（可选）
              </button>
            </div>
            {autoBooting && (
              <span className="chip" style={{ fontSize: 11.5 }}>
                <Loader2 size={12} className="spin" />
                正在准备本机守护…
              </span>
            )}
          </div>

          {/* ==================== STEP 1: CHOOSE RULES ==================== */}
          {step === 1 && (
            <div className="onboarding-body">
              <div>
                <h2 className="onboarding-step-title">第 1 步 · 选择初始专注规则</h2>
                <p className="onboarding-step-sub" style={{ margin: '4px 0 0' }}>
                  所有规则都在本机生效，进入应用后随时可以可视化拖拽调整。
                </p>
              </div>

              <div className="preset-grid">
                {SCENARIO_PRESETS.map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    className={`preset-card ${presetKey === p.key ? 'selected' : ''}`}
                    onClick={() => {
                      setPresetKey(p.key);
                      setDailyLimitMinutes(p.defaultMinutes);
                    }}
                  >
                    <div className="preset-card-head">
                      <strong>{p.title}</strong>
                      <span className="chip" style={{ fontSize: 11 }}>{p.badge}</span>
                    </div>
                    <p>{p.desc}</p>
                  </button>
                ))}
              </div>

              <div className="onboarding-inline-row">
                <label className="field-group" style={{ flex: 1 }}>
                  <span className="field-label">每日非专注共享额度（分钟）</span>
                  <input
                    type="number"
                    min={0}
                    max={480}
                    className="text-input mono"
                    value={dailyLimitMinutes}
                    onChange={(e) => setDailyLimitMinutes(Math.max(0, Math.min(480, Number(e.target.value) || 0)))}
                  />
                </label>

                <div className="field-group" style={{ flex: 1 }}>
                  <span className="field-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Moon size={12} />
                    <span>夜间休息宵禁</span>
                    <input
                      type="checkbox"
                      className="switch-input"
                      style={{ marginLeft: 'auto' }}
                      checked={curfewEnabled}
                      onChange={(e) => setCurfewEnabled(e.target.checked)}
                    />
                  </span>
                  {curfewEnabled ? (
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <input
                        type="time"
                        className="text-input mono"
                        value={curfewStart}
                        onChange={(e) => setCurfewStart(e.target.value)}
                      />
                      <span>至</span>
                      <input
                        type="time"
                        className="text-input mono"
                        value={curfewEnd}
                        onChange={(e) => setCurfewEnd(e.target.value)}
                      />
                    </div>
                  ) : (
                    <div className="lg-field-hint" style={{ paddingTop: 6 }}>
                      未开启（可稍后在规则页设置）
                    </div>
                  )}
                </div>
              </div>

              <div className="field-group">
                <span className="field-label">常见暂缓网站（点击增减）</span>
                <div className="lg-model-chips">
                  {QUICK_DISTRACTION_SITES.map((site) => {
                    const active = selectedSites.includes(site);
                    return (
                      <button
                        key={site}
                        type="button"
                        className={`lg-model-chip${active ? ' is-selected' : ''}`}
                        onClick={() => toggleSite(site)}
                      >
                        {site}
                      </button>
                    );
                  })}
                </div>
              </div>

              {errorMsg && <div className="soft-banner tone-crimson">{errorMsg}</div>}

              <div className="onboarding-footer">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={busy || autoBooting}
                  onClick={() => void handleFinishNow()}
                >
                  <Zap size={14} />
                  {busy ? '正在启动…' : '稍后配置，直接开始'}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || autoBooting}
                  onClick={async () => {
                    const ok = await ensureEngineReady();
                    if (ok) setStep(2);
                  }}
                >
                  下一步 · 配置守护者
                  <ArrowRight size={15} />
                </button>
              </div>
            </div>
          )}

          {/* ==================== STEP 2: GUARDIAN (OPTIONAL) ==================== */}
          {step === 2 && (
            <div className="onboarding-body">
              <div>
                <h2 className="onboarding-step-title">第 2 步 · 配置守护者（可选）</h2>
                <p className="onboarding-step-sub" style={{ margin: '4px 0 0' }}>
                  选择由本机模型独立审批，或连接你常用的对话模型；也可以跳过并随时在设置中开启。
                </p>
              </div>

              <div className="lg-mode-switcher" role="tablist" aria-label="守护者方案">
                {runtime.isDesktop && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={guardianChoice === 'local_guardian'}
                    className={`lg-mode-btn${guardianChoice === 'local_guardian' ? ' is-active' : ''}`}
                    onClick={() => {
                      setGuardianChoice('local_guardian');
                      setErrorMsg('');
                    }}
                  >
                    <ShieldCheck size={14} />
                    <span>本地数字家长（推荐）</span>
                  </button>
                )}
                {runtime.isDesktop && !snapshot?.agentBrain?.localGuardian && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={guardianChoice === 'chat_llm'}
                    className={`lg-mode-btn${guardianChoice === 'chat_llm' ? ' is-active' : ''}`}
                    onClick={() => {
                      setGuardianChoice('chat_llm');
                      setErrorMsg('');
                    }}
                  >
                    <Bot size={14} />
                    <span>通用对话模型</span>
                  </button>
                )}
                <button
                  type="button"
                  role="tab"
                  aria-selected={guardianChoice === 'skip'}
                  className={`lg-mode-btn${guardianChoice === 'skip' ? ' is-active' : ''}`}
                  onClick={() => {
                    setGuardianChoice('skip');
                    setErrorMsg('');
                  }}
                >
                  <Zap size={14} />
                  <span>稍后配置，立即开始</span>
                </button>
              </div>

              {guardianChoice === 'local_guardian' && runtime.isDesktop && (
                <div className="drawer-section lg-settings-body">
                  <p className="lg-subtext">本机独立审批，不提供日常聊天。你可以直接申请，也可以稍后连接日常陪伴你的外部助手。</p>
                  <div className="lg-probe-bar">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={lgProbing || busy || !onProbeLocalModels}
                      onClick={() => void handleProbe()}
                    >
                      {lgProbing ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
                      {lgProbing ? '正在检测本机模型…' : '检测本机模型'}
                    </button>
                    <span className="lg-field-hint">支持 Ollama / LM Studio / llama.cpp</span>
                  </div>

                  {lgCandidates !== null && (
                    <div className="lg-candidates-box">
                      {lgCandidates.length === 0 ? (
                        <div className="lg-field-hint">
                          未检测到正在运行的本机模型服务，可先启动 Ollama / LM Studio 或选择「稍后配置，立即开始」。
                        </div>
                      ) : (
                        lgCandidates.map((cand) => (
                          <div key={cand.url} className="lg-provider-group">
                            <div className="lg-provider-label">{cand.provider}</div>
                            <div className="lg-model-chips">
                              {cand.models.map((m) => (
                                <button
                                  key={`${cand.url}-${m}`}
                                  type="button"
                                  className={`lg-model-chip${lgUrl === cand.url && lgModel === m ? ' is-selected' : ''}`}
                                  onClick={() => {
                                    setLgUrl(cand.url);
                                    setLgModel(m);
                                  }}
                                >
                                  {m}
                                </button>
                              ))}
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
                        value={lgUrl}
                        placeholder="http://127.0.0.1:11434/v1/chat/completions"
                        onChange={(e) => setLgUrl(e.target.value)}
                      />
                    </label>
                    <div className="lg-two-col">
                      <label className="field-group">
                        <span className="field-label">模型名</span>
                        <input
                          className="text-input mono"
                          value={lgModel}
                          placeholder="例如 qwen2.5:7b"
                          onChange={(e) => setLgModel(e.target.value)}
                        />
                      </label>
                      <label className="field-group">
                        <span className="field-label">每日额外额度（1–60 分钟）</span>
                        <input
                          type="number"
                          min={1}
                          max={60}
                          className="text-input mono"
                          value={lgDailyMinutes}
                          onChange={(e) => setLgDailyMinutes(Math.max(1, Math.min(60, Number(e.target.value) || 1)))}
                        />
                      </label>
                    </div>
                  </div>
                </div>
              )}

              {guardianChoice === 'chat_llm' && runtime.isDesktop && (
                <div className="drawer-section lg-settings-body">
                  <div className="brain-provider-chips">
                    {LLM_PROVIDER_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.id}
                        type="button"
                        className={`pill-choice ${providerId === tpl.id ? 'active' : ''}`}
                        onClick={() => {
                          setProviderId(tpl.id);
                          if (tpl.id !== 'custom') {
                            setLlmBaseUrl(tpl.baseUrl);
                            if (tpl.defaultModel) setLlmModel(tpl.defaultModel);
                          }
                          setLlmTestMsg(null);
                        }}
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
                        value={llmBaseUrl}
                        placeholder="https://api.openai.com/v1"
                        onChange={(e) => setLlmBaseUrl(e.target.value)}
                      />
                    </label>
                    <div className="lg-two-col">
                      <label className="field-group">
                        <span className="field-label">API Key</span>
                        <input
                          type="password"
                          className="text-input mono"
                          value={llmApiKey}
                          placeholder="sk-..."
                          onChange={(e) => setLlmApiKey(e.target.value)}
                        />
                      </label>
                      <label className="field-group">
                        <span className="field-label">模型名</span>
                        <input
                          className="text-input mono"
                          value={llmModel}
                          placeholder="gpt-4o-mini"
                          onChange={(e) => setLlmModel(e.target.value)}
                        />
                      </label>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={llmTesting || busy}
                        onClick={async () => {
                          setLlmTesting(true);
                          setLlmTestMsg(null);
                          try {
                            const res = await onTestLlmConnection({
                              baseUrl: llmBaseUrl.trim(),
                              apiKey: llmApiKey.trim() || undefined,
                              model: llmModel.trim(),
                            });
                            if (mountedRef.current) {
                              setLlmTestMsg({
                                ok: res.ok,
                                text: res.ok ? `连接正常（${res.latencyMs}ms）` : res.error || '连接测试失败',
                              });
                            }
                          } catch (err) {
                            if (mountedRef.current) {
                              setLlmTestMsg({
                                ok: false,
                                text: err instanceof Error ? err.message : '连接测试失败',
                              });
                            }
                          } finally {
                            if (mountedRef.current) setLlmTesting(false);
                          }
                        }}
                      >
                        {llmTesting ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                        测试连接
                      </button>
                      {llmTestMsg && (
                        <span
                          style={{
                            fontSize: 12,
                            color: llmTestMsg.ok ? 'var(--accent)' : 'var(--crimson)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}
                        >
                          {llmTestMsg.ok && <CheckCircle2 size={13} />}
                          {llmTestMsg.text}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {guardianChoice === 'skip' && (
                <div className="soft-banner" style={{ fontSize: 13 }}>
                  已准备好使用「{SCENARIO_PRESETS.find((p) => p.key === presetKey)?.title}」规则立即开始守护。进入后可随时在「设置 → 守护者」中开启本地数字家长或通用对话模型。
                </div>
              )}

              {errorMsg && <div className="soft-banner tone-crimson">{errorMsg}</div>}
              {snapshot?.agentBrain?.localGuardian && (
                <div className="soft-banner tone-emerald" style={{ fontSize: 12.5 }}>
                  本地数字家长已就绪，点击下方按钮即可进入。
                </div>
              )}

              <div className="onboarding-footer">
                <button type="button" className="btn btn-ghost" disabled={busy || policySaved.current} onClick={() => setStep(1)}>
                  <ArrowLeft size={15} />
                  上一步
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    busy ||
                    (guardianChoice === 'local_guardian' && (!lgUrl.trim() || !lgModel.trim())) ||
                    (guardianChoice === 'chat_llm' && (!llmBaseUrl.trim() || !llmModel.trim()))
                  }
                  onClick={() => void handleCompleteStep2()}
                >
                  {busy && <Loader2 size={14} className="spin" />}
                  {busy
                    ? '正在启动守护…'
                    : guardianChoice === 'skip'
                      ? '立即开始守护'
                      : '保存并进入 VIGIL'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
