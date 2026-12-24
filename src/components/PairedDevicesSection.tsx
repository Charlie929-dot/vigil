import { useEffect, useRef, useState } from 'react';
import { Copy, KeyRound, RefreshCw, ShieldOff, ShieldCheck } from 'lucide-react';

export interface PairedDeviceRow {
  id: string;
  name: string;
  platform: string;
  pairedAt: number;
  lastSeenAt: number;
  activeProcess?: string;
  extensionConnected?: boolean;
  desktopWatcherReady?: boolean;
}

interface PairedDevicesSectionProps {
  devices: PairedDeviceRow[];
  onList?: () => Promise<PairedDeviceRow[]>;
  onRevoke?: (deviceId: string) => Promise<{ ok: boolean; devices?: PairedDeviceRow[] }>;
  onRotate?: (deviceId: string) => Promise<{ ok: boolean; deviceToken: string; devices?: PairedDeviceRow[] }>;
  onCopyText?: (text: string) => Promise<void>;
  simulated?: boolean;
  readOnlyNote?: string;
}

const SIMULATED_DEVICES: PairedDeviceRow[] = [
  {
    id: 'dev-demo-desktop',
    name: 'Windows Desktop',
    platform: 'win32',
    pairedAt: Date.now() - 3 * 86400000,
    lastSeenAt: Date.now() - 40000,
    activeProcess: 'code.exe',
    extensionConnected: true,
    desktopWatcherReady: true,
  },
  {
    id: 'dev-demo-laptop',
    name: 'Travel Laptop',
    platform: 'win32',
    pairedAt: Date.now() - 18 * 86400000,
    lastSeenAt: Date.now() - 2 * 3600000,
    activeProcess: '',
    extensionConnected: false,
    desktopWatcherReady: false,
  },
];

