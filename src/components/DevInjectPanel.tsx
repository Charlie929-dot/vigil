import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { FlaskConical, Play, RefreshCw, RotateCcw, X } from 'lucide-react';
import type { DesktopRuntimeStatus } from '../types';
import { devDesktopBridge } from '../engine/devDesktopBridge';
import {
  DEV_PRESETS, devSim, type DevPresetId,
} from '../engine/devDesktopSim';

type RuntimeToggleKey =
  | 'isDesktop'
  | 'watcherReady'
  | 'serverOnline'
  | 'signatureValid'
  | 'extensionConnected'
  | 'agentOnline'
  | 'agentTyping'
  | 'privacyMode'
  | 'launchOnBoot'
  | 'autoDetectAppChanges';

const RUNTIME_TOGGLES: Array<{ key: RuntimeToggleKey; label: string }> = [
  { key: 'isDesktop', label: '桌面模式' },
  { key: 'watcherReady', label: '执行器就绪' },
  { key: 'serverOnline', label: '服务在线' },
  { key: 'signatureValid', label: '验签正常' },
  { key: 'extensionConnected', label: '扩展已连接' },
  { key: 'agentOnline', label: '助手在线' },
  { key: 'agentTyping', label: '助手输入中' },
  { key: 'privacyMode', label: '隐私模式' },
  { key: 'launchOnBoot', label: '开机自启' },
  { key: 'autoDetectAppChanges', label: '自动检测应用' },
];

function templateJson(): string {
  const today = new Date().toLocaleDateString('sv-SE');
  return JSON.stringify({
    theme: 'day',
    runtime: { watcherReady: true, extensionConnected: true, agentOnline: true },
    tasks: [
      { name: '整理读书笔记', children: ['摘录要点', '写一段总结'] },
      {
        id: 'dev-inject-math',
        name: '复习高数',
        expectedApps: ['code'],
        expectedDomains: ['mooc.example'],
      },
      '完成英语听力练习',
    ],
    snapshot: {
      sessions: [
        { id: 'demo-1', date: today, minutes: 25, taskName: '整理读书笔记', completedAt: Date.now() - 1800000 },
      ],
      goalExpectationCredentials: [
        { goalId: 'dev-inject-math', apps: ['code'], domains: ['mooc.example'] },
      ],
      policy: {
        dailyLimitMinutes: 45,
        appGroups: [
          {
            id: 'video', label: '影音放松', apps: ['bilibili', 'douyin'],
            start: '12:00', end: '22:30', minutes: 30, usedMinutes: 10,
          },
          {
            id: 'study', label: '学习工具', apps: ['code', 'obsidian', 'winword'],
            start: '08:00', end: '22:30', minutes: 60, usedMinutes: 0,
          },
        ],
      },
    },
  }, null, 2);
}

