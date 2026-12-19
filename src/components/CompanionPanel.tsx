import { useCallback, useEffect, useRef, useState } from 'react';
import type { CompanionStatus } from '../types';

export interface PairingProps {
  manage: (input: unknown) => Promise<CompanionStatus>;
  copy: (text: string) => Promise<void>;
}

export function CompanionPanel({ manage, copy }: PairingProps) {
  const [state, setState] = useState<CompanionStatus>();
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  const update = useCallback(async (action: string, id?: string, remote = false) => {
    const current = ++seq.current;
    if (action !== 'list') setBusy(true);
    try {
      const { prompt, ...next } = await manage({ action, id, remote });
      if (current !== seq.current) return;
      setState(next);
      if (prompt) {
        await copy(prompt);
        setNotice('已复制一次性邀请。请核对助手显示的数字后再确认。');
      } else if (action === 'approve') setNotice('已确认，等待助手领取凭证。');
      else if (action === 'reject') setNotice('已拒绝。');
      else if (action === 'revoke') setNotice('已撤销凭证。');
    } catch (e) {
      if (current === seq.current) setNotice(e instanceof Error ? e.message : '管理请求失败');
    } finally {
      if (action !== 'list') setBusy(false);
    }
  }, [manage, copy]);

  useEffect(() => {
    if (!open || busy) return;
    void update('list');
    const timer = setInterval(() => void update('list'), 3000);
    return () => clearInterval(timer);
  }, [open, busy, update]);

  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>配对与管理助手（可选）</summary>
    <p>每个助手单独邀请。仅能申请、补充和查询自己的请求。新邀请会替换尚未使用的邀请。</p>
    <div className="request-options">
      <button className="btn" disabled={busy || !state?.localUrl} onClick={() => update('invite')}>复制本机接入提示词</button>
      {state?.remote && <button className="btn" disabled={busy || !state.localUrl}
        onClick={() => update('invite', undefined, true)}>复制 Tailscale 接入提示词</button>}
    </div>
    {state && !state.localUrl && <p role="alert">专用端口不可用，请检查 companionPort 后重启。</p>}
    {state?.remote && <p>需自行配置 Serve · {state.remote}</p>}
    <p role="status">{notice} {state?.expires && '邀请有效至 ' + new Date(state.expires).toLocaleTimeString()}</p>
    {state?.pending.map(s => <article key={s.id}>
      <header><strong>{s.name} · 核对码 {s.code}{s.status === 'approved' && ' · 等待领取'}</strong>
        <button className="btn" disabled={busy} onClick={() => update('reject', s.id)}>拒绝</button>
        {s.status === 'pending' && <button className="btn btn-primary" disabled={busy}
          onClick={() => update('approve', s.id)}>核对无误，确认</button>}
      </header>
    </article>)}
    {state?.active.map(p => <article key={p.id}>
      <header><strong>{p.name} · {p.id.slice(0, 8)}</strong>
        <button className="btn" disabled={busy} onClick={() => update('revoke', p.id)}>撤销凭证</button>
      </header>
    </article>)}
  </details>;
}