function formatSeenAgo(ts: number): string {
  if (!ts) return '从未同步';
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60000) return '刚刚在线';
  if (diff < 3600000) return `${Math.max(1, Math.floor(diff / 60000))} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return `${Math.floor(diff / 86400000)} 天前`;
}

export function PairedDevicesSection({
  devices,
  onList,
  onRevoke,
  onRotate,
  onCopyText,
  simulated = false,
  readOnlyNote,
}: PairedDevicesSectionProps) {
  const [rows, setRows] = useState<PairedDeviceRow[]>(simulated ? SIMULATED_DEVICES : devices);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const [confirmRevokeId, setConfirmRevokeId] = useState('');
  const [rotated, setRotated] = useState<{ deviceId: string; token: string; copied: boolean } | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (simulated) {
      setRows(SIMULATED_DEVICES);
      return;
    }
    setRows(devices);
  }, [devices, simulated]);

  const refresh = async () => {
    if (simulated || !onList) return;
    setLoading(true);
    setError('');
    try {
      const next = await onList();
      if (mounted.current) setRows(Array.isArray(next) ? next : []);
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '读取设备列表失败');
    } finally {
      if (mounted.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (simulated || !onList) return;
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [simulated, onList]);

  const copyToken = async (token: string) => {
    if (onCopyText) await onCopyText(token);
    else if (navigator.clipboard) await navigator.clipboard.writeText(token);
  };

  const revoke = async (deviceId: string) => {
    setBusyId(deviceId);
    setError('');
    try {
      if (simulated) {
        setRows((prev) => prev.filter((row) => row.id !== deviceId));
      } else if (onRevoke) {
        const result = await onRevoke(deviceId);
        if (mounted.current) setRows(result.devices || rows.filter((row) => row.id !== deviceId));
      }
      if (rotated?.deviceId === deviceId) setRotated(null);
      setConfirmRevokeId('');
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '撤销设备失败');
    } finally {
      if (mounted.current) setBusyId('');
    }
  };

  const rotate = async (deviceId: string) => {
    setBusyId(deviceId);
    setError('');
    try {
      if (simulated) {
        const token = `demo-${deviceId.slice(-4)}-${Math.random().toString(36).slice(2, 10)}`;
        setRotated({ deviceId, token, copied: false });
        setRows((prev) => prev.map((row) => (row.id === deviceId ? { ...row, lastSeenAt: Date.now() } : row)));
      } else if (onRotate) {
        const result = await onRotate(deviceId);
        if (mounted.current) {
          setRotated({ deviceId, token: result.deviceToken, copied: false });
          if (result.devices) setRows(result.devices);
        }
      }
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '轮换令牌失败');
    } finally {
      if (mounted.current) setBusyId('');
    }
  };

  const actionsAvailable = simulated || Boolean(onRevoke && onRotate);
  const note = simulated
    ? '开发模拟：下面的设备与令牌仅用于演示，不会连接真实服务。'
    : actionsAvailable
      ? '设备令牌用于同步规则与用量。撤销后该设备立即无法访问；轮换会让旧令牌失效并生成新令牌。'
      : readOnlyNote || '当前客户端未开放设备管理操作；请在已连接本机守护服务的桌面端设置中撤销设备或轮换令牌。';

  return (
    <div className="drawer-section" data-tour="settings-devices">
      <div className="drawer-section-title">
        <KeyRound size={15} />
        <span>已配对设备与令牌</span>
        <span className="chip" style={{ padding: '1px 7px', fontSize: 10.5 }}>
          {rows.length} 台
        </span>
        {!simulated && onList && (
          <button type="button" className="btn btn-sm" style={{ marginLeft: 'auto' }} disabled={loading} onClick={() => void refresh()}>
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
            刷新
          </button>
        )}
      </div>
      <p className="lg-subtext" style={{ margin: '4px 0 8px' }}>
        {note}
      </p>
      {simulated && <span className="chip chip-brass" style={{ marginBottom: 6 }}>模拟数据</span>}
      {error && <div role="alert" style={{ fontSize: 12, color: 'var(--crimson)', marginBottom: 6 }}>{error}</div>}
      {rows.length === 0 ? (
        <p className="lg-subtext">暂无已配对设备。完成配对后会显示在这里。</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {rows.map((row) => (
            <div
              key={row.id}
              className="drawer-section"
              style={{ padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 10 }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <strong style={{ fontSize: 13 }}>{row.name || row.id}</strong>
                  <span style={{ fontSize: 11.5, color: 'var(--ink-secondary)' }}>
                    {row.platform || 'win32'} · {formatSeenAgo(row.lastSeenAt)}
                    {row.extensionConnected ? ' · 浏览器已连接' : ''}
                    {row.desktopWatcherReady ? ' · 桌面守护在线' : ''}
                  </span>
                </div>
                {actionsAvailable && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busyId === row.id}
                      onClick={() => void rotate(row.id)}
                    >
                      {rotated?.deviceId === row.id ? <ShieldCheck size={13} /> : <RefreshCw size={13} />}
                      轮换令牌
                    </button>
                    {confirmRevokeId === row.id ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-vermilion btn-sm"
                          disabled={busyId === row.id}
                          onClick={() => void revoke(row.id)}
                        >
                          确认撤销
                        </button>
                        <button type="button" className="btn btn-sm" onClick={() => setConfirmRevokeId('')}>
                          取消
                        </button>
                      </>
                    ) : (
                      <button type="button" className="btn btn-sm" onClick={() => setConfirmRevokeId(row.id)}>
                        <ShieldOff size={13} />
                        撤销
                      </button>
                    )}
                  </div>
                )}
              </div>
              {rotated?.deviceId === row.id && (
                <div className="soft-banner" style={{ marginTop: 8, fontSize: 12 }}>
                  <div>新令牌仅显示一次，请复制并更新到该设备：</div>
                  <code className="path-chip" style={{ userSelect: 'all', wordBreak: 'break-all' }}>{rotated.token}</code>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={async () => {
                      await copyToken(rotated.token);
                      if (mounted.current) setRotated((prev) => (prev ? { ...prev, copied: true } : prev));
                    }}
                  >
                    <Copy size={13} />
                    {rotated.copied ? '已复制' : '复制新令牌'}
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
