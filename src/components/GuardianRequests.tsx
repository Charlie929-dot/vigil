import type { PairingProps } from './CompanionPanel';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, RefreshCw, Settings } from 'lucide-react';
import { guardianEligible, formatAppLabel, normalizeProcessName } from '../engine/policy';
import { createClientMessageId } from '../engine/chatHelpers';
import type { GuardianOverview, PolicyConfig, VisibleWindowInfo, WindowPreview } from '../types';

const labels = {
  approved: '批准',
  partial: '部分批准',
  denied: '拒绝',
  need_info: '待补充',
  pending: '审批中',
};
type Props = Partial<PairingProps> & {
  policy: PolicyConfig;
  hint?: string;
  recordId?: string;
  request?: (input: unknown) => Promise<GuardianOverview>;
  onOpenGuardianSettings?: () => void;
};

export function GuardianRequests({ policy, hint, recordId, request, manage, onOpenGuardianSettings }: Props) {
  const apps = [
    ...new Set(
      [...(policy.blockedApps || []), ...policy.appGroups.flatMap((g) => g.apps)]
        .map(normalizeProcessName)
        .filter(Boolean),
    ),
  ].sort();
  const selected = useRef<HTMLElement>(null);
  const [app, setApp] = useState('');
  const [manual, setManual] = useState(false);
  const eligible = guardianEligible(policy, app);
  if (!manual && eligible && !apps.includes(app)) apps.unshift(app);
  const [preset, setPreset] = useState('15');
  const [custom, setCustom] = useState('');
  const [reason, setReason] = useState('');
  const [supplement, setSupplement] = useState('');
  const [data, setData] = useState<GuardianOverview>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const retry = useRef({ key: '', id: '' });
  const desktop = manage && typeof window !== 'undefined' ? window.vigilDesktop : undefined;
  const [windows, setWindows] = useState<VisibleWindowInfo[]>([]);
  const [preview, setPreview] = useState<WindowPreview>();
  const [capturing, setCapturing] = useState(false);
  const generation = useRef(0);
  const minutes = Number(preset || custom);
  const row = data?.history.find((r) => r.own && r.id === supplement);
  const limit = row?.availableChars ?? 200;
  const length = [...reason].length;

  const valid = Boolean(
    data?.remaining &&
    reason.trim() &&
    length <= limit &&
    eligible &&
    Number.isInteger(minutes) &&
    minutes >= 1 &&
    minutes <= 60,
  );
  function application() {
    const key = JSON.stringify([app, minutes, reason]);
    if (key !== retry.current.key) retry.current = { key, id: createClientMessageId() };
    return { action: 'submit', id: retry.current.id, app, minutes, reason };
  }

  useEffect(() => {
    setPreview(undefined);
    setWindows([]);
    return () => {
      generation.current++;
    };
  }, [app, preset, custom, reason, supplement, hint]);
  useEffect(() => {
    if (!preview) return;
    const drop = () => setPreview(undefined);
    const timer = setTimeout(drop, Math.max(0, preview.expires - Date.now()));
    document.addEventListener('visibilitychange', drop);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', drop);
      void desktop?.discardWindow(preview.handle).catch(() => {});
    };
  }, [preview, desktop]);

  async function chooseWindow() {
    if (!desktop) return;
    setError('');
    const current = generation.current;
    try {
      const list = (await desktop.listVisibleWindows()).filter((w) => w.process === app);
      if (current !== generation.current) return;
      setWindows(list);
      if (!list.length) setError('没有匹配的可见窗口，可继续无图申请');
    } catch {
      setError('无法读取窗口列表，可继续无图申请');
    }
  }

  async function capture(w: VisibleWindowInfo) {
    if (!desktop || !valid) return;
    setCapturing(true);
    setBusy(true);
    setError('');
    const current = generation.current;
    try {
      const next = await desktop.previewWindow(application(), w.hwnd, w.pid);
      if (current !== generation.current || document.hidden) await desktop.discardWindow(next.handle);
      else setPreview(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : '未获取截图');
    } finally {
      setBusy(false);
      setCapturing(false);
      setWindows([]);
    }
  }

  useEffect(() => {
    setManual(false);
    setApp(normalizeProcessName(hint || ''));
    setSupplement('');
  }, [hint]);
  const run = useCallback(
    async (input: object) => {
      setBusy(true);
      setError('');
      try {
        if (!request) throw new Error('当前环境暂不支持本地审批');
        setData(await request(input));
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : '请求失败，请刷新记录');
        return false;
      } finally {
        setBusy(false);
      }
    },
    [request],
  );

  useEffect(() => {
    void run({ action: 'overview' });
  }, [run]);
  useEffect(() => {
    if (busy || error || !data?.history.some((r) => r.decision === 'pending')) return;
    const timer = setTimeout(() => void run({ action: 'overview' }), 3000);
    return () => clearTimeout(timer);
  }, [busy, data, error, run]);

  const loaded = Boolean(data);
  useEffect(() => {
    if (recordId && loaded) selected.current?.scrollIntoView({ block: 'center' });
  }, [recordId, loaded]);
  async function submit() {
    if (busy) return;
    if (preview && desktop) {
      setBusy(true);
      setError('');
      try {
        setData(await desktop.confirmWindow(preview.handle));
      } catch (e) {
        setError(e instanceof Error ? e.message : '未提交窗口证据');
        return;
      } finally {
        setPreview(undefined);
        setBusy(false);
      }
    } else if (!(await run(row ? { action: 'supplement', id: row.id, reason } : application()))) return;
    retry.current.key = '';
    setReason('');
    setSupplement('');
  }

  return (
    <section className="guardian-requests">
      <header className="lg-header">
        <div className="lg-header-left">
          <h2>申请与审批记录</h2>
        </div>
        <div className="lg-header-actions">
          <button className="btn btn-sm" disabled={busy} onClick={() => run({ action: 'overview' })}>
            <RefreshCw size={13} />
            刷新记录
          </button>
          {onOpenGuardianSettings && (
            <button type="button" className="btn btn-sm" onClick={onOpenGuardianSettings}>
              <Settings size={13} />
              守护者设置
            </button>
          )}
        </div>
      </header>

      <p className="lg-subtext">
        {data ? `今日额外可用 ${data.remaining} / ${data.daily} 分钟` : '正在读取今日额度…'} · 由本机 Guardian
        审批
      </p>
      {data?.background && (
        <p role="status" className="lg-status-line">
          独立后台运行中 · {data.fresh ? '执行器用量已同步' : '等待执行器新心跳，请稍后刷新'}
          。退出桌面后停止拦截与计时。
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <fieldset disabled={busy || Boolean(preview)} style={{ border: 0, padding: 0, margin: 0 }}>
          {row ? (
            <strong>
              补充申请 · {formatAppLabel(row.app)} · {row.requested} 分钟 · {row.reason}
            </strong>
          ) : (
            <div className="request-options">
              <select
                aria-label="受限应用"
                className="text-input"
                value={manual ? '*' : apps.includes(app) ? app : ''}
                onChange={(e) => {
                  setManual(e.target.value === '*');
                  setApp(e.target.value === '*' ? '' : e.target.value);
                }}
              >
                <option value="">{apps.length ? '选择受限应用' : '暂无受限应用'}</option>
                {apps.map((a) => {
                  const label = formatAppLabel(a);
                  return (
                    <option key={a} value={a}>
                      {label !== a ? `${label} (${a})` : a}
                    </option>
                  );
                })}
                <option value="*">输入其他进程名…</option>
              </select>
              {manual && (
                <input
                  className="text-input"
                  aria-label="进程名"
                  placeholder="例如 steam"
                  value={app}
                  onChange={(e) => setApp(e.target.value)}
                  onBlur={() => setApp(normalizeProcessName(app))}
                />
              )}
              {app && !eligible && <small>该进程不在可申请范围内</small>}
              {['5', '15', '30', ''].map((v) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={preset === v}
                  className={preset === v ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
                  onClick={() => setPreset(v)}
                >
                  {v ? v + ' 分钟' : '自定义'}
                </button>
              ))}
              {!preset && (
                <input
                  type="number"
                  min={1}
                  max={60}
                  className="text-input"
                  placeholder="1–60 分钟"
                  aria-label="自定义分钟"
                  value={custom}
                  onChange={(e) => setCustom(e.target.value)}
                />
              )}
            </div>
          )}
          <textarea
            className="text-input"
            rows={3}
            placeholder="说明使用目的和所需时间"
            aria-label="申请理由"
            value={reason}
            onChange={(e) => setReason([...e.target.value].slice(0, limit).join(''))}
          />
        </fieldset>
        {desktop && data?.vision && !row && !preview && (
          <div className="lg-vision-row">
            <button
              type="button"
              className="btn btn-sm"
              disabled={!valid || busy || !data.fresh}
              onClick={chooseWindow}
            >
              <Camera size={13} />
              选择应用窗口截图（可选）
            </button>
            {windows.map((w) => (
              <button
                key={w.hwnd}
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => capture(w)}
              >
                截图前确认 · {formatAppLabel(w.process)} · {w.title.slice(0, 60)} · PID {w.pid}
              </button>
            ))}
            {capturing && (
              <p role="status" className="lg-status-line">
                等待本机确认或正在截取选定窗口。可在系统提示中取消。
              </p>
            )}
          </div>
        )}
        {desktop && data && !data.vision && !row && onOpenGuardianSettings && (
          <div className="lg-vision-hint">
            <span>需要附图说明用途？可在设置中开启单窗口视觉证据。</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenGuardianSettings}>
              <Camera size={12} />
              去开启
            </button>
          </div>
        )}
        {preview && (
          <div className="lg-preview-box">
            <p className="lg-subtext">仅本次使用 · 预览 60 秒后清除 · {data?.vision?.model}</p>
            <img
              style={{ maxWidth: '100%', display: 'block', borderRadius: 10 }}
              alt="本机窗口证据预览"
              src={preview.src}
            />
            <button
              className="btn btn-sm"
              type="button"
              disabled={busy}
              onClick={() => setPreview(undefined)}
            >
              取消并丢弃截图
            </button>
          </div>
        )}
        <footer>
          <span>
            {length} / {limit} 字
          </span>
          {row && (
            <button
              className="btn btn-sm"
              type="button"
              onClick={() => {
                setSupplement('');
                setReason('');
              }}
            >
              取消补充
            </button>
          )}
          <button
            className="btn btn-primary btn-sm"
            disabled={
              busy ||
              !data?.remaining ||
              data.fresh === false ||
              !reason.trim() ||
              length > limit ||
              (row
                ? row.expires <= Date.now()
                : !eligible || !Number.isInteger(minutes) || minutes < 1 || minutes > 60)
            }
          >
            {busy
              ? '处理中…'
              : row
                ? '提交补充'
                : preview
                  ? '确认并附图申请'
                  : data?.vision
                    ? '无图申请'
                    : '提交申请'}
          </button>
        </footer>
      </form>
      {error && (
        <p role="alert" className="lg-alert-inline">
          {error}
        </p>
      )}
      <h3>审批历史</h3>
      {data && !data.history.length && <p className="lg-subtext">尚无审批记录</p>}
      {data?.history.map((r, i) => {
        const expired = r.decision === 'need_info' && r.expires <= Date.now();
        const appName = formatAppLabel(r.app);
        return (
          <article
            key={r.id + '-' + i}
            ref={r.id === recordId ? selected : undefined}
            aria-current={r.id === recordId}
          >
            <header>
              <strong>
                {appName} · 申请 {r.requested} 分钟
              </strong>
              <b>
                {r.error ? '审批异常' : expired ? '已过期' : labels[r.decision]}
                {r.minutes ? ' · ' + r.minutes + ' 分钟' : ''}
              </b>
            </header>
            <p>{r.reason}</p>
            <footer>
              <small>
                {new Date(r.expires - 300000).toLocaleString()} · {r.own ? '本设备' : '其他入口'} · {r.id}
              </small>
              {r.own && r.decision === 'need_info' && !expired && (
                <button
                  className="btn btn-sm"
                  disabled={busy || Boolean(preview) || !r.availableChars}
                  onClick={() => {
                    setSupplement(r.id);
                    setReason('');
                    document.querySelector('.guardian-requests')?.scrollTo(0, 0);
                  }}
                >
                  {r.availableChars ? '补充理由' : '字数已满'}
                </button>
              )}
              {r.own && (
                <button
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => run({ action: 'query', id: r.id })}
                >
                  查询
                </button>
              )}
            </footer>
          </article>
        );
      })}
    </section>
  );
}
