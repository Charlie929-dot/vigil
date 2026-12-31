import { scrollBehavior } from '../engine/motion';
import { AgentAlias } from './RuleGuide';
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  Check,
  ChevronDown,
  Copy,
  Plug,
  RefreshCw,
  Trash2,
  UserCheck,
} from 'lucide-react';
import type { CompanionStatus, GoalPlaybookStyle, GoalScope, RuleScope } from '../types';
import { buildGoalSyncPrompt, GOAL_PLAYBOOK_PRESETS } from '../engine/exploration';
import { GOAL_PLAYBOOK_MAX_CUSTOM_LENGTH } from '../../server/limits.js';
import { companionLastSeen, effectiveRuleScope, isCompanionOnline, pairingPermissions, reconnectPrompt, replacementState } from '../engine/companionView';
import { preferences } from '../engine/tourFrame';
import '../styles/guardianReview.css';

export interface PairingProps {
  manage: (input: unknown) => Promise<CompanionStatus>;
  copy: (text: string) => Promise<void>;
  simulated: boolean;
  standalone?: boolean;
  paused?: boolean;
  remoteMode?: boolean;
  expectedRemote?: string;
  expectedPort?: number;
  onStatusChange?: (status: CompanionStatus) => void;
  advancedOpen?: boolean;
  onAdvancedOpenChange?: (open: boolean) => void;
  advancedExtra?: ReactNode;
}

type Diag = { tone: 'ok' | 'err'; text: string };

type PairingPermissions = ReturnType<typeof pairingPermissions>;
const permissionLabels = [
  ['attachments', '目标资料', '可读取关联资料（包括文件夹今后新增的文件），并写入资料副本。'],
  ['emergency', '应急审批', '可独立批准紧急申请，临时放行全部应用与网站。'],
] as const;

interface InviteOptions {
  permissions?: PairingPermissions;
  since?: number;
  remote?: boolean;
  assistantName?: string;
  mcpName?: string;
  transport?: 'mcp' | 'http-mcp';
  remember?: boolean;
}

interface ReplaceTarget {
  id: string;
  name: string;
  existingPending: string[];
  approvedId?: string;
}

const fullAccessNotice = '可查看和修改手写目标、其他助手的目标、备注和进度，移入或恢复已删除项，并读取关联专注记录与轮次备注。每次工具调用都会分享今日目标和备注。关闭后无法收回已分享的数据。';

function GoalRange({ value, onChange, pairing, disabled }: {
  value: GoalScope;
  onChange: (scope: GoalScope) => void;
  pairing?: boolean;
  disabled: boolean;
}) {
  return <label className="companion-perm-text">
    <span className="companion-perm-name">{pairing ? '连接后的目标管理' : '管理范围'}</span>
    <select value={value} disabled={disabled} className="btn btn-sm"
      onChange={event => onChange(event.target.value === 'all' ? 'all' : 'off')} data-tool="settings">
      <option value="all" data-tool="command">全部目标</option>
      {pairing && <option value="off" data-tool="command">关闭</option>}
    </select>
    <span className="companion-perm-desc">
      {value === 'all' ? fullAccessNotice
        : '助手不能读写目标或查看专注记录。'}
    </span>
  </label>;
}

function RuleRange({ value, onChange, pairing, disabled, saved }: {
  value: RuleScope;
  onChange: (scope: RuleScope) => void;
  pairing?: boolean;
  disabled: boolean;
  saved?: boolean;
}) {
  return <label className="companion-perm-text">
    <span className="companion-perm-name">
      {pairing ? '连接后的规则权限' : '规则权限'}
      {saved && (
        <span className="companion-saved-pill" role="status">
          <Check size={11} /> 已保存
        </span>
      )}
    </span>
    <select value={value} disabled={disabled} className="btn btn-sm" aria-label={pairing ? '连接后的规则权限' : '规则权限'}
      onChange={event => onChange(event.target.value as RuleScope)} data-tool="settings">
      <option value="auto" data-tool="command">助手自主调整</option>
      <option value="collab" data-tool="command">需我确认</option>
      <option value="off" data-tool="command">关闭</option>
    </select>
    <span className="companion-perm-desc">
      {value === 'auto'
        ? '助手可直接调整应用组、网站、时段、宵禁与拦截文案并立即生效，无需你逐次确认，变更记入专注回顾。'
        : value === 'collab'
          ? '助手可读取规则字段 schema 并提交修改提案，仍需你确认后生效。'
          : '助手不能查看或修改守护规则。'}
    </span>
  </label>;
}

function clockLabel(timestamp: number) {
  return new Date(timestamp).toLocaleTimeString();
}

