import { copyBrowserText } from '../engine/tourFrame';
import { useEffect, useState, useRef } from 'react';
import { Check, Copy, Plus, RefreshCw, Search, Settings, X } from 'lucide-react';
import '../styles/guardianReview.css';
import {
  buildAccessPromptForAgent,
  buildConfirmPromptForAgent,
  buildQuitPromptForAgent,
} from '../engine/agentPrompts';
import {
  GUARDIAN_TEMP_MAX_MINUTES,
  GUARDIAN_TEMP_MIN_MINUTES,
} from '../../server/limits.js';
import { formatAppLabel, guardianEligible, guardianEligibleDomain, normalizeGuardianDomain } from '../engine/policy';
import {
  createDraft,
  decisionLabel,
  draftKey,
  grantLabel,
  matchRecord,
  requestTargets,
  targetLabel,
  type Desk,
  type Entry,
  type Draft,
} from '../engine/guardianDesk';
import type {
  PolicyConfig,
  DesktopRuntimeStatus,
  TempGrant,
} from '../types';

type Props = {
  desk: Desk;
  runtime: DesktopRuntimeStatus;
  policy: PolicyConfig;
  grants: TempGrant[];
  onOpenGuardianSettings?: () => void;
};
const date = (at: number) =>
  new Date(at).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
