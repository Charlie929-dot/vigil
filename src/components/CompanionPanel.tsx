import { useCallback, useEffect, useRef, useState } from 'react';
import type { CompanionStatus } from '../types';

export interface PairingProps {
  manage: (input: unknown) => Promise<CompanionStatus>;
  copy: (text: string) => Promise<void>;
  standalone?: boolean;
}

export function CompanionPanel({ manage, copy, standalone = false }: PairingProps) {
  const [state, setState] = useState<CompanionStatus>();
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState(standalone);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    if (standalone) setOpen(true);
  }, [standalone]);

  const update = useCallback(
    async (action: string, id?: string, remote = false) => {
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
    },
    [manage, copy],
  );

  useEffect(() => {
    if (!open || busy) return;
    void update('list');
    const timer = setInterval(() => void update('list'), 3000);
    return () => clearInterval(timer);
  }, [open, busy, update]);

  if (state?.enabled === false)
    return <p role="status">外部伙伴已关闭。可在伙伴设置中开启，本机申请不受影响。</p>;
  const body = (
    <>
      <h3>邀请助手</h3>
      <p className="lg-subtext">复制邀请并发送给助手，3 分钟内在本机核对数字。新邀请会替换未使用的邀请。</p>
      <p className="lg-subtext">助手只能申请、补充和查询自己的请求。它无法查看截图或签发许可证。</p>
      {state?.localUrl && <p className="lg-status-line">本机专用入口 · {state.localUrl}</p>}
      <div className="request-options">
        <button className="btn btn-sm" disabled={busy || !state?.localUrl} onClick={() => update('invite')}>
          复制本机接入提示词
        </button>
        {state?.remote && (
          <button
            className="btn btn-sm"
            disabled={busy || !state.localUrl}
            onClick={() => update('invite', undefined, true)}
          >
            复制 Tailscale 接入提示词
          </button>
        )}
      </div>
      {state && !state.localUrl && (
        <p role="alert" className="lg-alert-inline">
          专用端口不可用，请检查外部伙伴监听端口设置。{state.listenError}
        </p>
      )}
      {state?.remote && <p className="lg-subtext">需自行配置 Serve · {state.remote}</p>}
      {(notice || state?.expires) && (
        <p role="status" className="lg-status-line">
          {notice} {state?.expires && '邀请有效至 ' + new Date(state.expires).toLocaleTimeString()}
        </p>
      )}
      {state?.pending.map((s) => (
        <article key={s.id}>
          <header>
            <strong>
              {s.name} · 核对码 {s.code}
              {s.status === 'approved' && ' · 等待领取'}
            </strong>
            <button className="btn btn-sm" disabled={busy} onClick={() => update('reject', s.id)}>
              拒绝
            </button>
            {s.status === 'pending' && (
              <button
                className="btn btn-primary btn-sm"
                disabled={busy}
                onClick={() => update('approve', s.id)}
              >
                核对无误，确认
              </button>
            )}
          </header>
        </article>
      ))}
      {state && <h3>已配对 · {state.active.length}</h3>}
      {state?.active.map((p) => (
        <article key={p.id}>
          <header>
            <strong>
              {p.name} · {p.id.slice(0, 8)}
            </strong>
            <button className="btn btn-sm" disabled={busy} onClick={() => update('revoke', p.id)}>
              撤销凭证
            </button>
          </header>
        </article>
      ))}
      {standalone && state && state.pending.length === 0 && state.active.length === 0 && (
        <p className="lg-subtext">暂无已连接的外部伙伴，点击上方按钮即可生成一次性邀请。</p>
      )}
    </>
  );

  if (standalone) {
    return <div className="lg-companion-panel">{body}</div>;
  }

  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>配对与管理助手（可选）</summary>
      {body}
    </details>
  );
}
