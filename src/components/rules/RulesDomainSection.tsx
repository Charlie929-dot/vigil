import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Globe, Plus, Undo2, X } from 'lucide-react';
import { isValidDomainHost } from '../../engine/policy';
import { normalizeDomainInput } from '../../engine/setupGuides';
import { candidateDomains, parseDomainBatch } from './rulesModel';
import type { DomainTarget, RulesFeedbackFn } from './rulesModel';
import type { RulesController } from './useRulesController';

type CandidateTarget = DomainTarget;

const TARGET_LABELS: Record<CandidateTarget, string> = {
  allowed: '始终允许',
  assistant: '助手联络',
  blocked: '专注期间暂缓',
};

export function RulesDomainSection({ c, feedback }: { c: RulesController; feedback: RulesFeedbackFn }) {
  const { isRemoteManaged, panelAnimClass, saving, stale, draft, domains, env } = c;
  const { config, invalid, reject, setInvalid } = draft;
  const { adoptCandidateDomain, applyDomainsToTarget, assistantDomains, handleRemoveDomain } = domains;
  const { onSubscribeVisitedHost, recentHostsSimulated, recentVisitedHosts, runtime } = env;

  const [showAdvancedDomains, setShowAdvancedDomains] = useState(false);
  const [newAllowDomain, setNewAllowDomain] = useState('');
  const [newAssistantDomain, setNewAssistantDomain] = useState('');
  const [newBlockDomain, setNewBlockDomain] = useState('');
  const [recordingDomainTarget, setRecordingDomainTarget] = useState<DomainTarget | null>(null);
  const [recordedDomains, setRecordedDomains] = useState<string[]>([]);
  const [candidateTarget, setCandidateTarget] = useState<CandidateTarget>('allowed');
  const [recentAdopted, setRecentAdopted] = useState<{ domain: string; target: CandidateTarget } | null>(null);
  const adoptTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (adoptTimerRef.current !== null) {
        window.clearTimeout(adoptTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (isRemoteManaged || saving || stale) {
      setRecordingDomainTarget(null);
      setRecordedDomains([]);
    }
  }, [isRemoteManaged, saving, stale]);

  useEffect(() => {
    if (!recordingDomainTarget || !onSubscribeVisitedHost || isRemoteManaged || saving || stale) {
      return;
    }
    return onSubscribeVisitedHost((rawHost) => {
      const clean = normalizeDomainInput(rawHost);
      if (!clean || !clean.includes('.') || !isValidDomainHost(clean)) return;
      if (clean === 'localhost' || clean === '127.0.0.1' || clean === '::1') return;
      const added = applyDomainsToTarget(recordingDomainTarget, [clean]);
      if (added.length > 0) {
        setRecordedDomains((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
      }
    });
  }, [recordingDomainTarget, onSubscribeVisitedHost, isRemoteManaged, saving, stale, applyDomainsToTarget]);

  const toggleDomainRecording = (target: DomainTarget) => {
    setInvalid(undefined);
    setRecordedDomains([]);
    setRecordingDomainTarget((prev) => (prev === target ? null : target));
  };

  const handleAddDomain = (target: DomainTarget, raw: string) => {
    const { valid, invalid: badTokens } = parseDomainBatch(raw);
    if (!valid.length) {
      return reject(target, '请输入有效域名，例如 example.com（多个可用空格或逗号分隔）');
    }
    const added = applyDomainsToTarget(target, valid);
    const setInput =
      target === 'allowed'
        ? setNewAllowDomain
        : target === 'assistant'
          ? setNewAssistantDomain
          : setNewBlockDomain;
    if (!added.length) {
      if (badTokens.length > 0) {
        setInput(badTokens.join(', '));
        return reject(target, `已有域名已跳过，以下格式无效：${badTokens.slice(0, 3).join('、')}`);
      }
      return reject(target, valid.length > 1 ? '输入的域名均已在此清单中' : '该域名已在此清单中');
    }
    if (badTokens.length > 0) {
      setInput(badTokens.join(', '));
      return reject(target, `已添加 ${added.length} 个，以下格式无效：${badTokens.slice(0, 3).join('、')}`);
    }
    setInput('');
  };

  const handleAdoptCandidate = (target: CandidateTarget, domain: string) => {
    adoptCandidateDomain(target, domain);
    setRecentAdopted({ domain, target });
    if (adoptTimerRef.current !== null) {
      window.clearTimeout(adoptTimerRef.current);
    }
    adoptTimerRef.current = window.setTimeout(() => {
      setRecentAdopted(null);
      adoptTimerRef.current = null;
    }, 5000);
  };

  const candidates = candidateDomains(recentVisitedHosts, config);
  const candidateHint = TARGET_LABELS[candidateTarget];
  return (
<>
          <section className={`card ${panelAnimClass}`} key="cat-domains" data-tour="rules-websites">
            <div className="card-header">
              <h2 className="card-title">
                <Globe size={17} />
                浏览器网页管控
              </h2>
              <span className={`chip ${runtime.extensionConnected ? 'chip-emerald' : ''}`}>
                {runtime.extensionConnected ? '扩展守护中 ✓' : '扩展未连接'}
              </span>
            </div>

            {!isRemoteManaged && (candidates.length > 0 || runtime.isDesktop) && (
              <div
                className="domain-candidates"
                data-tour="rules-domain-candidates"
                style={{ marginBottom: 12, paddingBottom: 12, borderBottom: '1px solid var(--border)' }}
              >
                <div className="domain-section-head" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <div className="field-label">
                    常访站点候选
                    {recentHostsSimulated && <span className="chip chip-brass" style={{ marginLeft: 6 }}>模拟候选</span>}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginLeft: 'auto' }}>
                    {(['allowed', 'assistant', 'blocked'] as const).map((target) => (
                      <button
                        key={target}
                        type="button"
                        className={`pill-choice sm ${candidateTarget === target ? 'active' : ''}`}
                        aria-pressed={candidateTarget === target}
                        onClick={() => setCandidateTarget(target)} data-tool="command"
                      >
                        {target === 'allowed' ? '纳入始终允许' : target === 'assistant' ? '纳入助手联络' : '纳入专注暂缓'}
                      </button>
                    ))}
                  </div>
                </div>
                {candidates.length === 0 ? (
                  <p className="lg-subtext" style={{ margin: '6px 0 0' }}>
                    连接浏览器扩展并浏览网页后，常访站点会自动出现在这里，点一下即可加入「{candidateHint}」。
                  </p>
                ) : (
                  <div className="domain-list-wrap" style={{ marginTop: 8 }}>
                    {candidates.map((domain) => (
                      <button
                        key={domain}
                        type="button"
                        className="pill-choice sm domain-candidate"
                        data-target={candidateTarget}
                        title={`加入「${candidateHint}」`}
                        onClick={() => handleAdoptCandidate(candidateTarget, domain)} data-tool="command"
                      >
                        <Plus size={11} />
                        {domain}
                      </button>
                    ))}
                  </div>
                )}
                {recentAdopted && (
                  <div className="domain-adopt-banner" role="status" aria-live="polite">
                    <span>
                      已将 <strong className="mono">{recentAdopted.domain}</strong> 加入「{TARGET_LABELS[recentAdopted.target]}」
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        handleRemoveDomain(recentAdopted.target, recentAdopted.domain);
                        setRecentAdopted(null);
                        if (adoptTimerRef.current !== null) {
                          window.clearTimeout(adoptTimerRef.current);
                          adoptTimerRef.current = null;
                        }
                      }} data-tool="command"
                    >
                      <Undo2 size={12} />
                      撤销
                    </button>
                  </div>
                )}
              </div>
            )}

            {recordingDomainTarget && (
              <div className="domain-record-banner" role="status">
                <span className="domain-record-dot" aria-hidden="true" />
                <span>
                  正在录制到「
                  {recordingDomainTarget === 'allowed'
                    ? '始终允许'
                    : recordingDomainTarget === 'assistant'
                      ? '助手联络'
                      : '专注暂缓'}
                  」· 切到浏览器访问网站即可自动添加
                  {recordedDomains.length > 0
                    ? `（已录 ${recordedDomains.length} 个，最新：${recordedDomains[recordedDomains.length - 1]}）`
                    : ''}
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setRecordingDomainTarget(null);
                    setRecordedDomains([]);
                  }} data-tool="command"
                >
                  停止录制
                </button>
              </div>
            )}

            <div className="domain-group">
              <div>
                <div className="domain-section-head">
                  <div className="field-label">
                    始终允许的学习与工作网站
                  </div>
                  {runtime.isDesktop && !isRemoteManaged && onSubscribeVisitedHost && (
                    <button
                      type="button"
                      className={`pill-choice sm ${recordingDomainTarget === 'allowed' ? 'active domain-record-btn-on' : ''}`}
                      onClick={() => toggleDomainRecording('allowed')} data-tool="command"
                    >
                      {recordingDomainTarget === 'allowed' ? '● 停止录制' : '● 录制网站'}
                    </button>
                  )}
                </div>
                <div className="domain-list-wrap" style={{ marginBottom: 8 }}>
                  {config.allowedDomains.length === 0 && (
                    <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>暂未添加</span>
                  )}
                  {config.allowedDomains.map((d) => (
                    <span
                      key={d}
                      className="domain-pill allow"
                      data-just-adopted={recentAdopted?.target === 'allowed' && recentAdopted.domain === d ? 'true' : undefined}
                    >
                      {d}
                      {!isRemoteManaged && (
                        <button
                          type="button"
                          aria-label={`移除 ${d}`}
                          onClick={() => handleRemoveDomain('allowed', d)} data-tool="command"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
                {!isRemoteManaged && (
                  <form
                    style={{ display: 'flex', gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleAddDomain('allowed', newAllowDomain);
                    }}
                  >
                    <input
                      className="text-input mono"
                      style={{ height: 34, fontSize: 12.5 }}
                      placeholder="添加允许网站，支持空格或逗号分隔多个，如 docs.python.org, github.com"
                      aria-invalid={invalid?.field === 'allowed'}
                      aria-describedby={invalid?.field === 'allowed' ? 'rule-feedback' : undefined}
                      value={newAllowDomain}
                      onChange={(e) => setNewAllowDomain(e.target.value)} data-tool="settings"
                    />
                    <button type="submit" className="btn btn-sm" data-tool="command">
                      <Plus size={13} />
                      允许
                    </button>
                    {feedback('allowed')}
                  </form>
                )}
              </div>

              <div style={{ paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                <div className="domain-section-head">
                  <div className="field-label">
                    助手联络域名（不限时，宵禁期间仍可访问）
                  </div>
                  {runtime.isDesktop && !isRemoteManaged && onSubscribeVisitedHost && (
                    <button
                      type="button"
                      className={`pill-choice sm ${recordingDomainTarget === 'assistant' ? 'active domain-record-btn-on' : ''}`}
                      onClick={() => toggleDomainRecording('assistant')} data-tool="command"
                    >
                      {recordingDomainTarget === 'assistant' ? '● 停止录制' : '● 录制网站'}
                    </button>
                  )}
                </div>
                <div className="domain-list-wrap" style={{ marginBottom: 8 }}>
                  <small style={{ width: '100%' }}>签署生效后无需再加到学习网站。网页应用按当前页面域名识别，跳转到其他域名时按新域名判断。</small>
                  {assistantDomains.length === 0 && (
                    <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>暂未配置</span>
                  )}
                  {assistantDomains.map((d) => (
                    <span
                      key={d}
                      className="domain-pill assistant"
                      data-just-adopted={recentAdopted?.target === 'assistant' && recentAdopted.domain === d ? 'true' : undefined}
                    >
                      {d}
                      {!isRemoteManaged && (
                        <button
                          type="button"
                          aria-label={`移除 ${d}`}
                          onClick={() => handleRemoveDomain('assistant', d)} data-tool="command"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
                {!isRemoteManaged && (
                  <form
                    style={{ display: 'flex', gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleAddDomain('assistant', newAssistantDomain);
                    }}
                  >
                    <input
                      className="text-input mono"
                      style={{ height: 34, fontSize: 12.5 }}
                      placeholder="添加助手联络域名，支持空格或逗号分隔多个"
                      aria-invalid={invalid?.field === 'assistant'}
                      aria-describedby={invalid?.field === 'assistant' ? 'rule-feedback' : undefined}
                      value={newAssistantDomain}
                      onChange={(e) => setNewAssistantDomain(e.target.value)} data-tool="settings"
                    />
                    <button type="submit" className="btn btn-sm" data-tool="command">
                      <Plus size={13} />
                      添加
                    </button>
                    {feedback('assistant')}
                  </form>
                )}
              </div>

              <div style={{ paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                <div className="domain-section-head">
                  <div className="field-label">
                    专注期间暂缓打开的网站
                  </div>
                  {runtime.isDesktop && !isRemoteManaged && onSubscribeVisitedHost && (
                    <button
                      type="button"
                      className={`pill-choice sm ${recordingDomainTarget === 'blocked' ? 'active domain-record-btn-on' : ''}`}
                      onClick={() => toggleDomainRecording('blocked')} data-tool="command"
                    >
                      {recordingDomainTarget === 'blocked' ? '● 停止录制' : '● 录制网站'}
                    </button>
                  )}
                </div>
                <div className="domain-list-wrap" style={{ marginBottom: 8 }}>
                  {config.blockedDomains.length === 0 && (
                    <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>暂未添加</span>
                  )}
                  {config.blockedDomains.map((d) => (
                    <span
                      key={d}
                      className="domain-pill block"
                      data-just-adopted={recentAdopted?.target === 'blocked' && recentAdopted.domain === d ? 'true' : undefined}
                    >
                      {d}
                      {!isRemoteManaged && (
                        <button
                          type="button"
                          aria-label={`移除 ${d}`}
                          onClick={() => handleRemoveDomain('blocked', d)} data-tool="command"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
                {!isRemoteManaged && (
                  <form
                    style={{ display: 'flex', gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleAddDomain('blocked', newBlockDomain);
                    }}
                  >
                    <input
                      className="text-input mono"
                      style={{ height: 34, fontSize: 12.5 }}
                      placeholder="添加暂缓网站，支持空格或逗号分隔多个，如 bilibili.com, youtube.com"
                      aria-invalid={invalid?.field === 'blocked'}
                      aria-describedby={invalid?.field === 'blocked' ? 'rule-feedback' : undefined}
                      value={newBlockDomain}
                      onChange={(e) => setNewBlockDomain(e.target.value)} data-tool="settings"
                    />
                    <button type="submit" className="btn btn-sm" data-tool="command">
                      <Plus size={13} />
                      暂缓
                    </button>
                    {feedback('blocked')}
                  </form>
                )}
              </div>

              <div style={{ paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                <button
                  type="button"
                  className="text-link"
                  aria-expanded={showAdvancedDomains}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  onClick={() => setShowAdvancedDomains((v) => !v)} data-tool="command"
                >
                  {showAdvancedDomains ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  {showAdvancedDomains ? '收起高级例外规则' : '高级：内嵌视频帧与窗口标题例外'}
                </button>

                <div className="rule-fold" data-open={showAdvancedDomains} inert={!showAdvancedDomains}>
                  <div className="rule-fold-inner">
                    <div
                      style={{
                        marginTop: 8,
                        fontSize: 12,
                        color: 'var(--ink-secondary)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div>
                        允许内嵌帧域名（如课程页内嵌视频）：
                        <span className="mono"> {config.allowedFrameDomains.join(', ') || '无'}</span>
                      </div>
                      <div>
                        窗口标题兜底关键词：
                        <span className="mono"> {config.allowedTitles.join(', ') || '无'}</span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>
</>
  );
}