function duration(seconds: number) {
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
type StatusFilter = 'all' | 'pending' | 'approved' | 'denied';
const QUICK_REASONS = ['查一下工作资料', '回复一条重要消息', '快速保存收尾'];

function matchesStatusFilter(r: Entry, statusFilter: StatusFilter): boolean {
  if (statusFilter === 'all') return true;
  if (statusFilter === 'pending') return r.decision === 'pending' || r.decision === 'need_info';
  if (statusFilter === 'approved') return r.decision === 'approved' || r.decision === 'partial';
  return r.decision === 'denied' || r.error;
}

export function GuardianRequests(props: Props) {
  const { desk, onOpenGuardianSettings } = props;
  const { selection, data, choose, failure } = desk;
  const [search, filter] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [now, tick] = useState(Date.now);
  const row = data?.history.find((r) => r.key === selection.key);
  const { refresh } = desk;
  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    tick(Date.now());
  }, [data]);

  const hasActiveCountdown = Boolean(
    data?.history.some(
      (r) =>
        (r.decision === 'need_info' &&
          ((r.confirmExpiresAt ?? 0) > now || (!r.supplementedAt && r.expires > now))) ||
        (r.grantUntil ?? 0) > now,
    ),
  );

  useEffect(() => {
    if (!hasActiveCountdown) return;
    const id = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasActiveCountdown]);

  const entries =
    data?.history.filter((r) => matchesStatusFilter(r, statusFilter) && matchRecord(r, search, now)) || [];
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
  }, [row?.key]);
  const drafts = Array.from(desk.drafts.current.entries()).filter(
    ([key, d]) => key.startsWith('new:') && d.reason && key !== draftKey(selection.app),
  );
  return (
    <section className="guardian-requests desk">
      <header className="desk-title">
        <h2>申请与审批记录</h2>
        <small>
          {data?.background
            ? data.fresh
              ? '独立后台 · 用量已同步'
              : '独立后台 · 用量待同步'
            : '外部助手'}
        </small>
        <strong className="desk-quota-pill">
          {failure
            ? '额度待确认'
            : data
              ? data.unlimited
                ? '今日额外额度不限'
                : '额外可用 ' + data.remaining + ' / ' + data.daily + ' 分钟'
              : '读取额度中…'}
        </strong>
        <button
          className="btn btn-sm"
          aria-label="刷新记录"
          title="刷新记录"
          disabled={desk.busy}
          onClick={() => void desk.refresh()}
        >
          <RefreshCw size={15} />
        </button>
        {onOpenGuardianSettings && (
          <button
            className="btn btn-sm"
            aria-label="守护者设置"
            title="守护者设置"
            onClick={onOpenGuardianSettings}
          >
            <Settings size={15} />
          </button>
        )}
        <button
          className="btn btn-primary btn-sm"
          onClick={() => {
            choose();
            filter('');
            setStatusFilter('all');
          }}
        >
          <Plus size={15} />
          新申请
        </button>
      </header>
      {(failure || data?.fresh === false || (data && !data.unlimited && data.remaining === 0)) && (
        <div role="status" className="desk-alert">
          {failure ||
            (!data?.fresh
              ? '请打开桌面执行器，等待新用量同步后再提交。'
              : '今日额外额度已用完，仍可查询审批结果。')}
        </div>
      )}
      <div className="desk-body">
        <aside>
          <label className="record-search">
            <Search size={15} />
            <input
              placeholder="搜索应用、网站或助手"
              aria-label="搜索审批记录"
              value={search}
              onChange={(e) => filter(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Escape') filter('');
                if (e.key === 'Enter' && search && entries.length) choose('', entries[0].key);
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  list.current?.querySelector('button')?.focus();
                }
              }}
            />
            {search && (
              <button
                type="button"
                className="record-search-clear"
                aria-label="清空搜索"
                title="清空搜索"
                onClick={() => filter('')}
              >
                <X size={12} />
              </button>
            )}
          </label>
          <div className="record-filter-pills" role="group" aria-label="按审批状态筛选">
            {([
              ['all', '全部'],
              ['pending', '待处理'],
              ['approved', '已批'],
              ['denied', '已拒'],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className="record-filter-pill"
                aria-pressed={statusFilter === value}
                onClick={() => setStatusFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <div
            className="record-list"
            ref={list}
            onKeyDown={(e) => {
              const isNext = e.key === 'ArrowDown' || e.key === 'ArrowRight';
              const isPrev = e.key === 'ArrowUp' || e.key === 'ArrowLeft';
              if (!isNext && !isPrev) return;
              e.preventDefault();
              const button = e.target as HTMLElement;
              const next = isNext ? button.nextElementSibling : button.previousElementSibling;
              if (next instanceof HTMLButtonElement) next.focus();
              else if (isPrev) e.currentTarget.parentElement?.querySelector('input')?.focus();
            }}
          >
            {!search &&
              statusFilter === 'all' &&
              drafts.map(([key]) => (
                <button key={key} onClick={() => choose(key.slice(4))}>
                  草稿 · {targetLabel(key.slice(4)) || '未指定应用'}
                </button>
              ))}
            {entries.map((r) => (
              <button key={r.key} aria-current={r.key === row?.key} onClick={() => choose('', r.key)}>
                <span>
                  <strong>{r.kind === 'domain' ? r.app : formatAppLabel(r.app)}</strong>
                  <time>{date(r.createdAt).slice(0, -3)}</time>
                </span>
                <span>
                  <em data-decision={r.error ? 'error' : r.decision}>
                    {decisionLabel(r, now)}
                    {r.minutes ? ' ' + r.minutes + '/' + r.requested + ' 分钟' : ''}
                  </em>
                  <small>{r.source}</small>
                </span>
              </button>
            ))}
            {!entries.length && (
              <p>
                {search || statusFilter !== 'all'
                  ? '没有匹配记录'
                  : data
                    ? '暂无申请记录'
                    : '等待记录…'}
              </p>
            )}
          </div>
        </aside>
        <div className="record-detail" key={selection.key || 'new'}>
          {selection.key && !row ? (
            <p>正在核对申请记录，请稍候或刷新。</p>
          ) : (
            <RequestDetail {...props} row={row} now={Math.max(now, row?.createdAt ?? 0)} />
          )}
        </div>
      </div>
    </section>
  );
}
function RequestDetail({
  desk,
  runtime,
  policy,
  grants,
  row,
  now,
}: Props & { row?: Entry; now: number }) {
  const { data, selection, request, choose } = desk;
  const app = selection.app;
  const isQuitRequest = app === '__quit_tray__';
  const domain = app.startsWith('web:') ? app.slice(4) : '';
  const apps = [...new Set([...requestTargets(policy), ...(isQuitRequest ? [] : [app])].filter(Boolean))];
  const eligible = isQuitRequest ? true : domain ? guardianEligibleDomain(policy, domain) : guardianEligible(policy, app);
  const key = draftKey(app, row?.key);
  const [draft, setDraft] = useState(() => desk.drafts.current.get(key) ?? createDraft());
  const { preset, custom, reason } = draft;
  const [manual, showManual] = useState('');
  const [processName, enter] = useState('');
  const webInput = manual === '*web';
  const canChoose = webInput ? guardianEligibleDomain(policy, processName) : guardianEligible(policy, processName);
  const [error, setError] = useState('');
  const [quitNotice, setQuitNotice] = useState('');
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const mounted = useRef(true);
  const copyTimerRef = useRef<number | null>(null);
  const prevKeyRef = useRef(key);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (prevKeyRef.current !== key) {
      prevKeyRef.current = key;
      setDraft(desk.drafts.current.get(key) ?? createDraft());
      setError('');
      setQuitNotice('');
      if (app) {
        showManual('');
        enter('');
      }
    }
  }, [key, app, desk.drafts]);

  const scheduleCopyReset = () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      if (mounted.current) setCopiedPrompt(false);
    }, 2500);
  };

  useEffect(() => {
    if (!row && !desk.busy && desk.data?.history.some((r) => r.own && r.id === draft.id)) {
      desk.drafts.current.delete(key);
      choose('', desk.data.history.find((r) => r.own && r.id === draft.id)!.key);
    }
  }, [desk.data, desk.busy, draft.id, desk.drafts, key, choose, row]);
  const busy = desk.busy;
  const minutes = Number(preset || custom);
  const maxMinutes = data?.maxMinutes ?? GUARDIAN_TEMP_MAX_MINUTES;
  const validDuration = Number.isInteger(minutes) && minutes >= GUARDIAN_TEMP_MIN_MINUTES && minutes <= maxMinutes;
  const hasQuota = Boolean(data && (data.unlimited || data.remaining > 0));
  const customInvalid = !preset && custom.trim() !== '' && !validDuration;
  const limit = row?.availableChars ?? 200;
  const length = [...reason].length;
  const canSupplement = row?.own && !row.supplementedAt && row.decision === 'need_info' && row.expires > now && limit > 0;
  const valid = Boolean(
    !desk.failure &&
    reason.trim() &&
    length <= limit &&
    (isQuitRequest
      ? !row
      : hasQuota &&
        data?.fresh !== false &&
        (row ? canSupplement : eligible && validDuration)),
  );
  const disabledHint = (() => {
    if (busy || valid || isQuitRequest) return '';
    if (desk.failure) return '审批服务未连接，请先刷新';
    if (!row && manual) return '请先点击「选择」确认输入的目标';
    if (!row && !app) return '请先选择要申请的应用或网站';
    if (!row && !eligible) return '当前目标不在可申请范围内';
    if (data?.fresh === false) return '等待桌面执行器同步用量';
    if (data && !hasQuota) return '今日额外额度已用完';
    if (!row && !validDuration) return `请输入 ${GUARDIAN_TEMP_MIN_MINUTES}–${maxMinutes} 之间的整数分钟`;
    if (!reason.trim()) return row ? '请填写补充理由' : '请填写申请理由';
    if (length > limit) return `理由超出 ${limit} 字上限`;
    return '';
  })();
  function update(fields: Partial<Draft>) {
    const next = { ...draft, ...fields, id: createDraft().id };
    desk.drafts.current.set(key, next);
    setDraft(next);
    setError('');
  }
  function application() {
    return { action: 'submit', id: draft.id, ...(domain ? { domain } : { app }), minutes, reason };
  }
  async function submit(query = false) {
    if (!request || busy || (!query && !valid)) return;
    setError('');
    setQuitNotice('');
    try {
      if (isQuitRequest && !row && !query) {
        const res = await request({ action: 'request_quit', reason: reason.trim() });
        const verdict = (res as any)?.result || res;
        if (verdict?.decision === 'approved') {
          desk.drafts.current.delete(key);
          setDraft(createDraft());
          setQuitNotice(
            `已批准并签发退出令（约 ${verdict.minutes || 10} 分钟有效）：${verdict.reason || '允许退出'}。现在可直接右键系统托盘「退出 VIGIL」确认退出。`,
          );
        } else if (verdict?.canConfirm) {
          setQuitNotice(
            `${verdict.reason || '当前不建议退出'}。如需继续，请由外部数字家长核对表现报告后调用 confirm（编号 ${verdict.id}）确认执行。`,
          );
        } else {
          setError(verdict?.reason || '提交退出申请失败');
        }
        return;
      }
      const id = row?.id ?? draft.id;
      await desk.run(
        () =>
          query
            ? request({ action: 'query', id })
            : request(row ? { action: 'supplement', id, reason } : application()),
        (result) => {
          const entry = result.history.find((r) => r.own && r.id === id);
          if (!entry) throw new Error('未能确认本次申请，请刷新记录');
          if (!query) desk.drafts.current.delete(key);
          if (mounted.current) choose('', entry.key);
        },
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : '连接中断，请查询原申请');
    }
  }
  return (
    <>
      {row ? (
        <>
          <header>
            <h3>
              {row.kind === 'domain' ? row.app : formatAppLabel(row.app)} · 申请 {row.requested} 分钟
            </h3>
            <em data-decision={row.error ? 'error' : row.decision}>{decisionLabel(row, now)}</em>
            {row.own && (
              <button className="btn btn-sm" disabled={busy} onClick={() => void submit(true)}>
                查询
              </button>
            )}
          </header>
          <small>
            {row.source}　·　{date(row.createdAt)}　·　{row.id}
          </small>
          {row.question && (
            <div className="record-step">
              <small>首次反馈 · {row.supplementedAt ? date(row.supplementedAt) + ' 已补充' : '待补充'}</small>
              <p>{row.question}</p>
            </div>
          )}
          <div className="record-step">
            <strong>外部助手</strong>
            　<small>{row.decidedAt && date(row.decidedAt)}</small>
            <p>{row.reason}</p>
            {row.decision === 'need_info' && (row.confirmExpiresAt ?? 0) > now && !row.grantUntil && (
              <button
                type="button"
                className="btn btn-sm"
                style={{ marginTop: 6 }}
                onClick={async () => {
                  const text = buildConfirmPromptForAgent({
                    id: row.id,
                    targetLabel: row.kind === 'domain' ? `网站 ${row.app}` : formatAppLabel(row.app),
                    teacherReason: row.reason,
                    minutes: row.requested,
                  });
                  try {
                    if (window.vigilDesktop?.copyText) await window.vigilDesktop.copyText(text);
                    else await copyBrowserText(text);
                    if (mounted.current) {
                      setCopiedPrompt(true);
                      scheduleCopyReset();
                    }
                  } catch {
                    setError('复制失败，请手动将申请编号 ' + row.id + ' 发给外部家长');
                  }
                }}
              >
                {copiedPrompt ? <Check size={13} /> : <Copy size={13} />}
                {copiedPrompt ? '已复制复核提示词 ✓' : '复制复核提示词发给外部家长（confirm）'}
              </button>
            )}
          </div>
          {row.minutes > 0 && (
            <div className="record-step">
              <strong>
                获批 {row.minutes} 分钟 ·{' '}
                {grantLabel(row, grants, now, runtime.watcherReady && runtime.signatureValid)}
              </strong>
              {row.issuedAt && row.grantUntil && (
                <p>
                  {date(row.issuedAt)} 签发　→　{date(row.grantUntil)} 截止
                </p>
              )}
              <small>
                执行器观测的前台时间　
                {row.observedSeconds === undefined ? '暂无样本' : duration(row.observedSeconds)}
              </small>
            </div>
          )}
          {row.decision === 'need_info' && !!row.confirmExpiresAt && (
            <p role="status">{row.confirmExpiresAt > now
              ? '等待助手确认 · 剩余 ' + duration(Math.ceil((row.confirmExpiresAt - now) / 1000))
              : '确认期限已过，请重新申请。'}</p>
          )}
          {row.decision === 'need_info' && !row.supplementedAt && (!row.confirmExpiresAt || row.expires > now) && (
            <p role="status">
              {row.expires <= now
                ? '补充期限已过，请重新申请。'
                : !row.own
                  ? '请由发起申请的设备或助手补充。'
                  : limit === 0
                    ? '累计理由已满，无法继续补充。'
                    : '可补充一次 · 剩余 ' + duration(Math.ceil((row.expires - now) / 1000))}
            </p>
          )}
          {!canSupplement && (
            <button className="btn btn-sm again" onClick={() => choose(row.kind === 'domain' ? 'web:' + row.app : row.app)}>
              再次申请
            </button>
          )}
        </>
      ) : (
        <>
          <h3>申请额外时间</h3>
          <small>
            本机检查额度，外部助手确认后生效。
            所有入口共享额外额度；已授权助手可申请规则外的有效应用或网站。
          </small>
        </>
      )}
      {(!row || canSupplement) && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <fieldset disabled={busy}>
            {!row && (
              <>
                <label htmlFor="guardian-target">应用或网站</label>
                <div className="request-options">
                  <select
                    id="guardian-target"
                    aria-label="受限应用或网站"
                    className="text-input"
                    value={manual || app}
                    onChange={(e) => {
                      const next = e.target.value;
                      enter('');
                      showManual(next.startsWith('*') ? next : '');
                      if (!next.startsWith('*')) choose(next);
                    }}
                  >
                    <option value="">选择受限应用或网站</option>
                    <option value="__quit_tray__">系统 · 退出 VIGIL 托盘（申请退出令）</option>
                    {apps.map((a) => (
                      <option key={a} value={a}>
                        {a.startsWith('web:') ? '网站 · ' + targetLabel(a) : targetLabel(a) + ' · ' + a}
                      </option>
                    ))}
                    <option value="*">输入其他进程名…</option>
                    <option value="*web">输入其他网站域名…</option>
                  </select>
                  {manual && (
                    <>
                      <input
                        aria-label={webInput ? '网站域名' : '进程名'}
                        className="text-input"
                        placeholder={webInput ? '例如 example.org' : '例如 steam.exe'}
                        value={processName}
                        onChange={(e) => enter(e.target.value)}
                      />
                      <button
                        className="btn btn-sm"
                        type="button"
                        disabled={!canChoose}
                        onClick={() => {
                          showManual('');
                          choose(webInput ? 'web:' + normalizeGuardianDomain(processName) : processName);
                        }}
                      >
                        选择
                      </button>
                    </>
                  )}
                </div>
                {((manual && processName && !canChoose) ||
                  (!manual && app && !eligible)) && <small>不在可申请范围内</small>}
                {!isQuitRequest && (
                  <>
                    <label>使用时长</label>
                    <div className="request-options">
                      {['5', '15', '30', ''].map((v) => (
                        <button
                          key={v}
                          type="button"
                          aria-pressed={preset === v}
                          className={'btn btn-sm ' + (preset === v ? 'btn-primary' : '')}
                          onClick={() => update({ preset: v })}
                        >
                          {v ? v + ' 分钟' : '自定义'}
                        </button>
                      ))}
                      {!preset && (
                        <input
                          type="number"
                          min={GUARDIAN_TEMP_MIN_MINUTES}
                          max={maxMinutes}
                          className="text-input"
                          placeholder={`${GUARDIAN_TEMP_MIN_MINUTES}–${maxMinutes} 分钟`}
                          aria-label="自定义分钟"
                          aria-invalid={customInvalid}
                          value={custom}
                          onChange={(e) => update({ custom: e.target.value })}
                        />
                      )}
                    </div>
                    {customInvalid && (
                      <p className="request-inline-hint is-error" role="alert">
                        请输入 {GUARDIAN_TEMP_MIN_MINUTES}–{maxMinutes} 之间的整数分钟
                      </p>
                    )}
                  </>
                )}
              </>
            )}
            <label>{row ? '补充理由' : isQuitRequest ? '退出理由' : '申请理由'}</label>
            {!row && !isQuitRequest && app && eligible && !manual && (
              <div className="request-quick-chips" role="group" aria-label="常用理由">
                {QUICK_REASONS.map((presetReason) => (
                  <button
                    key={presetReason}
                    type="button"
                    className="shield-reason-chip"
                    aria-pressed={reason.trim() === presetReason}
                    onClick={() => {
                      const trimmed = reason.trim();
                      if (!trimmed || QUICK_REASONS.includes(trimmed)) {
                        update({ reason: presetReason });
                      } else if (!trimmed.includes(presetReason)) {
                        update({ reason: `${trimmed}；${presetReason}` });
                      }
                    }}
                  >
                    {presetReason}
                  </button>
                ))}
              </div>
            )}
            <textarea
              className="text-input"
              rows={3}
              placeholder={
                row
                  ? '补充申请所需的信息…（Ctrl + Enter 提交）'
                  : isQuitRequest
                    ? '说明需要退出 VIGIL 托盘的原因（例如：测试结束，需要退出托盘）…'
                    : app
                      ? '说明要做什么，以及需要这些时间的原因…（Ctrl + Enter 提交）'
                      : '请先选择应用或网站'
              }
              disabled={!row && (!app || !!manual)}
              aria-label="申请理由"
              value={reason}
              onChange={(e) => update({ reason: e.target.value })}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  if (valid && !busy && !manual && !isQuitRequest) {
                    e.preventDefault();
                    void submit();
                  }
                }
              }}
            />
          </fieldset>
          {quitNotice && (
            <div role="status" className="desk-alert">
              {quitNotice}
            </div>
          )}
          <footer>
            <div className="request-footer-meta">
              <span className={length > limit ? 'too-long' : ''}>
                {row ? '本次补充 ' : ''}
                {length} / {limit} 字
              </span>
              {disabledHint && <span className="request-inline-hint">{disabledHint}</span>}
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              {!row && (isQuitRequest || (app && eligible)) && (
                <button
                  type="button"
                  className={isQuitRequest ? 'btn btn-primary' : 'btn'}
                  onClick={async () => {
                    const text = isQuitRequest
                      ? buildQuitPromptForAgent({ reason: reason.trim() })
                      : buildAccessPromptForAgent({
                          kind: domain ? 'domain' : 'app',
                          target: domain || app,
                          minutes: Number.isInteger(minutes) && minutes > 0 ? minutes : 15,
                          reason: reason.trim(),
                        });
                    try {
                      if (window.vigilDesktop?.copyText) await window.vigilDesktop.copyText(text);
                      else await copyBrowserText(text);
                      if (mounted.current) {
                        setCopiedPrompt(true);
                        setQuitNotice('已复制提示词！直接粘贴发给你的外部数字家长即可。');
                        scheduleCopyReset();
                      }
                    } catch {
                      if (mounted.current) setError('复制失败，请重试');
                    }
                  }}
                >
                  {copiedPrompt ? <Check size={14} /> : <Copy size={14} />}
                  {copiedPrompt ? '已复制提示词 ✓' : '复制提示词给外部家长'}
                </button>
              )}
              {!isQuitRequest && (
                <button className="btn btn-primary" disabled={busy || !valid || !!manual}>
                  {busy ? '处理中…' : row ? '提交补充' : '提交申请'}
                </button>
              )}
            </div>
          </footer>
        </form>
      )}
      {error && (
        <p role="alert" className="lg-alert-inline">
          {error}
        </p>
      )}
    </>
  );
}