function remainingLabel(timestamp: number, now: number) {
  const seconds = Math.max(0, Math.ceil((timestamp - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function agentLabel(peer: { id: string; name: string }) {
  try {
    return preferences.getItem('agent-alias:' + peer.id) || peer.name || '助手';
  } catch {
    return peer.name || '助手';
  }
}

export function CompanionPanel({
  manage,
  copy,
  simulated,
  standalone = false,
  paused = false,
  remoteMode,
  expectedRemote,
  expectedPort,
  onStatusChange,
  advancedOpen,
  onAdvancedOpenChange,
  advancedExtra,
}: PairingProps) {
  const descriptionId = useId();
  const [state, setState] = useState<CompanionStatus>();
  const [choices, setChoices] = useState<Record<string, PairingPermissions>>({});
  const [, tick] = useState(0);
  const [name, setName] = useState('');
  const [stdio, useStdio] = useState(false);
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState('');
  const [diag, setDiag] = useState<Diag>();
  const [copiedAction, setCopiedAction] = useState('');
  const [revokeConfirmId, setRevokeConfirmId] = useState('');
  const [connectOpen, setConnectOpen] = useState<boolean | null>(null);
  const [replaceFor, setReplaceFor] = useState<ReplaceTarget | null>(null);
  const [open, setOpen] = useState(standalone);
  const [busyKey, setBusyKey] = useState('');
  const [savedKey, setSavedKey] = useState('');
  const [playbookStyle, setPlaybookStyle] = useState<GoalPlaybookStyle>('balanced');
  const [playbookCustom, setPlaybookCustom] = useState('');
  const playbookTouchedRef = useRef(false);
  const seq = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const savedTimerRef = useRef<number | null>(null);
  const advancedRef = useRef<HTMLDetailsElement>(null);
  const connectRef = useRef<HTMLElement>(null);
  const verifyRef = useRef<HTMLDivElement>(null);
  const lastPendingRef = useRef(0);
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;
  const stateRef = useRef(state);
  stateRef.current = state;
  const replaceRef = useRef(replaceFor);
  replaceRef.current = replaceFor;

  useEffect(() => {
    if (!state?.goalPlaybook || playbookTouchedRef.current) return;
    setPlaybookStyle(state.goalPlaybook.style ?? 'balanced');
    setPlaybookCustom(state.goalPlaybook.custom ?? '');
  }, [state?.goalPlaybook]);

  useEffect(() => {
    if (standalone) setOpen(true);
  }, [standalone]);

  useEffect(() => {
    return () => {
      ++seq.current;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setDiag(undefined);
  }, [remoteMode, expectedRemote, expectedPort, state?.remote, state?.localUrl]);

  const flashCopied = (key: string) => {
    setCopiedAction(key);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedAction('');
    }, 2000);
  };

  const flashSaved = (key: string) => {
    setSavedKey(key);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => {
      savedTimerRef.current = null;
      setSavedKey('');
    }, 1800);
  };

  const applyStatus = useCallback((next: CompanionStatus) => {
    setState(next);
    setChoices(prev => {
      const ids = new Set(next.pending.map(item => item.id));
      return Object.keys(prev).some(id => !ids.has(id))
        ? Object.fromEntries(Object.entries(prev).filter(([id]) => ids.has(id))) : prev;
    });
    onStatusChangeRef.current?.(next);
  }, []);

  const update = useCallback(
    async (action: string, id?: string, options?: InviteOptions, scopeKey?: string) => {
      const current = ++seq.current;
      const remote = Boolean(options?.remote);
      const mcp = Boolean(options?.mcpName);
      const assistantName = options?.assistantName?.trim();
      const actionKey = scopeKey || (id ? `${action}:${id}` : action);
      // Relay transitions and the first heartbeat do not advance the pairing revision.
      const status = stateRef.current;
      const awaitingPresence = status?.relay?.phase === 'starting' || status?.relay?.phase === 'retry'
        || status?.active.some(peer => !isCompanionOnline(peer.lastSeen));
      const payload = {
        action,
        id,
        remote,
        ...(options?.permissions ? {
          goalScope: options.permissions.goalScope,
          attachments: options.permissions.attachments,
          emergency: options.permissions.emergency,
          rules: options.permissions.rules,
          ruleScope: options.permissions.ruleScope,
        } : {}),
        ...(options?.since !== undefined ? { since: options.since, waitMs: awaitingPresence ? 4000 : 20000 } : {}),
        ...(remote || action === 'verify' ? { expectedRemote } : {}),
        ...(assistantName ? { name: assistantName } : {}),
        ...(mcp
          ? {
              transport: options?.transport ?? 'http-mcp',
              name: options?.mcpName,
              remember: Boolean(options?.remember),
            }
          : {}),
      };
      if (action !== 'list') {
        setBusyKey(actionKey);
        setError('');
        setDiag(undefined);
        if (action !== 'revoke') setRevokeConfirmId('');
      }
      try {
        const { prompt, ...rest } = await manage(payload);
        let next = rest as CompanionStatus;
        if (current !== seq.current) return;

        const replacing = replaceRef.current;
        const candidate = action === 'approve' && id && !replacing?.approvedId
          ? stateRef.current?.pending.find(item => item.id === id && !item.reverse && item.status === 'pending')
          : undefined;
        const approvedId = candidate && !replacing?.existingPending.includes(candidate.id)
          ? candidate.id : action === 'list' ? replacing?.approvedId : undefined;
        if (replacing && approvedId) {
          const phase = replacementState(next, replacing.id, approvedId);
          if (phase === 'waiting') {
            if (!replacing.approvedId) setReplaceFor({ ...replacing, approvedId });
          } else {
            setReplaceFor(null);
            setConnectOpen(false);
            if (phase === 'revoke') {
              try {
                const { prompt: _unused, ...updated } = await manage({ action: 'revoke', id: replacing.id, remote: false });
                if (current !== seq.current) return;
                next = updated;
              } catch {
                if (current !== seq.current) return;
                setError(`新助手已连接，但旧「${replacing.name}」凭证未能自动移除，请在列表中手动移除。`);
              }
            } else if (next.active.some(peer => peer.id === replacing.id)) {
              setError('新助手未完成凭证领取，已保留旧连接。');
            }
          }
        } else if (action === 'approve') {
          setConnectOpen(false);
        }

        if (action === 'reject' && id && replacing &&
            (replacing.approvedId ? replacing.approvedId === id : !replacing.existingPending.includes(id))) {
          setReplaceFor(null);
        }

        applyStatus(next);
        if (action === 'list') return;

        if (actionKey.startsWith('perm:')) {
          flashSaved(actionKey);
          return;
        }
        if (action === 'verify_local') {
          setDiag({ tone: 'ok', text: '本机专用端口测试通过，助手连接后可保持在线。' });
          return;
        }
        if (action === 'verify') {
          setDiag({ tone: 'ok', text: 'Serve 转发检测通过，已指向本机专用入口。' });
          return;
        }
        if (action === 'relay_refresh') {
          setDiag({ tone: 'ok', text: '已重新检查本机证书和 SSH 配置。' });
          return;
        }
        if (action === 'revoke') {
          setRevokeConfirmId('');
          if (replaceRef.current?.id === id) setReplaceFor(null);
          return;
        }
        if (action === 'invite' || action === 'upgrade_prompt') {
          if (prompt) {
            try {
              await copy(prompt);
              if (current !== seq.current) return;
              flashCopied(action === 'upgrade_prompt' ? `upgrade:${id}` : mcp ? 'mcp' : 'prompt');
            } catch {
              if (current === seq.current) setError('复制失败，请允许剪贴板访问后重试。');
            }
          }
        }
      } catch (e) {
        if (current !== seq.current) return;
        const message = e instanceof Error ? e.message : '管理请求失败';
        if (action === 'list') {
          if (!stateRef.current) setError(message);
        } else if (action === 'verify_local' || action === 'verify' || action === 'relay_refresh') {
          setDiag({ tone: 'err', text: message });
        } else {
          setError(message);
        }
      } finally {
        if (action !== 'list' && current === seq.current) setBusyKey('');
      }
    },
    [manage, copy, expectedRemote, applyStatus],
  );

  useEffect(() => {
    if (!open || paused || busyKey !== '') return;
    let stopped = false;
    let timer: number | undefined;
    let first = true;
    let request: number;
    const refresh = async () => {
      const since = first ? undefined : stateRef.current?.revision;
      first = false;
      const result = update('list', undefined, { since });
      request = seq.current;
      await result;
      if (!stopped) timer = window.setTimeout(refresh, 1000);
    };
    void refresh();
    return () => {
      stopped = true;
      if (request === seq.current) ++seq.current;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [open, paused, busyKey, update]);

  // Keep expiry and presence labels current while the server waits for changes.
  useEffect(() => {
    if (!open || paused) return;
    const timer = window.setInterval(() => tick(value => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [open, paused]);

  const pendingTotal = state?.pending.length ?? 0;
  useEffect(() => {
    if (pendingTotal > 0 && lastPendingRef.current === 0) {
      requestAnimationFrame(() => verifyRef.current?.scrollIntoView({ block: 'nearest', behavior: scrollBehavior() }));
    }
    lastPendingRef.current = pendingTotal;
  }, [pendingTotal]);

  const [subTab, setSubTab] = useState<'basic' | 'network'>(advancedOpen ? 'network' : 'basic');
  useEffect(() => {
    if (advancedOpen) setSubTab('network');
  }, [advancedOpen]);

  if (state?.enabled === false) {
    return null;
  }

  const now = Date.now();
  const remote = remoteMode ?? !!state?.remote;
  const ready =
    !!state?.localUrl &&
    (!remote ||
      (!!state.remote &&
        (expectedRemote === undefined || expectedRemote === state.remote) &&
        (!expectedPort || state.localUrl === 'http://127.0.0.1:' + expectedPort)));

  const relay = state?.relay;
  const running = relay && ['starting', 'online', 'retry'].includes(relay.phase);
  const active = state?.active ?? [];
  const pending = state?.pending.filter(item => item.expires > now) ?? [];
  const activeCount = active.length;
  const pendingCount = pending.length;
  const joinUntil = state?.joinUntil && state.joinUntil > now ? state.joinUntil : undefined;
  const inviteUntil = state?.expires && state.expires > now ? state.expires : undefined;
  const stateLoaded = state !== undefined;
  const showConnect = Boolean(replaceFor) || pendingCount > 0 || (connectOpen ?? (stateLoaded && activeCount === 0));
  const canToggleConnect = !replaceFor && pendingCount === 0 && activeCount > 0;
  const hasGoalWriters = active.some((p) => p.goals) ?? false;
  const openNetwork = () => {
    setSubTab('network');
    if (advancedRef.current) advancedRef.current.open = true;
    onAdvancedOpenChange?.(true);
    requestAnimationFrame(() => advancedRef.current?.scrollIntoView({ block: 'nearest', behavior: scrollBehavior() }));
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
      }[relay.phase] || '')
    : '';

  const startReplace = (peer: { id: string; name: string }) => {
    setReplaceFor({
      id: peer.id,
      name: agentLabel(peer),
      existingPending: (stateRef.current?.pending ?? []).map((item) => item.id),
    });
    setConnectOpen(true);
    setRevokeConfirmId('');
    setError('');
    setDiag(undefined);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopiedAction('');
    requestAnimationFrame(() => connectRef.current?.scrollIntoView({ block: 'nearest', behavior: scrollBehavior() }));
  };

  const cancelReplace = () => {
    setReplaceFor(null);
    setError('');
  };

  const advancedSettings = (
    <div className="companion-advanced-body">
      {advancedExtra}
      {active.some(p => p.goals !== undefined && p.upgradeAvailable === undefined && !p.adapterStatus) && (
        <details className="companion-subdetails">
          <summary data-tool="command">旧版适配器维护</summary>
          <p className="companion-note">以下助手尚未上报适配器版本或工具目录修订号。仅在确认使用旧版一键安装时复制指令，交给原安装账户执行。</p>
          {active.filter(p => p.goals !== undefined && p.upgradeAvailable === undefined && !p.adapterStatus).map(p => (
            <button type="button" key={p.id} className="btn btn-sm" disabled={!!busyKey}
              onClick={() => void update('upgrade_prompt', p.id, undefined, `upgrade:${p.id}`)} data-tool="command">
              {copiedAction === `upgrade:${p.id}` ? '已复制升级指令' : `复制「${agentLabel(p)}」原位升级指令`}
            </button>
          ))}
        </details>
      )}
      {state?.localUrl && (
        <>
          <section className="companion-panel-card" aria-label="连接诊断">
            <div className="companion-card-head">
              <strong>连接诊断</strong>
              <span className="lg-field-hint">
                {state.remote ? '经 Tailscale · ' + state.remote : '仅本机可用'}
              </span>
            </div>
            <div className="companion-diag-line">
              <span>本机专用入口</span>
              <code>{state.localUrl}</code>
            </div>
            {!state.remote && (
              <p className="companion-note">
                当前只在本机监听。要让另一台设备上的助手连接，请在上方把「助手运行位置」改为「其他电脑或服务器（Tailscale）」。
              </p>
            )}
            <div className="companion-actions-row">
              <button
                type="button"
                className="btn btn-sm"
                disabled={busyKey === 'verify_local'}
                onClick={() => update('verify_local', undefined, undefined, 'verify_local')} data-tool="command"
              >
                测试本机专用端口
              </button>
              {remote && ready && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busyKey === 'verify'}
                  onClick={() => update('verify', undefined, undefined, 'verify')} data-tool="command"
                >
                  <RefreshCw size={12} />
                  检测 Serve 转发
                </button>
              )}
              {!ready && remote && (
                <button type="button" className="btn btn-sm" onClick={openNetwork} data-tool="command">
                  检查网络设置
                </button>
              )}
            </div>
            {diag && (
              <p role="status" className={`companion-result ${diag.tone === 'err' ? 'is-err' : 'is-ok'}`}>
                {diag.text}
              </p>
            )}
          </section>

          {relay && (
            <section className="companion-panel-card" aria-label="VIGIL Connect 中继">
              <div className="companion-card-head">
                <strong>VIGIL Connect 中继</strong>
                <span className={`chip ${running ? 'chip-emerald' : ''}`}>{relayStatus}</span>
              </div>
              <p className="companion-note">让无法直接访问本机的助手通过 SSH 隧道连接。仅本次桌面会话有效。</p>
              <div className="companion-diag-line">
                <span>中继地址</span>
                <code className="companion-break">{relay.address}</code>
              </div>
              {relay.phase === 'retry' && (
                <p className="companion-note">第 {relay.attempts} / 6 次重试</p>
              )}
              {relay.error && <p role="alert" className="companion-alert">{relay.error}</p>}
              <div className="companion-actions-row">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busyKey === 'relay' || relay.expired || relay.phase === 'missing'}
                  onClick={() => update(running ? 'relay_stop' : 'relay_start', undefined, undefined, 'relay')} data-tool="command"
                >
                  {running ? '关闭中继' : '开启中继'}
                </button>
                {relay.demo && standalone && running && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyKey === 'relay'}
                    onClick={() => update('relay_demo', undefined, undefined, 'relay')} data-tool="command"
                  >
                    {relay.phase === 'retry' ? '模拟恢复' : '模拟断线'}
                  </button>
                )}
              </div>
              <details className="companion-subdetails">
                <summary data-tool="command">证书与接入条件</summary>
                <ul className="companion-bullets">
                  {relay.expiry && (
                    <li>
                      证书最早到期：{new Date(relay.expiry).toLocaleDateString()}
                      {relay.expiry - now < 14 * 86400000 && '（请尽快更新）'}
                    </li>
                  )}
                  <li>
                    需要 SSH 主机 <code>vigil-relay-host</code> 和{' '}
                    <code>~/.ssh/vigil-connect</code>，助手端还需启动隧道并完成配对。
                  </li>
                  <li>主机 SHA-256：<code>{relay.hostFingerprint || '未加载'}</code></li>
                  <li>助手 SHA-256：<code>{relay.fingerprint || '未加载'}</code></li>
                  <li>
                    更新证书：先关闭中继，在证书目录替换 host.crt、host.key 和 agent.crt，核对指纹后重新开启。不要发送私钥。
                  </li>
                </ul>
                <div className="companion-actions-row">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyKey === 'relay_refresh' || running}
                    onClick={() => update('relay_refresh', undefined, undefined, 'relay_refresh')} data-tool="command"
                  >
                    重新检查证书
                  </button>
                </div>
              </details>
            </section>
          )}

          <section className="companion-panel-card" aria-label="助手主动配对">
            <div className="companion-card-head">
              <strong>让助手主动发起配对</strong>
              {joinUntil && <span className="chip chip-brass">开放至 {clockLabel(joinUntil)}</span>}
            </div>
            <p className="companion-note">
              不方便把连接提示词发给助手时（例如助手在另一台设备上），可临时开放 3 分钟，让助手主动发起申请。仍需你核对 6 位数字后确认。
            </p>
            <div className="companion-actions-row">
              <button
                type="button"
                className="btn btn-sm"
                disabled={busyKey === 'join'}
                onClick={() => update(joinUntil ? 'close_join' : 'open_join', undefined, undefined, 'join')} data-tool="command"
              >
                {joinUntil ? '关闭主动申请' : '允许助手主动申请 3 分钟'}
              </button>
            </div>
            <details className="companion-subdetails">
              <summary data-tool="command">助手端如何发起（进阶）</summary>
              <p>
                在助手端设置 <code>VIGIL_COMPANION_JOIN=1</code>、<code>VIGIL_COMPANION_NAME</code> 和{' '}
                <code>VIGIL_SERVER_URL</code>，然后调用 <code>pair</code> 发起申请。未开放时无法主动申请。
              </p>
            </details>
          </section>

          <details className="companion-subdetails companion-advanced-details">
            <summary data-tool="command">多路径与自托管中继</summary>
            <ul className="companion-bullets">
              <li>
                stdio 适配器使用 <code>VIGIL_SERVER_URL</code> 配对。
              </li>
              <li>
                需要备用线路时，把同一服务的备用地址按顺序填入 <code>VIGIL_COMPANION_ROUTES</code>（英文逗号分隔，最多 3 个），支持 Tailscale HTTPS 和本机回环地址。
              </li>
              <li>
                设置 <code>VIGIL_COMPANION_DISCOVER=1</code> 后调用 <code>pair</code> 可查看候选 Serve 地址，核实后手动添加；HTTPS 主地址只能搭配 HTTPS 备用地址。
              </li>
              <li>
                自托管中继需在两端启动 <code>connect.mjs</code>，准备 SSH 主机与双向 TLS 证书；调用 <code>pair</code> 查看当前路径。
              </li>
              {state.bridgeKey && (
                <li>
                  本次服务公钥（<code>VIGIL_BRIDGE_KEY</code>）：<code className="companion-break">{state.bridgeKey}</code>
                </li>
              )}
            </ul>
          </details>
        </>
      )}
    </div>
  );

  const body = (
    <div className="companion-stack">
      {hasAdvanced && (
        <div className="companion-subtabs" role="tablist" aria-label="外部助手配置视图">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'basic'}
            className={`companion-subtab${subTab === 'basic' ? ' active' : ''}`}
            onClick={() => {
              setSubTab('basic');
              if (advancedControlled) onAdvancedOpenChange?.(false);
            }} data-tool="command"
          >
            连接与权限
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'network'}
            className={`companion-subtab${subTab === 'network' ? ' active' : ''}`}
            onClick={() => {
              setSubTab('network');
              if (advancedControlled) onAdvancedOpenChange?.(true);
            }} data-tool="command"
          >
            网络与诊断
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="soft-banner tone-crimson companion-error">
          {error}
        </div>
      )}

      {(!hasAdvanced || subTab === 'basic') && (
      <>
      {!state?.listenError && (
        <section
          ref={connectRef}
          className={`companion-connect-card${replaceFor ? ' is-replacing' : ''}${showConnect ? ' is-open' : ''}`}
          aria-label={replaceFor ? `重新配对 ${replaceFor.name}` : '连接 AI 助手'}
        >
          <div className="companion-connect-head">
            <div className="companion-connect-title">
              <strong>{replaceFor ? `重新配对「${replaceFor.name}」` : '连接 AI 助手'}</strong>
              <span className="lg-field-hint">
                {replaceFor
                  ? '请保持此页打开。新助手领取凭证后自动移除旧凭证。提前关闭页面请手动核对并移除旧连接。'
                  : activeCount > 0
                    ? '再连接一个助手，权限单独设置。'
                    : '复制提示词发给助手，核对 6 位数字即可。'}
              </span>
            </div>
            <div className="companion-summary-side">
              <span className={`chip ${remote ? 'chip-emerald' : ''}`}>
                {remote ? '经 Tailscale' : '本机连接'}
              </span>
              {replaceFor ? (
                <button type="button" className="btn btn-ghost btn-sm" disabled={busyKey !== ''} onClick={cancelReplace} data-tool="command">
                  取消
                </button>
              ) : canToggleConnect ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm companion-connect-toggle"
                  aria-expanded={showConnect}
                  onClick={() => setConnectOpen(!showConnect)} data-tool="command"
                >
                  {showConnect ? '收起' : '添加助手'}
                  <ChevronDown size={15} className="companion-chevron" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>

          {showConnect && (
          <div className="companion-connect-body">
            {!ready ? (
              <div className="soft-banner tone-brass companion-inline-banner">
                <span>
                  {remote ? '尚未填写 Tailscale Serve 地址，请先在「连接地址与网络诊断」中完成。' : '等待本机专用端口就绪…'}
                </span>
                {remote && (
                  <button type="button" className="btn btn-sm" onClick={openNetwork} data-tool="command">
                    去设置
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="companion-steps">
                  <div className={`companion-step ${pendingCount > 0 ? 'is-done' : 'is-active'}`}>
                    <span className="companion-step-index" aria-hidden="true">
                      {pendingCount > 0 ? <Check size={13} /> : '1'}
                    </span>
                    <div className="companion-step-body">
                      <strong>{pendingCount > 0 ? '连接提示词已发送' : '复制连接提示词，发给你的 AI 助手'}</strong>
                      {pendingCount > 0 ? (
                        <p className="companion-note">
                          {pending.every((item) => item.reverse)
                            ? '助手已主动发起申请，请在下方核对数字。'
                            : '助手返回 6 位核对码后，在下方确认即可。'}
                        </p>
                      ) : (
                        <>
                          <p className="companion-note" role="status">
                            {inviteUntil
                              ? `已生成 3 分钟有效的邀请，有效至 ${clockLabel(inviteUntil)}（剩余 ${remainingLabel(inviteUntil, now)}）；重新复制会替换旧邀请。`
                              : '提示词会自动在助手服务器安装常驻心跳并连接；含 3 分钟内有效的一次性邀请，只发给可信助手。'}
                          </p>
                          <div className="companion-step-name-row">
                            <input
                              className="text-input"
                              aria-label="助手名称"
                              placeholder="助手名称（可选，如 读书助手）"
                              value={name}
                              maxLength={48}
                              onChange={(e) => setName(e.target.value)} data-tool="settings"
                            />
                          </div>
                          <button
                            type="button"
                            className="btn btn-primary companion-copy-btn"
                            disabled={busyKey === 'invite:prompt'}
                            onClick={() =>
                              update(
                                'invite',
                                undefined,
                                {
                                  remote,
                                  assistantName: name.trim() || '外部助手',
                                },
                                'invite:prompt',
                              )
                            } data-tool="command"
                          >
                            {copiedAction === 'prompt' ? <Check size={16} /> : <Copy size={16} />}
                            {copiedAction === 'prompt'
                              ? '已复制，粘贴发给助手'
                              : inviteUntil
                                ? '重新复制连接提示词'
                                : '复制连接提示词'}
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {pendingCount > 0 && (
                    <div className="companion-step is-active">
                      <span className="companion-step-index" aria-hidden="true">2</span>
                      <div className="companion-step-body">
                        <strong>核对助手显示的 6 位数字</strong>
                        <div className="companion-verify-list" ref={verifyRef}>
                          {pending.map((s) => {
                            const selected = choices[s.id] ?? pairingPermissions(s.reverse);
                            const choose = (change: Partial<PairingPermissions>) =>
                              setChoices(prev => ({ ...prev, [s.id]: pairingPermissions(s.reverse, { ...selected, ...change }) }));
                            return s.status === 'approved' ? (
                              <div key={s.id} className="companion-verify-card is-approved">
                                <strong>{s.name}</strong>
                                <p role="status">已确认连接，等待助手完成最后一步…</p>
                              </div>
                            ) : (
                              <article key={s.id} className="companion-verify-card">
                                <div className="companion-verify-head">
                                  <strong>{s.name}</strong>
                                  <span className="chip chip-brass">待核对</span>
                                </div>
                                <div className="companion-pending-code-box">
                                  <span className="companion-code-label">助手屏幕上的 6 位数字</span>
                                  <strong className="companion-pending-code mono" aria-label={`核对码 ${s.code}`}>
                                    {s.code}
                                  </strong>
                                  <span className="companion-code-expiry">有效至 {clockLabel(s.expires)}</span>
                                </div>
                                <p className="companion-note">
                                  {s.reverse
                                    ? '主动申请默认关闭目标、资料、应急和规则权限。数字一致才确认连接。'
                                    : replaceFor && !replaceFor.approvedId && !replaceFor.existingPending.includes(s.id)
                                      ? `请核对数字和权限。新助手领取凭证后将移除旧「${replaceFor.name}」凭证。`
                                      : '请核对数字并检查下方权限（规则权限默认「助手自主调整」，可先改为「需我确认」或关闭）。确认连接后立即生效。'}
                                </p>
                                {!s.reverse && <>
                                  <GoalRange pairing value={selected.goalScope} disabled={!!busyKey}
                                    onChange={goalScope => choose({ goalScope })} />
                                  <RuleRange pairing value={selected.ruleScope} disabled={!!busyKey}
                                    onChange={ruleScope => choose({ ruleScope, rules: ruleScope !== 'off' })} />
                                  <div className="companion-perm-list">
                                    {permissionLabels.map(([key, title, description]) => {
                                      const unavailable = key === 'attachments' && selected.goalScope !== 'all';
                                      return <div className="companion-perm" key={key}>
                                        <span className="companion-perm-text">
                                          <span className="companion-perm-name">{title}</span>
                                          <span id={`${descriptionId}-${s.id}-${key}`} className="companion-perm-desc">{unavailable ? '须先选择全部目标。' : description}</span>
                                        </span>
                                        <input type="checkbox" aria-label={title} aria-describedby={`${descriptionId}-${s.id}-${key}`} checked={selected[key]} disabled={!!busyKey || unavailable}
                                          onChange={e => choose({ [key]: e.target.checked })} data-tool="settings" />
                                      </div>;
                                    })}
                                  </div>
                                </>}
                                <div className="companion-pending-actions">
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    disabled={busyKey === `reject:${s.id}` || busyKey === `approve:${s.id}`}
                                    onClick={() => update('reject', s.id, undefined, `reject:${s.id}`)} data-tool="command"
                                  >
                                    数字不一致，拒绝
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-primary companion-confirm-btn"
                                    disabled={busyKey === `approve:${s.id}` || busyKey === `reject:${s.id}`}
                                    onClick={() => update('approve', s.id, { permissions: selected }, `approve:${s.id}`)} data-tool="command"
                                  >
                                    <Check size={15} />
                                    数字一致，确认连接
                                  </button>
                                </div>
                              </article>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                <details className="companion-mcp-advanced">
                  <summary data-tool="command">
                    <Plug size={13} aria-hidden="true" />
                    助手只能配置 MCP？（高级方式）
                  </summary>
                  <div className="companion-config-panel">
                    <div className="companion-subtabs" role="group" aria-label="MCP 连接方式">
                      <button
                        type="button"
                        className={`pill-choice sm ${!stdio ? 'active' : ''}`}
                        aria-pressed={!stdio}
                        onClick={() => useStdio(false)} data-tool="command"
                      >
                        HTTP 直连
                      </button>
                      <button
                        type="button"
                        className={`pill-choice sm ${stdio ? 'active' : ''}`}
                        aria-pressed={stdio}
                        onClick={() => useStdio(true)} data-tool="command"
                      >
                        stdio 适配器
                      </button>
                    </div>
                    <p className="companion-note">
                      {stdio
                        ? '只支持 stdio 的客户端需要 Node.js 20.8+；远程时把路径改成服务器上的 server/companion-mcp.mjs。'
                        : '支持 Streamable HTTP MCP 的客户端；配置含一次性密钥，只粘贴到可信助手的 MCP 设置。'}
                    </p>
                    <div className="companion-connect-row">
                      {pendingCount > 0 && (
                        <input
                          className="text-input"
                          aria-label="助手名称"
                          placeholder="助手名称（如 Claude Code）"
                          value={name}
                          maxLength={48}
                          onChange={(e) => setName(e.target.value)} data-tool="settings"
                        />
                      )}
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busyKey === 'invite:mcp'}
                        onClick={() =>
                          update(
                            'invite',
                            undefined,
                            {
                              remote,
                              mcpName: name.trim() || '外部助手',
                              transport: stdio ? 'mcp' : 'http-mcp',
                              remember: stdio && remember,
                            },
                            'invite:mcp',
                          )
                        } data-tool="command"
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
                      <>
                        <div className="companion-check-row">
                          <input
                            type="checkbox"
                            className="switch-input"
                            aria-label="保存恢复密钥，服务器重建后自动恢复"
                            aria-describedby={`${descriptionId}-remember`}
                            checked={remember}
                            onChange={(e) => setRemember(e.target.checked)} data-tool="protected"
                          />
                          <span>保存恢复密钥（服务器重建后自动恢复）</span>
                        </div>
                        <p id={`${descriptionId}-remember`} className="companion-note">
                          {remember
                            ? '配置包含恢复密钥，请妥善保管。保留原地址、名称和密钥可在重建后恢复连接。'
                            : '未保存恢复密钥。一次性邀请无法重复使用，关闭或重启会话可能需要重新配对。'}
                          仍需在助手侧用开机自启、失败自动重启的常驻任务运行 <code>node companion-mcp.mjs --heartbeat</code>；同一 Tailscale 私网内会优先直连，不经环境代理，必须经代理时用 <code>VIGIL_PROXY_FILE</code> 指向最新代理地址文件。
                        </p>
                      </>
                    )}
                  </div>
                </details>
              </>
            )}
          </div>
          )}
        </section>
      )}

      {activeCount > 0 && (
        <section className="companion-group" aria-label="已连接的助手">
          <div className="companion-group-head">
            <span className="companion-group-title">
              <UserCheck size={14} />
              已连接的助手
              <span className="chip chip-emerald">{activeCount}</span>
            </span>
          </div>

          {active.some(p => Boolean(p.adapterUpgrade || p.upgradeAvailable)) && (
            <p role="status" className="soft-banner tone-brass companion-upgrade-alert">
              检测到已连接助手的适配器版本或工具目录修订号与本机不一致，请及时升级以同步最新工具定义与协议能力。
            </p>
          )}

          <div className="companion-card-list">
            {active.map((p) => {
              const presence = companionLastSeen(p.lastSeen);
              const legacy = p.goals === undefined && p.emergency === undefined && p.rules === undefined;
              const route = p.reportedRoute === 'serve'
                ? '经 Tailscale'
                : p.reportedRoute === 'loopback'
                  ? '经本机或隧道'
                  : '';
              const upgradeNotice = p.adapterUpgrade;
              const needsAdapterUpgrade = Boolean(upgradeNotice ? upgradeNotice.upgradeRequired : p.upgradeAvailable);
              const hasVersionMismatch = Boolean(upgradeNotice || p.upgradeAvailable);
              const versionBadge = upgradeNotice?.status === 'server_outdated'
                ? '桌面端偏旧'
                : upgradeNotice?.status === 'catalog_mismatch'
                  ? '工具目录待同步'
                  : hasVersionMismatch
                    ? '需升级适配器'
                    : p.adapterVersion
                      ? `v${p.adapterVersion}`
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
                      {versionBadge && (
                        <span className={`chip companion-status-chip ${hasVersionMismatch ? 'chip-brass' : ''}`}>
                          {versionBadge}
                        </span>
                      )}
                      {replaceFor?.id === p.id && (
                        <span className="chip chip-brass companion-status-chip">正在重新配对</span>
                      )}
                      {legacy && <span className="chip companion-status-chip">旧版凭证</span>}
                    </div>
                    <small
                      className="companion-agent-sub"
                      title={`助手编号 ${p.id.slice(0, 8)} · ${typeof p.lastSeen === 'number' && Number.isFinite(p.lastSeen) ? `最后通信 ${presence.full}` : presence.full}${p.reportedRoute ? ` · 报告${p.reportedRoute === 'serve' ? '经 Tailscale' : '经本机或隧道'}` : ''}${p.adapterVersion ? ` · 适配器 v${p.adapterVersion}` : ''}${p.catalogRevision ? ` · 目录 ${p.catalogRevision}` : ''}`}
                    >
                      {presence.label}
                      {route && ` · ${route}`}
                      {p.catalogRevision && ` · 目录 ${p.catalogRevision}`}
                    </small>
                  </div>

                  {!legacy && hasVersionMismatch && (
                    <div role="status" className="soft-banner tone-brass companion-upgrade-alert">
                      <div>
                        <strong>
                          {upgradeNotice?.status === 'server_outdated'
                            ? '当前 VIGIL 桌面端版本低于助手适配器'
                            : upgradeNotice?.status === 'catalog_mismatch'
                              ? '适配器工具目录修订号不一致'
                              : '适配器版本落后，建议原位升级'}
                        </strong>
                        <p className="companion-note" style={{ margin: '4px 0 0' }}>
                          {upgradeNotice?.message || '检测到外部助手适配器版本落后于当前本机，请复制原位升级指令更新适配器。'}
                        </p>
                        {(p.adapterVersion || p.catalogRevision || state?.serverVersion || state?.catalogRevision) && (
                          <p className="companion-note" style={{ margin: '4px 0 0' }}>
                            已上报：{p.adapterVersion ? `v${p.adapterVersion}` : '未上报版本'}
                            {p.catalogRevision ? `（${p.catalogRevision}）` : ''}
                            {' · '}本机：{state?.serverVersion ? `v${state.serverVersion}` : '当前版本'}
                            {state?.catalogRevision ? `（${state.catalogRevision}）` : ''}
                          </p>
                        )}
                      </div>
                      {needsAdapterUpgrade && (
                        <div style={{ marginTop: 6 }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busyKey === `upgrade:${p.id}` || busyKey === `revoke:${p.id}`}
                            onClick={() => void update('upgrade_prompt', p.id, undefined, `upgrade:${p.id}`)}
                            data-tool="command"
                          >
                            {copiedAction === `upgrade:${p.id}` ? (
                              <>
                                <Check size={13} />
                                已复制升级指令
                              </>
                            ) : (
                              <>
                                <ArrowUpCircle size={13} />
                                复制原位升级指令
                              </>
                            )}
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {legacy ? (
                    <p className="companion-legacy-hint">
                      旧版共享凭证没有独立权限。点「重新配对」可生成新的独立凭证，完成后会自动移除旧凭证。
                    </p>
                  ) : (
                    <div className="companion-perm-list">
                      {p.goals !== undefined && (
                        <div className="companion-perm">
                          <span className="companion-perm-text">
                            <span className="companion-perm-name">
                              目标管理
                              {savedKey === `perm:${p.id}:goals` && (
                                <span className="companion-saved-pill" role="status">
                                  <Check size={11} /> 已保存
                                </span>
                              )}
                            </span>
                            <span id={`${descriptionId}-${p.id}-goals`} className="companion-perm-desc">{p.goalScope === 'all' ? '全部目标与关联专注记录' : '重新开启将允许读写全部目标，每次调用分享今日备注'}</span>
                          </span>
                          <input
                            type="checkbox"
                            className="switch-input companion-switch"
                            aria-label="目标管理" aria-describedby={`${descriptionId}-${p.id}-goals`}
                            checked={p.goals}
                            disabled={busyKey === `perm:${p.id}:goals` || busyKey === `revoke:${p.id}`}
                            onChange={() =>
                              update(p.goals ? 'disable_goals' : 'enable_all_goals', p.id, undefined, `perm:${p.id}:goals`)
                            } data-tool="settings"
                          />
                        </div>
                      )}
                      {p.goalScope === 'all' && p.attachments !== undefined && (
                        <div className="companion-perm">
                          <span className="companion-perm-text">
                            <span className="companion-perm-name">目标资料</span>
                            <span id={`${descriptionId}-${p.id}-attachments`} className="companion-perm-desc">允许读取全部目标的关联资料（含文件夹未来新增的文件），并写入库内副本。关闭后无法收回已读取的内容。</span>
                          </span>
                          <input type="checkbox" className="switch-input companion-switch" aria-label="目标资料" aria-describedby={`${descriptionId}-${p.id}-attachments`}
                            checked={p.attachments} disabled={!!busyKey}
                            onChange={() => update(p.attachments ? 'disable_attachments' : 'enable_attachments',
                              p.id, undefined, `perm:${p.id}:attachments`)} data-tool="settings" />
                        </div>
                      )}
                      {p.emergency !== undefined && (
                        <div className="companion-perm">
                          <span className="companion-perm-text">
                            <span className="companion-perm-name">
                              应急审批
                              {savedKey === `perm:${p.id}:emergency` && (
                                <span className="companion-saved-pill" role="status">
                                  <Check size={11} /> 已保存
                                </span>
                              )}
                            </span>
                            <span id={`${descriptionId}-${p.id}-emergency`} className="companion-perm-desc">处理紧急申请，批准后临时放行全部应用与网站</span>
                          </span>
                          <input
                            type="checkbox"
                            className="switch-input companion-switch"
                            aria-label="应急审批" aria-describedby={`${descriptionId}-${p.id}-emergency`}
                            checked={p.emergency}
                            disabled={busyKey === `perm:${p.id}:emergency` || busyKey === `revoke:${p.id}`}
                            onChange={() =>
                              update(
                                p.emergency ? 'disable_emergency' : 'enable_emergency',
                                p.id,
                                undefined,
                                `perm:${p.id}:emergency`,
                              )
                            } data-tool="settings"
                          />
                        </div>
                      )}
                      {(p.rules !== undefined || p.ruleScope !== undefined) && (
                        <div className="companion-perm">
                          <RuleRange
                            value={effectiveRuleScope(p)}
                            disabled={busyKey === `perm:${p.id}:rules` || busyKey === `revoke:${p.id}`}
                            saved={savedKey === `perm:${p.id}:rules`}
                            onChange={(scope) =>
                              update(
                                scope === 'auto'
                                  ? 'enable_auto_rules'
                                  : scope === 'collab'
                                    ? 'enable_rules'
                                    : 'disable_rules',
                                p.id,
                                undefined,
                                `perm:${p.id}:rules`,
                              )
                            }
                          />
                        </div>
                      )}
                    </div>
                  )}

                  <div className="companion-agent-actions">
                    {!legacy && p.upgradeAvailable && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busyKey === `upgrade:${p.id}` || busyKey === `revoke:${p.id}`}
                        title="复制原位升级指令：直接更新助手适配器文件，保留现有凭证、配置与权限，无需重新配对"
                        onClick={() => void update('upgrade_prompt', p.id, undefined, `upgrade:${p.id}`)} data-tool="command"
                      >
                        {copiedAction === `upgrade:${p.id}` ? (
                          <>
                            <Check size={13} />
                            已复制升级指令
                          </>
                        ) : (
                          <>
                            <ArrowUpCircle size={13} />
                            升级客户端
                          </>
                        )}
                      </button>
                    )}
                    {!legacy && (
                      <button type="button" className="btn btn-sm companion-reconnect-btn"
                        title="复制重连提示词，保留原有配置、凭证和权限"
                        onClick={async () => {
                          try {
                            await copy(reconnectPrompt(p.name, simulated));
                            flashCopied(`reconnect:${p.id}`);
                          } catch {
                            setError('复制失败，请允许剪贴板访问后重试。');
                          }
                        }} data-tool="command"
                      >
                        <Copy size={13} />
                        {copiedAction === `reconnect:${p.id}` ? '已复制重连提示词' : '重新连接'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!!busyKey || !!replaceFor?.approvedId}
                      title="更换助手或丢失凭证时使用，新助手领取凭证后移除旧凭证"
                      onClick={() => startReplace(p)} data-tool="command"
                    >
                      <RefreshCw size={13} />
                      重新配对
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm companion-revoke-btn"
                      disabled={busyKey === `revoke:${p.id}`}
                      title="移除助手并撤销凭证"
                      onClick={() => setRevokeConfirmId(p.id)} data-tool="command"
                    >
                      <Trash2 size={13} />
                      移除
                    </button>
                  </div>

                  {revokeConfirmId === p.id && (
                    <div className="companion-revoke-confirm" role="alert">
                      <span>
                        移除「{agentLabel(p)}」后该助手立即失去访问权限，需要重新配对才能恢复；已签发的临时许可仍按原到期时间失效。
                      </span>
                      <div className="companion-revoke-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setRevokeConfirmId('')} data-tool="command"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn btn-vermilion btn-sm"
                          disabled={busyKey === `revoke:${p.id}`}
                          onClick={() => void update('revoke', p.id, undefined, `revoke:${p.id}`)} data-tool="command"
                        >
                          确认移除
                        </button>
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>

          {hasGoalWriters && (
            <div className="companion-helper-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '10px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <div className="companion-helper-text">
                  <strong>
                    目标协作规范与同步提示词
                    {savedKey === 'playbook' && (
                      <span className="companion-saved-pill" role="status" style={{ marginLeft: 6 }}>
                        <Check size={11} /> 已保存
                      </span>
                    )}
                    {!!state?.offlineGoalQueueCount && (
                      <span className="chip" style={{ marginLeft: 6 }}>
                        离线待同步 {state.offlineGoalQueueCount} 条
                      </span>
                    )}
                  </strong>
                  <span>规定助手何时维护目标、如何写协作备注与查附件；保存后会随接口实时下发给助手。</span>
                </div>
                <button
                  type="button"
                  className="btn btn-sm companion-sync-btn"
                  onClick={async () => {
                    try {
                      await copy(buildGoalSyncPrompt({ style: playbookStyle, custom: playbookCustom }));
                      flashCopied('goal-sync');
                    } catch {
                      setError('复制失败，请允许剪贴板访问后重试。');
                    }
                  }} data-tool="command"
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
              </div>
              <div style={{ display: 'grid', gap: '8px' }}>
                <label className="companion-perm-text">
                  <span className="companion-perm-name">协作风格</span>
                  <select
                    className="btn btn-sm"
                    aria-label="目标协作风格"
                    value={playbookStyle}
                    disabled={busyKey === 'playbook'}
                    onChange={(e) => {
                      playbookTouchedRef.current = true;
                      setPlaybookStyle(e.target.value as GoalPlaybookStyle);
                    }} data-tool="settings"
                  >
                    {(Object.keys(GOAL_PLAYBOOK_PRESETS) as GoalPlaybookStyle[]).map((key) => (
                      <option key={key} value={key} data-tool="command">{GOAL_PLAYBOOK_PRESETS[key].label}</option>
                    ))}
                  </select>
                  <span className="companion-perm-desc">{GOAL_PLAYBOOK_PRESETS[playbookStyle].summary}</span>
                </label>
                <label className="companion-perm-text">
                  <span className="companion-perm-name">我的自定义协作习惯（可选）</span>
                  <textarea
                    rows={2}
                    maxLength={GOAL_PLAYBOOK_MAX_CUSTOM_LENGTH}
                    aria-label="自定义目标协作习惯"
                    placeholder="例如：每天上午留 2 小时给论文；周末不排硬时段；修改截止时间前先问我"
                    value={playbookCustom}
                    disabled={busyKey === 'playbook'}
                    onChange={(e) => {
                      playbookTouchedRef.current = true;
                      setPlaybookCustom(e.target.value);
                    }}
                    style={{ width: '100%', resize: 'vertical' }} data-tool="settings"
                  />
                </label>
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busyKey === 'playbook'}
                    onClick={async () => {
                      setBusyKey('playbook');
                      setError('');
                      try {
                        const next = await manage({
                          action: 'set_goal_playbook',
                          style: playbookStyle,
                          custom: playbookCustom.trim(),
                        });
                        playbookTouchedRef.current = false;
                        setState(next);
                        onStatusChangeRef.current?.(next);
                        setSavedKey('playbook');
                        if (savedTimerRef.current) window.clearTimeout(savedTimerRef.current);
                        savedTimerRef.current = window.setTimeout(() => setSavedKey(''), 2500);
                      } catch (err) {
                        setError(err instanceof Error ? err.message : '保存目标协作规范失败');
                      } finally {
                        setBusyKey('');
                      }
                    }} data-tool="command"
                  >
                    {busyKey === 'playbook' ? '保存中…' : '保存协作规范'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      </>
      )}

      {hasAdvanced && subTab === 'network' && (
        <div ref={advancedRef as unknown as React.RefObject<HTMLDivElement>} className="companion-network-panel">
          {advancedSettings}
        </div>
      )}
    </div>
  );

  if (standalone) {
    return <div className="lg-companion-panel is-modern">{body}</div>;
  }

  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary data-tool="command">连接与管理助手（可选）</summary>
      {body}
    </details>
  );
}
