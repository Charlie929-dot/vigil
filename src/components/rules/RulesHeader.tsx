import { useEffect, useState } from 'react';
import { ChevronDown, FilePenLine, LoaderCircle, Lock, MessageSquare, ShieldCheck, Undo2 } from 'lucide-react';
import { RuleInbox } from '../RuleInbox';
import { agentLabel } from '../RuleGuide';
import type { RulesController } from './useRulesController';

export function RulesHeader({ c }: { c: RulesController }) {
  const {
    activeGrant,
    autoCopiedProposal,
    canSign,
    changes,
    collaborators,
    commit,
    draft,
    error,
    expanded,
    isRemoteManaged,
    localGuardian,
    nowDate,
    onAskGuardian,
    onCopyText,
    onOpenCompanions,
    policyDigest,
    resetDraft,
    review,
    revision,
    ruleDesk,
    runtime,
    saving,
    selectPeer,
    setDraft,
    setError,
    setReview,
    signer,
    stale,
    success,
    waiting,
  } = c;
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  useEffect(() => {
    if (!draft || changes.length <= 1 || saving) {
      setConfirmDiscard(false);
    }
  }, [draft, changes.length, saving]);

  return (
<>
      <header className="rule-console" data-signed={success}>
        <div className="rule-status">
          <div className="rule-identity" role="status">
            <span className="rule-seal" key={success ? 'signed' : 'status'}>
              {saving ? (
                <LoaderCircle className="rule-spin" />
              ) : isRemoteManaged ? (
                <Lock />
              ) : draft || !runtime.signatureValid ? (
                <FilePenLine />
              ) : (
                <ShieldCheck />
              )}
            </span>
            <div>
              <strong>
                {saving
                  ? localGuardian ? '正在提交提案…' : '正在签名并验证…'
                  : stale
                    ? '规则已更新，请重新编辑'
                    : success
                      ? '已签名并生效'
                      : draft
                        ? `草稿 · ${changes.length} 项变更`
                        : isRemoteManaged
                          ? localGuardian
                            ? '守护者保护中'
                            : '当前规则只读保护'
                          : '编辑守护规则'}
              </strong>
              <small>
                {!runtime.signatureValid || !policyDigest
                  ? '签名未验证，暂时无法提交'
                  : draft && !stale
                    ? `签名前仍执行第 ${revision} 版`
                    : `已验签 · 第 ${revision} 版 · ${policyDigest.slice(0, 10)}`}
              </small>
            </div>
          </div>
          {draft ? (
            <div className="rule-actions">
              {!stale && (
                <button
                  className="btn btn-sm"
                  disabled={saving}
                  onClick={() => {
                    if (draft.steps.length === 1) return resetDraft();
                    setDraft({ ...draft, steps: draft.steps.slice(0, -1) });
                    setError('');
                  }} data-tool="command"
                >
                  <Undo2 size={14} />
                  撤销
                </button>
              )}
              {confirmDiscard && changes.length > 1 ? (
                <span className="rule-inline-confirm" role="group" aria-label="确认放弃草稿">
                  <button
                    type="button"
                    className="btn btn-sm rule-btn-danger"
                    disabled={saving}
                    onClick={() => {
                      setConfirmDiscard(false);
                      resetDraft();
                    }} data-tool="command"
                  >
                    确认放弃（{changes.length} 项）
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={saving}
                    onClick={() => setConfirmDiscard(false)} data-tool="command"
                  >
                    取消
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={saving}
                  onClick={() => {
                    if (changes.length > 1) setConfirmDiscard(true);
                    else resetDraft();
                  }} data-tool="command"
                >
                  放弃草稿
                </button>
              )}
              {!stale && (
                <button
                  className="btn btn-primary btn-sm"
                  disabled={saving}
                  aria-expanded={expanded}
                  aria-controls="rule-review"
                  onClick={() => setReview(!review)} data-tool="command"
                >
                  {review ? '继续编辑' : '核对变更'}
                  <ChevronDown size={14} />
                </button>
              )}
            </div>
          ) : isRemoteManaged ? (
            <div className="rule-actions">
              <button
                className="btn btn-primary btn-sm"
                onClick={() => onAskGuardian('我想调整一下应用组或休息时段，可以帮我看下吗？')} data-tool="command"
              >
                <MessageSquare size={14} />
                {localGuardian ? '申请额外时长' : '申请调整'}
              </button>
            </div>
          ) : (
            <span className="rule-hint">
              {localGuardian ? '核对变更后，交给助手签署' : '可跨分类编辑，核对后统一签名生效'}
            </span>
          )}
        </div>
        <div className="rule-fold" id="rule-review" data-open={expanded} inert={!expanded}>
          <div className="rule-review">
            <ol>
              {changes.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ol>
            {activeGrant && <p>重新签名会结束当前应用组加时。</p>}
            {error && <p role="alert">{error}</p>}
            <div className="rule-actions">
              {localGuardian && collaborators.length > 1 && (
                <select aria-label="签署助手" className="text-input" value={signer?.id ?? ''}
                  onChange={e => selectPeer(e.target.value)} data-tool="settings">
                  <option value="" data-tool="command">选择签署助手</option>
                  {collaborators.map(p => <option key={p.id} value={p.id} data-tool="command">{agentLabel(p.id, p.name)} · {p.id.slice(0, 8)}</option>)}
                </select>
              )}
              {localGuardian && !collaborators.length ? (
                onOpenCompanions ? <button className="btn btn-primary" onClick={onOpenCompanions} data-tool="command">设置外部助手</button>
                  : <p>请先在本机桌面端开启规则协作</p>
              ) : (
                <button className="btn btn-primary" disabled={!canSign || !!(localGuardian &&
                  (!signer || waiting || ruleDesk?.busy || ruleDesk?.failure))} onClick={commit} data-tool="command">
                  <ShieldCheck size={16} />
                  {localGuardian ? waiting ? '已有提案待签署' : signer ? '交给 ' + agentLabel(signer.id, signer.name) + ' 签署' : '提交提案'
                    : saving ? '正在签名…' : '签名并应用'}
                </button>
              )}
            </div>
          </div>
        </div>
      </header>

      {ruleDesk && <RuleInbox desk={ruleDesk} copy={onCopyText} hasDraft={!!draft} onSetup={onOpenCompanions} now={nowDate.getTime()} autoCopiedId={autoCopiedProposal} />}
</>
  );
}
