import {AgentAlias} from './RuleGuide';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  MessageSquareText,
  Plug,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserCheck,
} from 'lucide-react';
import type { CompanionStatus } from '../types';
import { goalSyncPrompt } from '../engine/exploration';
import { companionLastSeen } from '../engine/companionView';

export interface PairingProps {
  manage: (input: unknown) => Promise<CompanionStatus>;
  copy: (text: string) => Promise<void>;
  standalone?: boolean;
  remoteMode?: boolean;
  expectedRemote?: string;
  expectedPort?: number;
  onStatusChange?: (status: CompanionStatus) => void;
  advancedOpen?: boolean;
  onAdvancedOpenChange?: (open: boolean) => void;
  advancedExtra?: ReactNode;
}

export function CompanionPanel({
  manage,
  copy,
  standalone = false,
  remoteMode,
  expectedRemote,
  expectedPort,
  onStatusChange,
  advancedOpen,
  onAdvancedOpenChange,
  advancedExtra,
}: PairingProps) {
  const [state, setState] = useState<CompanionStatus>();
  const [name, setName] = useState('');
  const [method, setMethod] = useState<'mcp' | 'http'>('mcp');
  const [stdio, useStdio] = useState(false);
  const [remember, setRemember] = useState(false);
  const [notice, setNotice] = useState('');
  const [noticeTone, setNoticeTone] = useState<'ok' | 'err'>('ok');
  const [copiedAction, setCopiedAction] = useState('');
  const [revokeConfirmId, setRevokeConfirmId] = useState('');
  const [open, setOpen] = useState(standalone);
  const [connectOpen, setConnectOpen] = useState(true);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const advancedRef = useRef<HTMLDetailsElement>(null);
  const autoCollapsed = useRef(false);
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  useEffect(() => {
    if (standalone) setOpen(true);
  }, [standalone]);

  useEffect(() => {
    return () => {
      ++seq.current;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setNotice('');
  }, [remoteMode, expectedRemote, expectedPort, state?.remote, state?.localUrl]);

  const flashCopied = (key: string) => {
    setCopiedAction(key);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedAction('');
    }, 2000);
  };

  const update = useCallback(
    async (action: string, id?: string, remote = false, mcpName = '') => {
      const mcp = !!mcpName;
      const current = ++seq.current;
      if (action !== 'list') {
        setBusy(true);
        setRevokeConfirmId('');
      }
      try {
        const { prompt, ...next } = await manage({
          action,
          id,
          remote,
          ...(remote || action === 'verify' ? { expectedRemote } : {}),
          ...(mcp ? { transport: stdio ? 'mcp' : 'http-mcp', name: mcpName, remember: stdio && remember } : {}),
        });
        if (current !== seq.current) return;
        setState(next);
        onStatusChangeRef.current?.(next);
        if (action !== 'list') setNoticeTone('ok');
        if (action.startsWith('relay_')) {
          setNotice(action === 'relay_refresh' ? '已重新检查本机证书和 SSH 配置。' : action === 'relay_stop' ? '中继已关闭' : '已请求启动，请查看中继状态。');
        } else if (prompt) {
          await copy(prompt);
          if (current !== seq.current) return;
          flashCopied(mcp ? 'mcp' : 'prompt');
          setNotice(
            mcp
              ? '已复制 MCP 配置，请在 3 分钟内连接并核对 6 位数字。' +
                (stdio && !remember ? '适配器退出后需重新配对。' : '确认后持续有效。')
              : '已复制 HTTP 接入提示词。发给助手，等它出现在「待确认配对」后核对 6 位数字。',
          );
        } else if (action === 'open_join' || action === 'close_join') {
          setNotice(next.joinUntil ? '等待申请，请核对双方数字。' : '已关闭并取消待领取的主动申请。');
        } else if (action === 'verify_local') {
          setNotice('本机专用端口测试通过。助手在线状态请查看最后通信时间。');
        } else if (action === 'verify') {
          setNotice('Serve 转发检测通过，已指向本机专用入口。');
        } else if (action === 'approve') {
          setNotice('已确认。需要领取凭证的助手请再次调用 pair。');
        } else if (action === 'reject') {
          setNotice('已拒绝该配对请求。');
        } else if (action === 'enable_goals' || action === 'disable_goals') {
          setNotice(action === 'enable_goals' ? '已允许该助手写入今日小目标。' : '已关闭该助手的目标写入权限。');
        } else if (action === 'enable_emergency' || action === 'disable_emergency') {
          setNotice(action === 'enable_emergency' ? '已授权该助手处理应急申请；批准后临时放行全部应用与网站。' : '已关闭该助手的应急审批和新的预授权。');
        } else if (action === 'enable_rules') {
          setNotice('已开启规则协作，可在「守护规则」与该助手协同修改规则。');
        } else if (action === 'disable_rules') {
          setNotice('已关闭规则协作，相关待签提案已失效。');
        } else if (action === 'revoke') {
          setNotice('已撤销该助手凭证，需重新配对后才能继续使用。');
        }
      } catch (e) {
        if (current === seq.current) {
          setNoticeTone('err');
          setNotice(e instanceof Error ? e.message : '管理请求失败');
        }
      } finally {
        if (action !== 'list') setBusy(false);
      }
    },
    [manage, copy, expectedRemote, stdio, remember],
  );

  useEffect(() => {
    if (!open || busy) return;
    let stopped = false;
    let timer: number | undefined;
    const refresh = async () => {
      await update('list');
      if (!stopped) timer = window.setTimeout(refresh, 3000);
    };
    void refresh();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [open, busy, update]);

  // Keep the first-run pairing form open; fold it once assistants are connected.
  useEffect(() => {
    if (!state) return;
    const count = state.active.length;
    if (count > 0 && !autoCollapsed.current) {
      autoCollapsed.current = true;
      setConnectOpen(false);
    } else if (count === 0 && autoCollapsed.current) {
      autoCollapsed.current = false;
      setConnectOpen(true);
    }
  }, [state]);

  if (state?.enabled === false) {
    return null;
  }

  const remote = remoteMode ?? !!state?.remote;
  const ready =
    !!state?.localUrl &&
    (!remote ||
      (!!state.remote &&
        (expectedRemote === undefined || expectedRemote === state.remote) &&
        (!expectedPort || state.localUrl === 'http://127.0.0.1:' + expectedPort)));

  const relay = state?.relay;
  const running = relay && ['starting', 'online', 'retry'].includes(relay.phase);
  const activeCount = state?.active.length ?? 0;
  const pendingCount = state?.pending.length ?? 0;
  const hasGoalWriters = state?.active.some((p) => p.goals) ?? false;
  const hasRuleCollaborators = state?.active.some((p) => p.rules !== undefined) ?? false;
  const openNetwork = () => {
    if (advancedRef.current) advancedRef.current.open = true;
    onAdvancedOpenChange?.(true);
    requestAnimationFrame(() => advancedRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  };
  const advancedControlled = advancedOpen !== undefined;
  const hasAdvanced = Boolean(advancedExtra) || Boolean(state?.localUrl);
  const relayStatus = relay
    ? ({
        off: '已关闭',
        missing: '配置不完整',
        starting: '正在连接',
        online: '转发已建立',
        retry: '等待重连',
      }[relay.phase])
    : '';

  const advancedSettings = (
    <div className="companion-advanced-body">
      {advancedExtra}
      {state?.localUrl && (
        <section className="companion-advanced-card" aria-label="连接诊断">
          <div className="companion-advanced-head">
            <strong>连接诊断</strong>
            <span className="lg-field-hint">
              {state.remote ? 'Tailscale · ' + state.remote : '未配置 Tailscale'}
            </span>
          </div>
          <div className="companion-route">
            <span>本机入口</span>
            <code>{state.localUrl}</code>
          </div>
          {!state.remote && (
            <span className="lg-field-hint">仅本机可用；跨设备请先配置 Tailscale Serve 或加密隧道。</span>
          )}
          <div className="companion-advanced-actions">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => update('verify_local')}>
              测试本机专用端口
            </button>
            {remote && ready && (
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => update('verify')}>
                <RefreshCw size={12} />
                检测 Serve 转发
              </button>
            )}
          </div>

          {relay && (
            <div className="companion-relay">
              <div className="companion-advanced-head">
                <strong>VIGIL Connect{relay.demo && ' · 模拟'}</strong>
                <span className="lg-field-hint">{relayStatus}</span>
              </div>
              <span className="lg-field-hint companion-break">{relay.address}</span>
              {relay.phase === 'retry' && (
                <span className="lg-field-hint">第 {relay.attempts} / 6 次重试</span>
              )}
              {relay.error && <span role="alert" className="companion-alert">{relay.error}</span>}
              <div className="companion-advanced-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy || relay.expired || relay.phase === 'missing'}
                  onClick={() => update(running ? 'relay_stop' : 'relay_start')}
                >
                  {running ? '关闭中继' : '开启中继'}
                </button>
                {relay.demo && running && (
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={() => update('relay_demo')}>
                    {relay.phase === 'retry' ? '模拟恢复' : '模拟断线'}
                  </button>
                )}
              </div>
              <details className="companion-mini-details">
                <summary>证书管理与接入条件</summary>
                {relay.expiry && (
                  <p>
                    证书最早到期日 {new Date(relay.expiry).toLocaleDateString()}
                    {relay.expiry - Date.now() < 14 * 86400000 && ' · 请尽快更新'}
                  </p>
                )}
                <p>仅本次桌面会话有效。需配置 SSH 主机 vigil-relay-host 和 ~/.ssh/vigil-connect。助手端仍需启动隧道并配对。</p>
                <div className="companion-advanced-actions">
                  <button type="button" className="btn btn-sm" disabled={busy || running} onClick={() => update('relay_refresh')}>
                    重新检查证书
                  </button>
                </div>
                <p>主机 SHA-256 · {relay.hostFingerprint || '未加载'}</p>
                <p>助手 SHA-256 · {relay.fingerprint || '未加载'}</p>
                <p>更新前关闭中继，在证书目录替换 host.crt、host.key 和 agent.crt，核对指纹后重新开启。不要发送私钥。</p>
              </details>
            </div>
          )}

          <details className="companion-mini-details">
            <summary>多路径与自托管中继</summary>
            <p>
              stdio 适配器使用 VIGIL_SERVER_URL 配对。将同一服务的备用地址按顺序填入 VIGIL_COMPANION_ROUTES，以逗号分隔，最多 3 个。
              支持 Tailscale HTTPS 和本机回环地址。设置 VIGIL_COMPANION_DISCOVER=1 可通过 pair 查看候选 Serve 地址，核实后手动添加。HTTPS 主地址仅可搭配 HTTPS 备用地址。自托管中继需在两端启动 connect.mjs，准备 SSH 主机与双向 TLS 证书。调用 pair 查看当前路径。
            </p>
            {state.bridgeKey && (
              <p>
                本次服务公钥 · VIGIL_BRIDGE_KEY
                <br />
                <code className="companion-break">{state.bridgeKey}</code>
              </p>
            )}
          </details>

          <details className="companion-mini-details">
            <summary>允许助手主动申请（3 分钟）</summary>
            <div className="companion-mini-body">
              <span className="lg-field-hint">
                开放后 3 分钟内，助手可主动发起配对申请，仍需你在上方核对 6 位数字后确认。
              </span>
              {state.joinUntil && (
                <span className="lg-field-hint companion-break">
                  开放至 {new Date(state.joinUntil).toLocaleTimeString()} · 助手端配置 VIGIL_COMPANION_JOIN=1、VIGIL_COMPANION_NAME 和 VIGIL_SERVER_URL，调用 pair。
                </span>
              )}
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => update(state.joinUntil ? 'close_join' : 'open_join')}
              >
                {state.joinUntil ? '关闭并取消主动申请' : '允许助手主动申请 3 分钟'}
              </button>
            </div>
          </details>
        </section>
      )}
    </div>
  );

  const body = (
    <div className="companion-stack">
      {(notice || state?.expires) && (
        <div
          role="status"
          className={`soft-banner ${noticeTone === 'err' ? 'tone-crimson' : 'tone-emerald'}`}
          style={{ fontSize: 12, padding: '8px 12px' }}
        >
          {notice}
          {state?.expires && ` 邀请有效至 ${new Date(state.expires).toLocaleTimeString()}`}
        </div>
      )}

      {pendingCount > 0 && (
        <div className="companion-group">
          <div className="companion-group-head">
            <span className="companion-group-title">
              待确认配对
              <span className="chip chip-brass">{pendingCount}</span>
            </span>
          </div>
          <div className="companion-card-list">
            {state!.pending.map((s) => (
              <article key={s.id} className="companion-agent-card is-pending">
                <div className="companion-agent-main">
                  <div className="companion-agent-title">
                    <strong>{s.name}</strong>
                    <span className="companion-code-pill mono">核对码 {s.code}</span>
                  </div>
                  <div className="lg-field-hint">
                    {s.status === 'approved'
                      ? '已确认，等待助手领取凭证…'
                      : s.reverse
                        ? '助手主动申请 · 请核对 6 位数字，确认后可代办放行与退出申请。'
                        : '请核对助手端的 6 位数字。配对后默认允许写入今日小目标，可单独关闭。'}
                  </div>
                </div>
                <div className="companion-agent-actions">
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={() => update('reject', s.id)}>
                    拒绝
                  </button>
                  {s.status === 'pending' && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy}
                      onClick={() => update('approve', s.id)}
                    >
                      <Check size={13} />
                      确认配对
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        </div>
      )}

      {activeCount > 0 && (
        <div className="companion-group">
          <div className="companion-group-head">
            <span className="companion-group-title">
              <UserCheck size={14} />
              已配对助手
              <span className="chip chip-emerald">{activeCount}</span>
            </span>
          </div>

          <div className="companion-card-list">
            {state!.active.map((p) => {
              const presence = companionLastSeen(p.lastSeen);
              const legacy = p.goals === undefined && p.emergency === undefined && p.rules === undefined;
              const route = p.reportedRoute === 'serve'
                ? '经 Tailscale'
                : p.reportedRoute === 'loopback'
                  ? '经本机或隧道'
                  : '';
              return (
                <article
                  key={p.id}
                  className={`companion-agent-card is-active ${presence.online ? 'is-online' : 'is-offline'}`}
                >
                  <div className="companion-agent-main">
                    <div className="companion-agent-title">
                      <span
                        className={`agent-live-dot companion-presence-dot ${presence.online ? '' : 'is-off'}`}
                        aria-hidden="true"
                      />
                      <AgentAlias id={p.id} name={p.name} />
                      <span className={`chip companion-status-chip ${presence.online ? 'chip-emerald' : ''}`}>
                        {presence.online ? '在线' : '离线'}
                      </span>
                      {legacy && <span className="chip companion-status-chip">旧版凭证</span>}
                    </div>
                    <small
                      className="companion-agent-sub"
                      title={`助手编号 ${p.id.slice(0, 8)} · 最后通信 ${presence.full}${p.reportedRoute ? ` · 报告${p.reportedRoute === 'serve' ? '经 Tailscale' : '经本机或隧道'}` : ''}`}
                    >
                      {presence.label}
                      {route && ` · ${route}`}
                    </small>
                  </div>
                  <div className="companion-agent-actions">
                    {p.goals !== undefined && (
                      <label
                        className="companion-rule-toggle"
                        title="允许该助手新增、追加、移动或删除自己创建的目标与条目；看不到你手动添加的目标、进度或历史"
                      >
                        <input
                          type="checkbox"
                          className="switch-input"
                          checked={p.goals}
                          disabled={busy}
                          onChange={() => update(p.goals ? 'disable_goals' : 'enable_goals', p.id)}
                        />
                        写入今日小目标
                      </label>
                    )}
                    {p.emergency !== undefined && (
                      <label
                        className="companion-rule-toggle"
                        title="允许该助手读取应急申请与理由、确认收件、批准或拒绝，以及签发或撤回离线单项预授权。批准后临时放行全部应用与网站。关闭不影响该助手的普通心跳与强制守护。"
                      >
                        <input
                          type="checkbox"
                          className="switch-input"
                          checked={p.emergency}
                          disabled={busy}
                          onChange={() => update(p.emergency ? 'disable_emergency' : 'enable_emergency', p.id)}
                        />
                        应急审批
                      </label>
                    )}
                    {p.rules !== undefined && (
                      <label className="companion-rule-toggle" title="允许该助手读取并协作修改守护规则">
                        <input
                          type="checkbox"
                          className="switch-input"
                          checked={p.rules}
                          disabled={busy}
                          onChange={() => update(p.rules ? 'disable_rules' : 'enable_rules', p.id)}
                        />
                        <span>规则协作</span>
                      </label>
                    )}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm companion-revoke-btn"
                      disabled={busy}
                      title="撤销凭证"
                      onClick={() => setRevokeConfirmId(p.id)}
                    >
                      <Trash2 size={13} />
                      撤销
                    </button>
                  </div>
                  {legacy && (
                    <p className="companion-legacy-hint">
                      旧版共享凭证没有独立权限。撤销后重新配对，即可按助手分别设置权限。
                    </p>
                  )}
                  {revokeConfirmId === p.id && (
                    <div className="companion-revoke-confirm" role="alert">
                      <span>
                        撤销后该助手立即失效，需要重新配对；已签发的临时许可仍按原到期时间失效。
                      </span>
                      <div className="companion-revoke-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setRevokeConfirmId('')}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn btn-vermilion btn-sm"
                          disabled={busy}
                          onClick={() => void update('revoke', p.id)}
                        >
                          确认撤销
                        </button>
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>

          {(hasGoalWriters || hasRuleCollaborators) && (
            <div className="companion-group-foot">
              {hasGoalWriters && (
                <button
                  type="button"
                  className="btn btn-sm companion-sync-btn"
                  onClick={async () => {
                    try {
                      await copy(goalSyncPrompt);
                      flashCopied('goal-sync');
                    } catch {
                      setNoticeTone('err');
                      setNotice('复制失败，请按 F1 打开「同步今日目标」手动复制。');
                    }
                  }}
                >
                  {copiedAction === 'goal-sync' ? (
                    <>
                      <Check size={13} />
                      已复制目标同步提示词
                    </>
                  ) : (
                    <>
                      <Copy size={13} />
                      复制目标同步提示词
                    </>
                  )}
                </button>
              )}
              {hasRuleCollaborators && (
                <div className="companion-perm-hint">
                  <ShieldCheck size={13} aria-hidden="true" />
                  <span>仅建议为可信助手开启「规则协作」；助手提出的规则修改仍需你本人确认后才生效。</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {!state?.listenError && (
        <details
          className="companion-connect-card"
          open={connectOpen}
          onToggle={(e) => setConnectOpen(e.currentTarget.open)}
        >
          <summary className="companion-connect-head">
            <div className="companion-connect-title">
              <strong>连接新助手</strong>
              <span className="lg-field-hint">
                {activeCount > 0
                  ? '为另一个可信助手复制配置，3 分钟内完成配对'
                  : '复制一次配置给助手，3 分钟内完成配对'}
              </span>
            </div>
            <span className="companion-summary-side">
              <span className={`chip ${remote ? 'chip-emerald' : ''}`}>
                {remote ? '经 Tailscale' : '本机连接'}
              </span>
              <ChevronDown size={15} className="companion-chevron" aria-hidden="true" />
            </span>
          </summary>

          <div className="companion-connect-body">
            {!ready ? (
              <div className="soft-banner tone-brass companion-inline-banner">
                <span>
                  {remote ? '尚未填写 Tailscale Serve 地址，请先在网络设置中完成。' : '等待本机专用端口就绪…'}
                </span>
                {remote && (
                  <button type="button" className="btn btn-sm" onClick={openNetwork}>
                    去设置
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="companion-method-grid" role="radiogroup" aria-label="接入方式">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={method === 'mcp'}
                    className={`companion-method-card ${method === 'mcp' ? 'is-active' : ''}`}
                    onClick={() => setMethod('mcp')}
                  >
                    <span className="companion-method-title">
                      <Plug size={14} />
                      MCP 直连
                      <em>推荐</em>
                    </span>
                    <span className="companion-method-desc">复制配置粘贴到助手的 MCP 设置。</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={method === 'http'}
                    className={`companion-method-card ${method === 'http' ? 'is-active' : ''}`}
                    onClick={() => setMethod('http')}
                  >
                    <span className="companion-method-title">
                      <MessageSquareText size={14} />
                      HTTP 接入提示词
                    </span>
                    <span className="companion-method-desc">不能配 MCP 时，复制提示词让助手自行接入。</span>
                  </button>
                </div>

                {method === 'mcp' ? (
                  <div className="companion-config-panel">
                    <div className="companion-subtabs" role="group" aria-label="MCP 连接方式">
                      <button
                        type="button"
                        className={`pill-choice sm ${!stdio ? 'active' : ''}`}
                        aria-pressed={!stdio}
                        onClick={() => useStdio(false)}
                      >
                        HTTP 直连
                      </button>
                      <button
                        type="button"
                        className={`pill-choice sm ${stdio ? 'active' : ''}`}
                        aria-pressed={stdio}
                        onClick={() => useStdio(true)}
                      >
                        stdio 适配器
                      </button>
                    </div>
                    <p className="lg-field-hint" style={{ margin: 0 }}>
                      {stdio
                        ? '仅用于只支持 stdio 的客户端；需 Node.js 20.8+，远程使用时需准备适配器文件。'
                        : '配置含一次性密钥，只粘贴到可信助手的 MCP 设置；连接后核对 6 位数字。'}
                    </p>
                    <div className="companion-connect-row">
                      <input
                        className="text-input"
                        aria-label="助手名称"
                        placeholder="助手名称，如 Claude Code"
                        value={name}
                        maxLength={48}
                        onChange={(e) => setName(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy || !name.trim()}
                        onClick={() => update('invite', undefined, remote, name)}
                      >
                        {copiedAction === 'mcp' ? <Check size={13} /> : <Copy size={13} />}
                        {copiedAction === 'mcp'
                          ? '已复制 ✓'
                          : stdio
                            ? '复制 stdio 配置'
                            : '复制 MCP 配置'}
                      </button>
                    </div>
                    {stdio && (
                      <label className="companion-rule-toggle" style={{ fontSize: 12 }}>
                        <input
                          type="checkbox"
                          className="switch-input"
                          checked={remember}
                          onChange={(e) => setRemember(e.target.checked)}
                        />
                        <span>重启后保持配对（凭证加密保存在助手设备）</span>
                      </label>
                    )}
                  </div>
                ) : (
                  <div className="companion-config-panel">
                    <p className="lg-field-hint" style={{ margin: 0 }}>
                      提示词含一次性配对密钥，只发给可信助手，不要发到公开频道。
                    </p>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      style={{ alignSelf: 'flex-start' }}
                      disabled={busy}
                      onClick={() => update('invite', undefined, remote)}
                    >
                      {copiedAction === 'prompt' ? <Check size={13} /> : <Copy size={13} />}
                      {copiedAction === 'prompt' ? '已复制 ✓' : '复制 HTTP 接入提示词'}
                    </button>
                  </div>
                )}

                <ol className="companion-flow" aria-label="配对步骤">
                  <li><span>1</span>把配置发给助手</li>
                  <li><span>2</span>助手连接后，在「待确认配对」核对 6 位数字</li>
                  <li><span>3</span>点「确认配对」完成连接</li>
                </ol>
              </>
            )}
          </div>
        </details>
      )}

      {hasAdvanced && (
        <details
          ref={advancedRef}
          className="companion-advanced"
          open={advancedControlled ? advancedOpen : undefined}
          onToggle={(e) => {
            if (advancedControlled) onAdvancedOpenChange?.(e.currentTarget.open);
          }}
        >
          <summary>连接地址与网络诊断</summary>
          {advancedSettings}
        </details>
      )}
    </div>
  );

  if (standalone) {
    return <div className="lg-companion-panel is-modern">{body}</div>;
  }

  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>配对与管理助手（可选）</summary>
      {body}
    </details>
  );
}
