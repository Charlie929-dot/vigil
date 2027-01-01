import { CopySuccess, COPY_SUCCESS_MS } from './CopySuccess';
import { agentLabel } from './RuleGuide';
import { useEffect, useRef, useState } from 'react';
import type { Desk } from '../engine/guardianDesk';
import type { RuleProposal } from '../types';

const labels = {
  applied: '已签名并应用', rejected: '已拒绝', withdrawn: '已撤回',
  expired: '已过期', stale: '原规则已更新，提案失效',
};

export function ruleSignPrompt(id: string) {
  return '请用 VIGIL 的 vigil_request 调用 {"action":"rules"}，核对我提交的提案 ' + id +
    ' 与现行规则。若同意，请调用 {"action":"approve_rules","id":"' + id +
    '"} 签署，若有疑问请先和我讨论。请告诉我处理结果。';
}

export function RuleInbox({ desk, onSetup, hasDraft, now, copy, autoCopiedId }: {
  desk: Desk;
  copy: (text: string) => Promise<void>;
  onSetup?: () => void;
  hasDraft: boolean;
  now: number;
  autoCopiedId?: string;
}) {
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [confirmAcceptId, setConfirmAcceptId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<{ id: string; kind: 'accept' | 'dismiss' } | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!hasDraft) setConfirmAcceptId(null);
  }, [hasDraft]);

  async function copyRequest(id: string) {
    setError('');
    try {
      await copy(ruleSignPrompt(id));
      setCopied(id);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied((curr) => (curr === id ? '' : curr));
        copyTimerRef.current = null;
      }, COPY_SUCCESS_MS);
    } catch {
      setError('复制失败，请直接让助手查看待签提案。');
    }
  }
  const rows = desk.data?.ruleProposals;
  const open = rows?.filter(p => p.status === 'pending') ?? [];
  const latest = rows?.find(p => p.status !== 'pending');
  const enabled = desk.data?.rulePartners?.length ?? desk.peers?.active.some(p => p.rules);
  async function decide(row: RuleProposal, accept: boolean) {
    if (!desk.request || desk.busy) return;
    setError('');
    setConfirmAcceptId(null);
    setBusyAction({ id: row.id, kind: accept ? 'accept' : 'dismiss' });
    try {
      await desk.run(() => desk.request!({
        action: accept ? 'approve_rules' : 'dismiss_rules', id: row.id, peerId: row.peerId,
      }), result => {
        const ticket = result.ruleProposals?.find(p => p.id === row.id);
        if (!ticket || ticket.status === 'pending' || (accept && ticket.status !== 'applied')) {
          throw new Error('未确认处理结果，请刷新后核对。');
        }
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '处理未完成，请刷新核对');
      void desk.refresh();
    } finally {
      setBusyAction(null);
    }
  }
  return (
    <section className="rule-inbox" aria-label="规则协作" data-pending={open.length > 0 ? 'true' : 'false'}>
      <div className="rule-actions rule-inbox-bar">
        <span>{desk.failure || (!desk.data ? '正在读取提案…' : !rows
          ? '当前服务不支持规则协作，请更新并重启守护服务。'
          : enabled ? '你和助手都可以提出修改。另一方同意后，Guardian 核对原版并签名。'
          : onSetup ? '可以先编辑草稿。提交前，请连接助手并为它开启「规则协作」。'
          : '请在本机桌面端为已连接的助手开启「规则协作」。')}</span>
        {desk.failure ? <button className="btn btn-sm" onClick={desk.refresh} data-tool="command">重试</button>
          : onSetup && rows && <button className="btn btn-sm" onClick={onSetup} data-tool="command">{enabled ? '管理助手' : '设置外部助手'}</button>}
      </div>
      {error && <p role="alert">{error}</p>}
      {open.map(row => {
        const incoming = row.from === 'agent';
        const expired = row.expires <= now;
        return <article key={row.id} className="rule-proposal-card" data-incoming={incoming}>
          <div className="rule-proposal-head">
            <strong>{incoming ? agentLabel(row.peerId, row.name) + ' 提出了修改' : '等待 ' + agentLabel(row.peerId, row.name) + ' 签署'}</strong>
            <small>助手 {row.peerId.slice(0, 8)} · 第 {row.revision} 版 · {expired ? '已过期' : new Date(row.expires).toLocaleTimeString() + ' 前有效'}</small>
          </div>
          {row.reason && <p className="rule-proposal-reason">{row.reason}</p>}
          <ul className="rule-proposal-changes">{row.changes.map((line, i) => <li key={i}>{line}</li>)}</ul>
          {!incoming && <p className="rule-proposal-note" role={autoCopiedId === row.id ? 'status' : undefined}>
            {autoCopiedId === row.id
              ? '签署提示词已复制，粘贴发给助手即可。服务重启后需重新提交。'
              : '助手需主动查询提案。可复制提示词发给它，服务重启后需重新提交。'}
          </p>}
          {incoming && hasDraft && <p className="rule-proposal-note">应用后当前草稿会失效。请先核对草稿。</p>}
          {!expired && <div className="rule-actions">
            {!incoming && <button className="btn btn-sm" onClick={() => copyRequest(row.id)} data-tool="command">
              {copied === row.id ? <CopySuccess /> : autoCopiedId === row.id ? '再次复制' : '复制签署提示词'}
            </button>}
            <button className="btn btn-sm" disabled={desk.busy} onClick={() => decide(row, false)} data-tool="command">
              {busyAction?.id === row.id && busyAction.kind === 'dismiss'
                ? (incoming ? '拒绝中…' : '撤回中…')
                : (incoming ? '拒绝' : '撤回提案')}
            </button>
            {incoming && (
              hasDraft && confirmAcceptId === row.id ? (
                <span className="rule-inline-confirm" role="group" aria-label="确认覆盖草稿并应用提案">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={desk.busy || !!desk.failure}
                    onClick={() => decide(row, true)} data-tool="command"
                  >
                    {busyAction?.id === row.id && busyAction.kind === 'accept' ? '应用中…' : '确认覆盖草稿并应用'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={desk.busy}
                    onClick={() => setConfirmAcceptId(null)} data-tool="command"
                  >
                    取消
                  </button>
                </span>
              ) : (
                <button
                  className="btn btn-primary btn-sm"
                  disabled={desk.busy || !!desk.failure}
                  onClick={() => {
                    if (hasDraft) setConfirmAcceptId(row.id);
                    else void decide(row, true);
                  }} data-tool="command"
                >
                  {busyAction?.id === row.id && busyAction.kind === 'accept' ? '应用中…' : '同意并应用'}
                </button>
              )
            )}
          </div>}
        </article>;
      })}
      {latest && latest.status !== 'pending' && <small role="status" className="rule-inbox-latest">
        {agentLabel(latest.peerId, latest.name)} · {labels[latest.status]}{latest.appliedRevision && ' · 第 ' + latest.appliedRevision + ' 版'}
      </small>}
    </section>
  );
}