export function DevInjectPanel({ isNight, onClose }: { isNight: boolean; onClose: () => void }) {
  const revision = useSyncExternalStore(devSim.subscribe, devSim.getRevision, devSim.getRevision);
  const [runtime, setRuntime] = useState<DesktopRuntimeStatus | null>(null);
  const [jsonText, setJsonText] = useState(templateJson);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const overrides = useMemo(() => devSim.getRuntimeOverrides(), [revision]);
  const connectionMode = overrides.connectionMode ?? '';

  useEffect(() => {
    let alive = true;
    void devSim.currentRuntime().then((next) => {
      if (alive) setRuntime(next);
    }).catch(() => {
      if (alive) setRuntime(null);
    });
    return () => { alive = false; };
  }, [revision]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setFeedback(null);
    try {
      const text = await action();
      setFeedback({ tone: 'ok', text });
    } catch (error) {
      setFeedback({ tone: 'err', text: error instanceof Error ? error.message : '操作失败' });
    } finally {
      setBusy(false);
    }
  }

  function toggle(key: RuntimeToggleKey) {
    if (!runtime) return;
    const next = !runtime[key];
    setRuntime({ ...runtime, [key]: next });
    devSim.patchRuntime({ [key]: next });
  }

  function chooseConnection(value: string) {
    devSim.patchRuntime({ connectionMode: value === '' ? null : value });
  }

  function toggleTheme() {
    devDesktopBridge?.emitCommand({ type: 'theme', theme: isNight ? 'day' : 'night' });
  }

  function applyJson() {
    void run(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        throw new Error('JSON 解析失败，请检查逗号和引号');
      }
      return devSim.applyInjection(parsed);
    });
  }

  function readCurrent() {
    void run(async () => {
      const data = await devSim.exportInjection(isNight);
      setJsonText(JSON.stringify(data, null, 2));
      return '已读取当前演示状态到文本框';
    });
  }

  function runPreset(id: DevPresetId) {
    void run(() => devSim.applyPreset(id));
  }

  return (
    <aside className="dev-inject-panel" aria-label="桌面模拟与数据注入" data-theme={isNight ? 'night' : 'day'}>
      <header className="dev-inject-head">
        <div>
          <h2><FlaskConical size={16} />桌面模拟 · 数据注入</h2>
          <p>仅开发预览。改动只写入当前浏览器的隔离演示状态，不连接真实服务或桌面端。</p>
        </div>
        <button type="button" className="dev-inject-close" onClick={onClose} aria-label="关闭数据注入面板">
          <X size={16} />
        </button>
      </header>

      <div className="dev-inject-body">
        <section>
          <h3>场景预设</h3>
          <div className="dev-inject-presets">
            {DEV_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                disabled={busy}
                onClick={() => runPreset(preset.id)}
                title={preset.desc}
              >
                <strong>{preset.title}</strong>
                <small>{preset.desc}</small>
              </button>
            ))}
          </div>
        </section>

        <section>
          <div className="dev-inject-section-head">
            <h3>桌面运行时</h3>
            <button type="button" className="dev-inject-link" disabled={busy} onClick={() => {
              devSim.resetRuntime();
              setFeedback({ tone: 'ok', text: '已恢复默认桌面运行时' });
            }}>
              <RotateCcw size={12} />恢复默认
            </button>
          </div>
          <div className="dev-inject-runtime-grid">
            {RUNTIME_TOGGLES.map(({ key, label }) => (
              <label key={key}>
                <input
                  type="checkbox"
                  checked={Boolean(runtime?.[key])}
                  disabled={busy || !runtime}
                  onChange={() => toggle(key)}
                />
                <span>{label}</span>
              </label>
            ))}
            <label>
              <input
                type="checkbox"
                checked={isNight}
                disabled={busy}
                onChange={toggleTheme}
              />
              <span>夜间主题</span>
            </label>
          </div>
          <label className="dev-inject-select">
            <span>连接方式</span>
            <select value={connectionMode} disabled={busy} onChange={(event) => chooseConnection(event.target.value)}>
              <option value="">跟随实际状态</option>
              <option value="local">local · 本机守护</option>
              <option value="remote">remote · 远程服务</option>
              <option value="unconfigured">unconfigured · 未配置</option>
            </select>
          </label>
        </section>

        <section>
          <div className="dev-inject-section-head">
            <h3>注入测试数据（JSON）</h3>
            <button type="button" className="dev-inject-link" disabled={busy} onClick={readCurrent}>
              <RefreshCw size={12} />读取当前
            </button>
          </div>
          <textarea
            className="dev-inject-json"
            aria-label="注入 JSON 数据"
            spellCheck={false}
            value={jsonText}
            onChange={(event) => setJsonText(event.target.value)}
          />
          <div className="dev-inject-actions">
            <button type="button" className="dev-inject-btn" disabled={busy} onClick={() => setJsonText(templateJson())}>
              填入示例
            </button>
            <button type="button" className="dev-inject-btn primary" disabled={busy} onClick={applyJson}>
              <Play size={13} />应用注入
            </button>
          </div>
          <p className="dev-inject-hint">
            支持 theme、runtime、snapshot、tasks、windows、installedApps、appChanges、companion、desk。
            snapshot 按字段合并，policy 与 agentBrain 按字段深合并、数组整体替换；tasks 会替换今日目标，
            对象可附带 id、expectedApps / expectedDomains 设置专注预期。snapshot.goalExpectationCredentials
            用 goalId、apps、domains 声明开发预览专用的模拟凭据（令牌与签名固定为演示占位值）；
            带预期字段但没有匹配模拟凭据的目标显示「未授权」，不产生额外放行。desk 可用 daily: 0 与
            unlimited: true 模拟每日额度不限、自定义 1–1440 分钟与规则外目标申请。
            注入不会发送消息或写入真实凭证。
          </p>
        </section>

        {feedback && (
          <div className={`dev-inject-feedback tone-${feedback.tone}`} role="status">
            {feedback.text}
          </div>
        )}
      </div>
    </aside>
  );
}
