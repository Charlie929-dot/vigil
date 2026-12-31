import { CopySuccess, COPY_SUCCESS_MS } from './CopySuccess';
import { copyBrowserText } from '../engine/tourFrame';
import { useEffect, useState, useRef } from 'react';
import { Copy, Inbox, RefreshCw, Search, Settings, X } from 'lucide-react';
import '../styles/guardianReview.css';
import { buildAccessPromptForAgent, buildQuitPromptForAgent } from '../engine/agentPrompts';
import { GUARDIAN_TEMP_MAX_MINUTES, GUARDIAN_TEMP_MIN_MINUTES } from '../../server/limits.js';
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
import type { PolicyConfig, DesktopRuntimeStatus, TempGrant } from '../types';

type Props = {
  isActive?: boolean;
  desk: Desk;
  runtime: DesktopRuntimeStatus;
  policy: PolicyConfig;
  grants: TempGrant[];
  onOpenGuardianSettings?: () => void;
};
const RECORD_PAGE_SIZE = 40;
const requestDateFormatter = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
const date = (at: number) => requestDateFormatter.format(at);
function duration(seconds: number) {
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
type StatusFilter = 'all' | 'pending' | 'approved' | 'denied' | 'error';
const QUICK_REASONS = ['查一下工作资料', '回复一条重要消息', '快速保存收尾'];

function matchesStatusFilter(r: Entry, statusFilter: StatusFilter): boolean {
  if (statusFilter === 'all') return true;
  if (statusFilter === 'error') return !!r.error;
  if (r.error) return false;
  if (statusFilter === 'pending') return r.decision === 'pending' || r.decision === 'need_info';
  if (statusFilter === 'approved') return r.decision === 'approved' || r.decision === 'partial';
  return r.decision === 'denied';
}

export function GuardianRequests(props: Props) {
  const { isActive = true, desk, onOpenGuardianSettings } = props;
  const { selection, data, choose, failure } = desk;
  const [search, filter] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [visibleCount, setVisibleCount] = useState(RECORD_PAGE_SIZE);
  const [now, tick] = useState(Date.now);

  const { refresh } = desk;
  useEffect(() => {
    if (!isActive) return;
    void refresh();
  }, [isActive, refresh]);

  useEffect(() => {
    tick(Date.now());
  }, [data]);

  const hasActiveCountdown = Boolean(
    isActive &&
    data?.history.some(
      (r) =>
        (r.decision === 'need_info' && ((r.confirmExpiresAt ?? 0) > now || (!r.supplementedAt && r.expires > now))) ||
        (!r.revokedAt && (r.grantUntil ?? 0) > now),
    ),
  );

  useEffect(() => {
    if (!hasActiveCountdown) return;
    const id = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasActiveCountdown]);

  const entries =
    data?.history.filter((r) => matchesStatusFilter(r, statusFilter) && matchRecord(r, search, now)) || [];
  const selectedIndex = selection.key ? entries.findIndex((r) => r.key === selection.key) : -1;
  const selected = selectedIndex >= 0 ? entries[selectedIndex] : undefined;
  const row = selected ?? entries[0];
  const effectiveVisibleCount = selectedIndex >= visibleCount ? selectedIndex + 1 : visibleCount;
  const visibleEntries = entries.slice(0, effectiveVisibleCount);
  const hiddenEntryCount = Math.max(0, entries.length - visibleEntries.length);
  // A record opened from the launcher or Ctrl+K may be outside the current filters.
  const previousSelection = useRef(selection);
  useEffect(() => {
    if (previousSelection.current === selection) return;
    previousSelection.current = selection;
    if (selection.key && !selected) {
      filter('');
      setStatusFilter('all');
    }
  }, [selection, selected]);
  const list = useRef<HTMLDivElement>(null);
  const scrolledOnceRef = useRef(false);
  useEffect(() => {
    const shouldScroll = scrolledOnceRef.current || Boolean(selection.key);
    scrolledOnceRef.current = true;
    if (!shouldScroll) return;
    const frame = window.requestAnimationFrame(() => {
      list.current?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [row?.key, selection.app, selection.key]);

  if (selection.app && !selection.key)
    return (
      <section className="guardian-requests desk">
        <header className="desk-title">
          <h2>{selection.app === '__quit_tray__' ? '申请退出' : '申请额外时间'}</h2>
          <button className="btn btn-sm" onClick={() => choose()} data-tool="command">
            查看申请记录
          </button>
        </header>
        <div className="record-detail history-form">
          {failure && <div role="alert">{failure}</div>}
          <RequestForm {...props} />
        </div>
      </section>
    );
  return (
    <section className="guardian-requests desk">
      <header className="desk-title">
        <h2>申请记录</h2>
        <small>
          {data?.background ? (data.fresh ? '独立后台 · 用量已同步' : '独立后台 · 用量待同步') : '外部助手'}
        </small>
        <strong className="desk-quota-pill">
          {data ? `共 ${data.history.length} 条` : failure ? '读取失败' : '读取中…'}
        </strong>
        <button
          className="btn btn-sm"
          aria-label="刷新记录"
          title="刷新记录"
          disabled={desk.busy}
          onClick={() => void desk.refresh()} data-tool="command"
        >
          <RefreshCw size={15} />
        </button>
        {onOpenGuardianSettings && (
          <button className="btn btn-sm" aria-label="助手设置" title="助手设置" onClick={onOpenGuardianSettings} data-tool="command">
            <Settings size={15} />
          </button>
        )}
      </header>
      {(failure || data?.fresh === false) && (
        <div role="status" className="desk-alert">
          {failure || '用量尚未同步，许可状态可能有延迟。'}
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
              }} data-tool="search"
            />
            {search && (
              <button
                type="button"
                className="record-search-clear"
                aria-label="清空搜索"
                title="清空搜索"
                onClick={() => filter('')} data-tool="command"
              >
                <X size={12} />
              </button>
            )}
          </label>
          <div className="record-filter-pills" role="group" aria-label="按审批状态筛选">
            {(
              [
                ['all', '全部'],
                ['pending', '待处理'],
                ['approved', '已批'],
                ['denied', '已拒'],
                ['error', '异常'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className="record-filter-pill"
                aria-pressed={statusFilter === value}
                onClick={() => setStatusFilter(value)} data-tool="command"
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
            {visibleEntries.map((r) => (
              <button key={r.key} aria-current={r.key === row?.key} onClick={() => choose('', r.key)} data-tool="command">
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
            {hiddenEntryCount > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                style={{ marginTop: 8, textAlign: 'center' }}
                onClick={() => setVisibleCount((n) => n + RECORD_PAGE_SIZE)}
                data-tool="command"
              >
                加载更多（剩余 {hiddenEntryCount} 条）
              </button>
            )}
          </div>
        </aside>
        <div className="record-detail" key={row?.key ?? 'empty'}>
          {row ? (
            <RecordDetail row={row} grants={props.grants} runtime={props.runtime} now={now} />
          ) : (
            <div className="history-empty" role="status">
              <Inbox size={32} />
              <h3>
                {!data
                  ? failure
                    ? '记录读取失败'
                    : '正在读取记录…'
                  : data.history.length
                    ? '没有匹配记录'
                    : '暂无申请记录'}
              </h3>
              {data?.history.length ? (
                <button
                  className="btn btn-sm"
                  onClick={() => {
                    filter('');
                    setStatusFilter('all');
                  }} data-tool="command"
                >
                  清除筛选
                </button>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function RecordDetail({ row, grants, runtime, now }: Pick<Props, 'grants' | 'runtime'> & { row: Entry; now: number }) {
  return (
    <>
      <header>
        <h3>{row.kind === 'domain' ? row.app : formatAppLabel(row.app)}</h3>
        <em data-decision={row.error ? 'error' : row.decision}>{decisionLabel(row, now)}</em>
      </header>
      <small>
        {row.source} · {date(row.createdAt)}
      </small>
      <dl className="history-summary">
        <div>
          <dt>申请时长</dt>
          <dd>{row.requested} 分钟</dd>
        </div>
        <div>
          <dt>获批时长</dt>
          <dd>{row.minutes ? row.minutes + ' 分钟' : '—'}</dd>
        </div>
        <div>
          <dt>目标类型</dt>
          <dd>{row.kind === 'domain' ? '网站' : '应用'}</dd>
        </div>
      </dl>
      {row.question && (
        <div className="record-step">
          <small>首次反馈 · {row.supplementedAt ? date(row.supplementedAt) + ' 已补充' : '待补充'}</small>
          <p>{row.question}</p>
        </div>
      )}
      <div className="record-step">
        <strong>审批反馈</strong>　<small>{row.decidedAt && date(row.decidedAt)}</small>
        <p>{row.reason || '暂无反馈'}</p>
      </div>
      {row.minutes > 0 && (
        <div className="record-step">
          <strong>
            获批 {row.minutes} 分钟 · {grantLabel(row, grants, now, runtime.watcherReady && runtime.signatureValid)}
          </strong>
          {row.issuedAt && row.grantUntil && (
            <p>
              {date(row.issuedAt)} 签发　→　
              {row.revokedAt ? `${date(row.revokedAt)} 已收回` : `${date(row.grantUntil)} 截止`}
            </p>
          )}
          <small className="history-observed">
            执行器观测的前台时间　
            {row.observedSeconds === undefined ? '暂无样本' : duration(row.observedSeconds)}
          </small>
        </div>
      )}
      {row.decision === 'need_info' && !!row.confirmExpiresAt && (
        <p role="status">
          {row.confirmExpiresAt > now
            ? '等待助手确认 · 剩余 ' + duration(Math.ceil((row.confirmExpiresAt - now) / 1000))
            : '确认期限已过。'}
        </p>
      )}
      <small>申请编号　{row.id}</small>
    </>
  );
}

function RequestForm({ desk, policy }: Props) {
  const { data, selection, request, choose } = desk;
  const app = selection.app;
  const isQuitRequest = app === '__quit_tray__';
  const domain = app.startsWith('web:') ? app.slice(4) : '';
  const apps = [...new Set([...requestTargets(policy), ...(isQuitRequest ? [] : [app])].filter(Boolean))];
  const eligible = isQuitRequest
    ? true
    : domain
      ? guardianEligibleDomain(policy, domain)
      : guardianEligible(policy, app);
  const key = draftKey(app);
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
    }, COPY_SUCCESS_MS);
  };

  useEffect(() => {
    if (!desk.busy && desk.data?.history.some((r) => r.own && r.id === draft.id)) {
      desk.drafts.current.delete(key);
      choose('', desk.data.history.find((r) => r.own && r.id === draft.id)!.key);
    }
  }, [desk.data, desk.busy, draft.id, desk.drafts, key, choose]);
  const busy = desk.busy;
  const minutes = Number(preset || custom);
  const maxMinutes = data?.maxMinutes ?? GUARDIAN_TEMP_MAX_MINUTES;
  const validDuration = Number.isInteger(minutes) && minutes >= GUARDIAN_TEMP_MIN_MINUTES && minutes <= maxMinutes;
  const hasQuota = Boolean(data);
  const customInvalid = !preset && custom.trim() !== '' && !validDuration;
  const limit = 200;
  const length = [...reason].length;
  const valid = Boolean(
    !desk.failure &&
      reason.trim() &&
      length <= limit &&
      (isQuitRequest || (hasQuota && data?.fresh !== false && eligible && validDuration)),
  );
  const disabledHint = (() => {
    if (busy || valid || isQuitRequest) return '';
    if (desk.failure) return '审批数据读取失败，请先刷新';
    if (manual) return '请先点击「选择」确认输入的目标';
    if (!app) return '请先选择要申请的应用或网站';
    if (!eligible) return '当前目标不在可申请范围内';
    if (data?.fresh === false) return '等待桌面执行器同步用量';
    if (!validDuration) return `请输入 ${GUARDIAN_TEMP_MIN_MINUTES}–${maxMinutes} 之间的整数分钟`;
    if (!reason.trim()) return '请填写申请理由';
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
  async function submit() {
    if (!request || busy || !valid) return;
    setError('');
    setQuitNotice('');
    try {
      if (isQuitRequest) {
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
      const id = draft.id;
      await desk.run(
        () => request(application()),
        (result) => {
          const entry = result.history.find((r) => r.own && r.id === id);
          if (!entry) throw new Error('未能确认本次申请，请刷新记录');
          desk.drafts.current.delete(key);
          if (mounted.current) choose('', entry.key);
        },
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : '连接中断，请查询原申请');
    }
  }
  return (
    <>
      <small>
        本机检查规则，外部助手确认后生效，不设每日额外额度。已授权外部助手可直接签发或提前收回规则内及规则外的有效应用或网站。
      </small>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <fieldset disabled={busy}>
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
                }} data-tool="settings"
              >
                <option value="__quit_tray__" data-tool="command">系统 · 退出 VIGIL 托盘（申请退出令）</option>
                {apps.map((a) => (
                  <option key={a} value={a} data-tool="command">
                    {a.startsWith('web:') ? '网站 · ' + targetLabel(a) : targetLabel(a) + ' · ' + a}
                  </option>
                ))}
                <option value="*" data-tool="command">输入其他进程名…</option>
                <option value="*web" data-tool="command">输入其他网站域名…</option>
              </select>
              {manual && (
                <>
                  <input
                    aria-label={webInput ? '网站域名' : '进程名'}
                    className="text-input"
                    placeholder={webInput ? '例如 example.org' : '例如 steam.exe'}
                    value={processName}
                    onChange={(e) => enter(e.target.value)} data-tool="settings"
                  />
                  <button
                    className="btn btn-sm"
                    type="button"
                    disabled={!canChoose}
                    onClick={() => {
                      showManual('');
                      choose(webInput ? 'web:' + normalizeGuardianDomain(processName) : processName);
                    }} data-tool="command"
                  >
                    选择
                  </button>
                </>
              )}
            </div>
            {((manual && processName && !canChoose) || (!manual && app && !eligible)) && (
              <small>不在可申请范围内</small>
            )}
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
                      onClick={() => update({ preset: v })} data-tool="command"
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
                      onChange={(e) => update({ custom: e.target.value })} data-tool="settings"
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
          <label>申请理由</label>
          {!isQuitRequest && (
            <div className="request-quick-chips" role="group" aria-label="常用理由">
              {QUICK_REASONS.map((presetReason) => {
                const chipDisabled = !app || !eligible || !!manual;
                return (
                  <button
                    key={presetReason}
                    type="button"
                    className="shield-reason-chip"
                    disabled={chipDisabled}
                    aria-pressed={!chipDisabled && reason.trim() === presetReason}
                    onClick={() => {
                      const trimmed = reason.trim();
                      if (!trimmed || QUICK_REASONS.includes(trimmed)) {
                        update({ reason: presetReason });
                      } else if (!trimmed.includes(presetReason)) {
                        update({ reason: `${trimmed}；${presetReason}` });
                      }
                    }} data-tool="command"
                  >
                    {presetReason}
                  </button>
                );
              })}
            </div>
          )}
          <textarea
            className="text-input"
            rows={3}
            placeholder={
              isQuitRequest
                ? '说明需要退出 VIGIL 托盘的原因（例如：测试结束，需要退出托盘）…'
                : app
                  ? '说明要做什么，以及需要这些时间的原因…（Ctrl + Enter 提交）'
                  : '请先选择应用或网站'
            }
            disabled={!app || !!manual}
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
            }} data-tool="settings"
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
              {length} / {limit} 字
            </span>
            <span className="request-inline-hint" aria-live="polite">
              {disabledHint || '\u00A0'}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            {(isQuitRequest || (app && eligible)) && (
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
                      setQuitNotice('请将提示词粘贴发给外部数字家长。');
                      scheduleCopyReset();
                    }
                  } catch {
                    if (mounted.current) setError('复制失败，请重试');
                  }
                }} data-tool="command"
              >
                {copiedPrompt ? <CopySuccess /> : <><Copy size={14} />复制提示词给外部家长</>}
              </button>
            )}
            {!isQuitRequest && (
              <button className="btn btn-primary" disabled={busy || !valid || !!manual} data-tool="command">
                {busy ? '处理中…' : '提交申请'}
              </button>
            )}
          </div>
        </footer>
      </form>
      {error && (
        <p role="alert" className="lg-alert-inline">
          {error}
        </p>
      )}
    </>
  );
}
