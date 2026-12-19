import { CompanionPanel, type PairingProps } from './CompanionPanel';
import { useCallback, useEffect, useRef, useState } from 'react';
import { normalizeProcessName } from '../engine/policy';
import { createClientMessageId } from '../engine/chatHelpers';
import type { GuardianOverview, PolicyConfig } from '../types';

const labels = { approved: '批准', partial: '部分批准', denied: '拒绝', need_info: '待补充', pending: '审批中' };
type Props = Partial<PairingProps> & {
  policy: PolicyConfig;
  hint?: string;
  request?: (input: unknown) => Promise<GuardianOverview>;
};

export function GuardianRequests({ policy, hint, request, manage, copy }: Props) {
  const apps = [...new Set([...(policy.blockedApps || []), ...policy.appGroups.flatMap(g => g.apps)]
    .map(normalizeProcessName).filter(Boolean))].sort();
  const [app, setApp] = useState('');
  const [preset, setPreset] = useState('15');
  const [custom, setCustom] = useState('');
  const [reason, setReason] = useState('');
  const [supplement, setSupplement] = useState('');
  const [data, setData] = useState<GuardianOverview>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const retry = useRef({ key: '', id: '' });
  const minutes = Number(preset || custom);
  const row = data?.history.find(r => r.own && r.id === supplement);
  const limit = row?.availableChars ?? 200;
  const length = [...reason].length;

  useEffect(() => { setApp(normalizeProcessName(hint || '')); setSupplement(''); }, [hint]);
  const run = useCallback(async (input: object) => {
    setBusy(true);
    setError('');
    try {
      if (!request) throw new Error('请使用配对的桌面客户端');
      setData(await request(input));
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : '请求失败，请刷新记录');
      return false;
    } finally { setBusy(false); }
  }, [request]);

  useEffect(() => { void run({ action: 'overview' }); }, [run]);
  useEffect(() => {
    if (busy || error || !data?.history.some(r => r.decision === 'pending')) return;
    const timer = setTimeout(() => void run({ action: 'overview' }), 3000);
    return () => clearTimeout(timer);
  }, [busy, data, error, run]);

  async function submit() {
    const key = JSON.stringify([app, minutes, reason]);
    if (key !== retry.current.key) retry.current = { key, id: createClientMessageId() };
    if (await run(row ? { action: 'supplement', id: row.id, reason } :
      { action: 'submit', id: retry.current.id, app, minutes, reason })) {
      retry.current.key = '';
      setReason('');
      setSupplement('');
    }
  }

  return <section className="guardian-requests">
    <header>
      <h2>申请与审批记录</h2>
      <button className="btn" disabled={busy} onClick={() => run({ action: 'overview' })}>刷新记录</button>
    </header>
    <p>{data ? `今日额外可用 ${data.remaining} / ${data.daily} 分钟` : '正在读取今日额度…'} · 由本机 Guardian 审批</p>
    {data?.background && <p role="status">独立后台运行中 · {data.fresh ? '执行器用量已同步' : '等待执行器新心跳，请稍后刷新'}。退出桌面后停止拦截与计时。</p>}
    <form onSubmit={e => { e.preventDefault(); void submit(); }}>
      {row ? <strong>补充申请 · {row.app} · {row.requested} 分钟 · {row.reason}</strong> :
        <div className="request-options">
          <select aria-label="受限应用" className="text-input" value={apps.includes(app) ? app : ''} onChange={e => setApp(e.target.value)}>
            <option value="">{apps.length ? '选择受限应用' : '暂无受限应用'}</option>
            {apps.map(a => <option key={a}>{a}</option>)}
          </select>
          {['5', '15', '30', ''].map(v => <button key={v} type="button" aria-pressed={preset === v}
            className={preset === v ? 'btn btn-primary' : 'btn'} onClick={() => setPreset(v)}>
            {v ? v + ' 分钟' : '自定义'}</button>)}
          {!preset && <input type="number" min={1} max={60} className="text-input" placeholder="1–60 分钟"
            aria-label="自定义分钟" value={custom} onChange={e => setCustom(e.target.value)} />}
        </div>}
      <textarea className="text-input" rows={3} placeholder="说明使用目的和所需时间" aria-label="申请理由"
        value={reason} onChange={e => setReason([...e.target.value].slice(0, limit).join(''))} />
      <footer>
        <span>{length} / {limit} 字</span>
        {row && <button className="btn" type="button" onClick={() => { setSupplement(''); setReason(''); }}>取消补充</button>}
        <button className="btn btn-primary" disabled={busy || !data?.remaining || !reason.trim() || length > limit ||
          (row ? row.expires <= Date.now() : !apps.includes(app) || !Number.isInteger(minutes) || minutes < 1 || minutes > 60)}>
          {busy ? '处理中…' : row ? '提交补充' : '提交申请'}</button>
      </footer>
    </form>
    {error && <p role="alert">{error} · 如已发送，请先刷新记录。</p>}
    {manage && copy && <CompanionPanel manage={manage} copy={copy} />}
    <h3>审批历史</h3>
    {data && !data.history.length && <p>尚无审批记录</p>}
    {data?.history.map((r, i) => {
      const expired = r.decision === 'need_info' && r.expires <= Date.now();
      return <article key={r.id + '-' + i}>
        <header><strong>{r.app} · 申请 {r.requested} 分钟</strong>
          <b>{r.error ? '审批异常' : expired ? '已过期' : labels[r.decision]}{r.minutes ? ' · ' + r.minutes + ' 分钟' : ''}</b>
        </header>
        <p>{r.reason}</p>
        <footer><small>{new Date(r.expires - 300000).toLocaleString()} · {r.own ? '本设备' : '其他入口'} · {r.id}</small>
          {r.own && r.decision === 'need_info' && !expired && <button className="btn" disabled={busy || !r.availableChars}
            onClick={() => { setSupplement(r.id); setReason(''); document.querySelector('.guardian-requests')?.scrollTo(0, 0); }}>
            {r.availableChars ? '补充理由' : '字数已满'}</button>}
          {r.own && <button className="btn" disabled={busy} onClick={() => run({ action: 'query', id: r.id })}>查询</button>}
        </footer>
      </article>;
    })}
  </section>;
}
