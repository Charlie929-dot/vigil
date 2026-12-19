import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  Clock,
  Compass,
  Home,
  LifeBuoy,
  Minus,
  Moon,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  Users,
  Inbox,
} from 'lucide-react';
import type { NavTab, GuardianOverview, CompanionStatus, DesktopRuntimeStatus } from '../types';
import type { PairingProps } from './CompanionPanel';

export type Page = NavTab | 'companions' | null;
type Props = {
  page: Page;
  go: (page: Page) => void;
  local: boolean;
  runtime: DesktopRuntimeStatus;
  settings: () => void;
  rescue: () => void;
  theme: () => void;
  night: boolean;
  timer: string;
  pending: number;
  modal: boolean;
};
export function Sidebar(p: Props) {
  const [query, search] = useState('');
  const [index, select] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const links = [
    { key: null, name: '守护概览', icon: Home },
    { key: 'guardian', name: p.local ? '申请与审批记录' : '守护对话', icon: Inbox, badge: p.pending || '' },
    ...(p.local && p.runtime.connectionMode === 'local'
      ? [{ key: 'companions', name: '外部伙伴', icon: Users } as const]
      : []),
    { key: 'rules', name: '守护规则', icon: Compass },
    { key: 'today', name: '今日专注', icon: Clock, badge: p.timer },
    { key: 'review', name: '专注回顾', icon: Activity },
  ] as const;
  const actions = [
    { name: '偏好设置', icon: Settings, run: p.settings },
    { name: p.night ? '日间模式' : '夜间模式', icon: p.night ? Sun : Moon, run: p.theme },
    { name: '紧急恢复', icon: LifeBuoy, run: p.rescue },
  ];
  const results = [...links.map((item) => ({ ...item, run: () => p.go(item.key) })), ...actions].filter(
    (item) => item.name.includes(query.trim()),
  );
  function open() {
    search('');
    select(0);
    dialog.current?.showModal();
  }
  function run(i: number) {
    if (results[i]) {
      dialog.current?.close();
      results[i].run();
    }
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (!p.modal && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        open();
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [p.modal]);
  return (
    <>
      <nav className="rail">
        <strong>
          <ShieldCheck size={22} /> VIGIL
        </strong>
        <button className="rail-search" onClick={open}>
          <Search size={15} />
          快速查找 <kbd>Ctrl K</kbd>
        </button>
        <small>工作区</small>
        {links.map(({ key, name, icon: Icon, ...item }) => (
          <button key={name} aria-current={key === p.page ? 'page' : undefined} onClick={() => p.go(key)}>
            <Icon size={16} />
            {name}
            {'badge' in item && <b>{item.badge}</b>}
          </button>
        ))}
        <div style={{ flex: 1 }} />
        {actions.map(({ name, icon: Icon, run }) => (
          <button key={name} onClick={run}>
            <Icon size={16} />
            {name}
          </button>
        ))}
      </nav>
      <header className="deskbar">
        <span>工作区　 /　 {links.find((t) => t.key === p.page)?.name}</span>
        <span>
          {p.runtime.serverOnline ? '服务已连接' : '服务未连接'}　·　
          {p.runtime.watcherReady ? '执行器就绪' : '执行器未就绪'}
        </span>
        {p.runtime.isDesktop && (
          <button aria-label="最小化" onClick={() => window.vigilDesktop?.minimizeOrb()}>
            <Minus size={17} />
          </button>
        )}
      </header>
      <dialog
        ref={dialog}
        className="finder"
        aria-label="快速查找"
        onClick={(e) => {
          if (e.target === dialog.current) dialog.current.close();
        }}
      >
        <section>
          <input
            autoFocus
            placeholder="搜索页面或操作…"
            value={query}
            onChange={(e) => {
              search(e.target.value);
              select(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) run(index);
              if (results.length && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
                e.preventDefault();
                select((index + (e.key === 'ArrowUp' ? -1 : 1) + results.length) % results.length);
              }
            }}
          />
          {results.map(({ name, icon: Icon }, i) => (
            <button key={name} aria-current={i === index} onClick={() => run(i)}>
              <Icon size={16} />
              {name}
            </button>
          ))}
          {!results.length && <p>没有匹配的操作</p>}
        </section>
      </dialog>
    </>
  );
}

const labels = {
  approved: '已批准',
  partial: '部分批准',
  denied: '已拒绝',
  need_info: '待补充',
  pending: '审批中',
};
export function Overview({
  local,
  request,
  manage,
  go,
  settings,
  openRecord,
  focus,
  runtime,
}: Pick<Props, 'local' | 'go' | 'settings' | 'runtime'> & {
  request?: (input: unknown) => Promise<GuardianOverview>;
  manage?: PairingProps['manage'];
  openRecord: (id: string) => void;
  focus: number;
}) {
  const [data, set] = useState<GuardianOverview>();
  const [peers, pair] = useState<CompanionStatus>();
  const [error, fail] = useState('');
  useEffect(() => {
    if (!local || !request) return;
    let active = true;
    let timer: number;
    async function refresh() {
      if (!document.hidden) {
        await Promise.all([
          request!({ action: 'overview' })
            .then((d) => {
              if (active) {
                set(d);
                fail('');
              }
            })
            .catch(() => {
              if (active) {
                set(undefined);
                fail('无法读取审批服务，请检查连接');
              }
            }),
          manage?.({ action: 'list' })
            .then((d) => {
              if (active) pair(d);
            })
            .catch(() => {
              if (active) pair(undefined);
            }),
        ]);
      }
      if (active) timer = window.setTimeout(refresh, 8000);
    }
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [local, request, manage]);
  return (
    <section className="overview">
      <div className="overview-title">
        <h1>守护概览</h1>
        <button className="btn btn-primary" onClick={() => go('guardian')}>
          <Plus size={16} />
          {local ? '新申请' : '守护对话'}
        </button>
      </div>
      <article className="allowance">
        <div>
          <small>{local ? '今日剩余额外额度' : '今日专注'}</small>
          <h2>
            {local ? (data?.remaining ?? '—') : focus}{' '}
            <span>{data && local ? '/ ' + data.daily : ''} 分钟</span>
          </h2>
          {local && data && <meter min={0} max={data.daily} value={data.remaining} />}
          <p>
            {local ? error || '本机与外部伙伴共享额度' : '当前沿用原有守护方式，可在设置中启用本地独立审批。'}
          </p>
        </div>
        <div>
          <button onClick={settings}>
            审批方式 <b>{local ? '本地数字家长' : '配置本地数字家长'}</b>
            <ArrowUpRight size={14} />
          </button>
          {local && (
            <>
              <p>
                后台服务 <b>{!data ? '未知' : data.background ? '独立运行' : '随桌面运行'}</b>
              </p>
              <p>
                用量证据{' '}
                <b>
                  {data?.fresh === undefined
                    ? '未知'
                    : !data.background
                      ? '随桌面采集'
                      : data.fresh
                        ? '已同步'
                        : '等待更新'}
                </b>
              </p>
              {manage && (
                <button onClick={() => go('companions')}>
                  外部伙伴{' '}
                  <b>
                    {!peers
                      ? '未知'
                      : peers.enabled === false
                        ? '未开启'
                        : !peers.localUrl
                          ? '监听异常'
                          : peers.active.length + ' 个已配对'}
                  </b>
                  <ArrowUpRight size={14} />
                </button>
              )}
            </>
          )}
          {!local && (
            <p>
              浏览器扩展 <b>{runtime.extensionConnected ? '已连接' : '未连接'}</b>
            </p>
          )}
        </div>
      </article>
      {local ? (
        <>
          <div className="overview-title">
            <h3>最近审批</h3>
            <button onClick={() => go('guardian')}>全部记录 →</button>
          </div>
          {data?.history.slice(0, 6).map((r) => (
            <button key={r.id} className="ledger" onClick={() => openRecord(r.id)}>
              <span data-state={r.error ? 'error' : r.decision}>{r.error ? '异常' : labels[r.decision]}</span>
              <strong>{r.app}</strong>
              <em>{r.reason}</em>
              <b>
                {r.minutes} / {r.requested} 分钟
              </b>
            </button>
          ))}
          {!data?.history.length && (
            <p>
              {error || (data ? '暂无申请。选择受限应用，说明用途，即可申请额外时间。' : '正在读取审批记录…')}
            </p>
          )}
        </>
      ) : (
        <button className="ledger" onClick={() => go('today')}>
          进入今日专注 →
        </button>
      )}
    </section>
  );
}
