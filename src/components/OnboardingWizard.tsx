import {preferences} from '../engine/tourFrame';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpenText,
  Check,
  CodeXml,
  Feather,
  Globe,
  Loader2,
  Moon,
  Shield,
  ShieldCheck,
  Timer,
  Zap,
} from 'lucide-react';
import type { DesktopRuntimeStatus, VerifiedServerSnapshot } from '../types';
import type { InitialPolicyPayload } from '../engine/client';
import { createDeveloperFocusPolicy, createFocusStudyPolicy } from '../engine/policy';
import { Orbit } from './Orbit';

interface OnboardingWizardProps {
  runtime: DesktopRuntimeStatus;
  snapshot: VerifiedServerSnapshot | null;
  initialStep?: number;
  onConnectLocal: () => Promise<void>;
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
  onFinish,
  onCompleteOnboarding,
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
    if (runtime.paired || runtime.connectionMode === 'remote' || bootAttemptedRef.current) return;
    bootAttemptedRef.current = true;
    setAutoBooting(true);
    void onConnectLocal()
      .catch(() => {})
      .finally(() => {
        if (mountedRef.current) setAutoBooting(false);
      });
  }, [runtime.paired, onConnectLocal]);

  const choosePreset = (key: ScenarioPresetKey) => {
    if (policySaved.current) {
      setPanel(true);
      setStep(2);
      return;
    }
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
    try { preferences.setItem('initial-rule-style', presetKey); } catch { /* Template remains selectable. */ }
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

      onFinish();
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '完成配置失败，请检查填写项');
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const toggleSite = (site: string) => {
    setSelectedSites((prev) => (prev.includes(site) ? prev.filter((s) => s !== site) : [...prev, site]));
  };

  const selectedPreset = SCENARIO_PRESETS.find((p) => p.key === presetKey) ?? SCENARIO_PRESETS[0];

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
                role="tab"
                aria-selected={step === 1}
                className={`onboarding-step-pill ${step === 1 ? 'active' : 'done'}`}
                disabled={busy || policySaved.current}
                onClick={() => setStep(1)}
              >
                <span className="step-dot">{step > 1 ? <Check size={11} /> : '1'}</span>
                选择初始规则
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={step === 2}
                className={`onboarding-step-pill ${step === 2 ? 'active' : ''}`}
                onClick={() => setStep(2)}
              >
                <span className="step-dot">2</span>
                启动守护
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
                    className="preset-card"
                    aria-pressed={presetKey === p.key}
                    onClick={() => {
                      setPresetKey(p.key);
                      setDailyLimitMinutes(p.defaultMinutes);
                    }}
                  >
                    <div className="preset-card-head">
                      <strong>{p.title}</strong>
                      <span className="chip" style={{ fontSize: 11 }}>
                        {p.badge}
                      </span>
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
                    onChange={(e) =>
                      setDailyLimitMinutes(Math.max(0, Math.min(480, Number(e.target.value) || 0)))
                    }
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
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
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
                        className="lg-model-chip"
                        aria-pressed={active}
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
                  下一步 · 启动守护
                  <ArrowRight size={15} />
                </button>
              </div>
            </div>
          )}

          {/* ==================== STEP 2: GUARDIAN (OPTIONAL) ==================== */}
          {step === 2 && (
            <div className="onboarding-body">
              <div>
                <h2 className="onboarding-step-title">第 2 步 · 启动守护</h2>
                <p className="onboarding-step-sub" style={{ margin: '4px 0 0' }}>
                  核对即将生效的初始规则。规则与专注计时全部在本机执行，需要额外审批时可随时在设置中连接外部助手。
                </p>
              </div>

              <div className="onboarding-summary-grid" aria-label="初始规则总览">
                <div className="onboarding-summary-item">
                  <span className="onboarding-summary-label">
                    <Shield size={13} />
                    初始模式
                  </span>
                  <strong>{selectedPreset.title}</strong>
                  <span className="chip">{selectedPreset.badge}</span>
                </div>

                <div className="onboarding-summary-item">
                  <span className="onboarding-summary-label">
                    <Timer size={13} />
                    每日共享额度
                  </span>
                  <strong className="mono">{dailyLimitMinutes} 分钟</strong>
                  <small>非专注应用与网站共享</small>
                </div>

                <div className="onboarding-summary-item">
                  <span className="onboarding-summary-label">
                    <Moon size={13} />
                    夜间休息宵禁
                  </span>
                  <strong className={curfewEnabled ? 'mono' : ''}>
                    {curfewEnabled ? `${curfewStart} – ${curfewEnd}` : '暂未开启'}
                  </strong>
                  <small>{curfewEnabled ? '时段内保持静默守护' : '可稍后在守护规则中开启'}</small>
                </div>

                <div className="onboarding-summary-item">
                  <span className="onboarding-summary-label">
                    <Globe size={13} />
                    暂缓网站
                  </span>
                  <strong className="mono">{selectedSites.length} 个</strong>
                  {selectedSites.length > 0 ? (
                    <div className="onboarding-site-tags">
                      {selectedSites.slice(0, 4).map((site) => (
                        <span key={site}>{site}</span>
                      ))}
                      {selectedSites.length > 4 && <span>+{selectedSites.length - 4}</span>}
                    </div>
                  ) : (
                    <small>可在网站访问页随时增减</small>
                  )}
                </div>
              </div>

              <div className="onboarding-local-note">
                <ShieldCheck size={16} />
                <div>
                  <strong>{snapshot?.agentBrain?.localGuardian ? '本机守护服务已就绪' : '本机优先 · 随时可微调'}</strong>
                  <span>进入应用后可在「守护规则」拖拽编排应用组，或在「偏好设置 → 外部助手」配对个人 AI 助手。</span>
                </div>
              </div>

              {errorMsg && <div className="soft-banner tone-crimson">{errorMsg}</div>}

              <div className="onboarding-footer">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={busy || policySaved.current}
                  onClick={() => setStep(1)}
                >
                  <ArrowLeft size={15} />
                  上一步
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    busy
                  }
                  onClick={() => void handleCompleteStep2()}
                >
                  {busy && <Loader2 size={14} className="spin" />}
                  {busy ? '正在启动守护…' : '立即开始守护'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
