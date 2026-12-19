import { useCallback, useEffect, useRef, useState } from 'react';
import type { CompanionStatus } from '../types';

export interface PairingProps {
  manage: (input: unknown) => Promise<CompanionStatus>;
  copy: (text: string) => Promise<void>;
  standalone?: boolean;
  remoteMode?: boolean;
  expectedRemote?: string;
  expectedPort?: number;
}

export function CompanionPanel({
  manage,
  copy,
  standalone = false,
  remoteMode,
  expectedRemote,
  expectedPort,
}: PairingProps) {
  const [state, setState] = useState<CompanionStatus>();
  const [name, setName] = useState('');
  const [stdio, useStdio] = useState(false);
  const [remember, setRemember] = useState(false);
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState(standalone);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    if (standalone) setOpen(true);
  }, [standalone]);

  useEffect(() => {
    setNotice('');
  }, [remoteMode, expectedRemote, expectedPort, state?.remote, state?.localUrl]);

  const update = useCallback(
    async (action: string, id?: string, remote = false, mcpName = '') => {
      const mcp = !!mcpName;
      const current = ++seq.current;
      if (action !== 'list') setBusy(true);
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
        if (prompt) {
          await copy(prompt);
          setNotice(
            mcp
              ? '已复制 MCP 配置。请在 3 分钟内连接并核对数字。' + (stdio && !remember ? '适配器退出后需重新配对。' : '确认后持续有效。')
              : '已复制一次性接入提示词。请核对助手显示的数字后再确认。',
          );
        } else if (action === 'verify')
          setNotice('该地址已转回本机专用入口。请在外部助手端连接并核对数字。');
        else if (action === 'approve') setNotice('已确认，请在助手端核对配对状态。');
        else if (action === 'reject') setNotice('已拒绝。');
        else if (action === 'enable_rules') setNotice('已开启。现在可在「守护规则」提交修改。');
        else if (action === 'disable_rules') setNotice('已关闭规则协作，相关待签提案已失效。');
        else if (action === 'revoke') setNotice('已撤销凭证。');
      } catch (e) {
        if (current === seq.current) setNotice(e instanceof Error ? e.message : '管理请求失败');
      } finally {
        if (action !== 'list') setBusy(false);
      }
    },
    [manage, copy, expectedRemote, stdio, remember],
  );

  useEffect(() => {
    if (!open || busy) return;
    void update('list');
    const timer = setInterval(() => void update('list'), 3000);
    return () => clearInterval(timer);
  }, [open, busy, update]);

  if (state?.enabled === false)
    return <p role="status">外部助手已关闭。可在上方开启并保存，本机申请不受影响。</p>;
  const remote = remoteMode ?? !!state?.remote;
  const ready =
    !!state?.localUrl &&
    (!remote ||
      (!!state.remote &&
        (expectedRemote === undefined || expectedRemote === state.remote) &&
        (!expectedPort || state.localUrl === 'http://127.0.0.1:' + expectedPort)));
  const body = (
    <>
      <h3>{remote ? '邀请远端助手' : '邀请本机助手'}</h3>
      <p className="lg-subtext">
        3 分钟内在本机核对 6 位数字即可完成配对。
      </p>
      {remote ? (
        ready ? (
          <>
            <p className="lg-status-line">{state?.remote}</p>
            <button className="btn btn-sm" disabled={busy} onClick={() => update('verify')}>
              检测 Serve 转发
            </button>
          </>
        ) : (
          <p role="status">请先保存并启用有效的 Serve 地址和专用端口。</p>
        )
      ) : (
        state?.localUrl && <p className="lg-status-line">本机专用入口 · {state.localUrl}</p>
      )}
      {ready && (
        <button className="btn btn-sm" disabled={busy} onClick={() => update('invite', undefined, remote)}>
          {remote ? '复制 Tailscale 接入提示词' : '复制本机接入提示词'}
        </button>
      )}
      {ready && (
        <details className="agent-adapter" open={remote}>
          <summary>使用 MCP 客户端接入</summary>
          <div className="request-options">
            <button type="button" className={`btn btn-sm ${!stdio ? 'btn-primary' : ''}`} aria-pressed={!stdio} onClick={() => useStdio(false)}>HTTP 直连</button>
            <button type="button" className={`btn btn-sm ${stdio ? 'btn-primary' : ''}`} aria-pressed={stdio} onClick={() => useStdio(true)}>stdio</button>
          </div>
          <p className="lg-subtext">
            {stdio ? '需要 Node.js 20.8+。' + (remote ? '请在助手设备放置适配器和依赖文件，再将 args 改为实际脚本路径。' : '确认客户端能运行配置中的 node 命令。')
              : '支持 Streamable HTTP 和自定义请求头的客户端可直接连接。'}
            配置含独立密钥，仅粘贴到客户端设置，切勿发到聊天。连接后调用 <code>vigil_request</code>（<code>action: "pair"</code>）核对数字即可。
          </p>
          {stdio && <label className="rule-permission">
            <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />
            重启后保持配对（凭证加密保存在助手设备）
          </label>}
          <input
            className="text-input"
            aria-label="助手名称"
            placeholder="助手名称，如 Muse"
            value={name}
            maxLength={48}
            onChange={(e) => setName(e.target.value)}
          />
          <button
            className="btn btn-sm"
            disabled={busy || !name.trim()}
            onClick={() => update('invite', undefined, remote, name)}
          >
            {stdio ? '复制 stdio 配置' : remote ? '复制远程 MCP 配置' : '复制本机 MCP 配置'}
          </button>
        </details>
      )}
      {state && !state.localUrl && (
        <p role="alert" className="lg-alert-inline">
          专用端口不可用，请检查外部助手监听端口设置。{state.listenError}
        </p>
      )}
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
      {!!state?.active.some(p => p.rules !== undefined) && (
        <p className="lg-subtext">只为可信助手开启规则协作。它可读取应用、网站和时段等规则，提出修改并签署你提交的提案。它的提案需你确认。关闭后待签提案失效。</p>
      )}
      {state?.active.map((p) => (
        <article key={p.id}>
          <header>
            <strong>
              {p.name} · {p.id.slice(0, 8)}
            </strong>
            {p.rules !== undefined && (
              <label className="rule-permission">
                <input type="checkbox" checked={p.rules} disabled={busy}
                  onChange={() => update(p.rules ? 'disable_rules' : 'enable_rules', p.id)} />
                规则协作
              </label>
            )}
            <button className="btn btn-sm" disabled={busy} onClick={() => update('revoke', p.id)}>
              撤销凭证
            </button>
          </header>
        </article>
      ))}
      {standalone && state && state.pending.length === 0 && state.active.length === 0 && (
        <p className="lg-subtext">暂无已连接的外部助手，点击上方按钮即可生成一次性邀请。</p>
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
