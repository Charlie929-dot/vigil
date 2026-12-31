import { CopySuccess, COPY_SUCCESS_MS } from './CopySuccess';
import { useEffect, useRef, useState } from 'react';
import { Copy, EyeOff, KeyRound, RefreshCw, ShieldOff, ShieldCheck } from 'lucide-react';
import '../styles/guardianReview.css';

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

function createSimulatedDevices(): PairedDeviceRow[] {
  const now = Date.now();
  return [
    {
      id: 'dev-demo-desktop',
      name: 'Windows Desktop',
      platform: 'win32',
      pairedAt: now - 3 * 86400000,
      lastSeenAt: now - 40000,
      activeProcess: 'code.exe',
      extensionConnected: true,
      desktopWatcherReady: true,
    },
    {
      id: 'dev-demo-laptop',
      name: 'Travel Laptop',
      platform: 'win32',
      pairedAt: now - 18 * 86400000,
      lastSeenAt: now - 2 * 3600000,
      activeProcess: '',
      extensionConnected: false,
      desktopWatcherReady: false,
    },
  ];
}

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
  const [rows, setRows] = useState<PairedDeviceRow[]>(() => (simulated ? createSimulatedDevices() : devices));
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const [confirmRevokeId, setConfirmRevokeId] = useState('');
  const [confirmRotateId, setConfirmRotateId] = useState('');
  const [rotated, setRotated] = useState<{ deviceId: string; token: string; copied: boolean } | null>(null);
  const mounted = useRef(true);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (simulated) {
      setRows(createSimulatedDevices());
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
    setError('');
    try {
      if (onCopyText) await onCopyText(token);
      else if (navigator.clipboard) await navigator.clipboard.writeText(token);
      else throw new Error('clipboard_unavailable');
      if (!mounted.current) return;
      setRotated((prev) => (prev ? { ...prev, copied: true } : prev));
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mounted.current) {
          setRotated((prev) => (prev ? { ...prev, copied: false } : prev));
        }
      }, COPY_SUCCESS_MS);
    } catch {
      if (mounted.current) setError('复制新令牌失败，请手动选中上方令牌复制。');
    }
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
      setConfirmRotateId('');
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
      if (mounted.current) setConfirmRotateId('');
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '轮换令牌失败');
    } finally {
      if (mounted.current) setBusyId('');
    }
  };

  const actionsAvailable = simulated || Boolean(onRevoke && onRotate);
  const note = actionsAvailable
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
          <button type="button" className="btn btn-sm" style={{ marginLeft: 'auto' }} disabled={loading} onClick={() => void refresh()} data-tool="command">
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
            刷新
          </button>
        )}
      </div>
      <p className="lg-subtext" style={{ margin: '4px 0 8px' }}>
        {note}
      </p>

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
                    {confirmRotateId === row.id ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={busyId === row.id}
                          onClick={() => void rotate(row.id)} data-tool="command"
                        >
                          {busyId === row.id ? '轮换中…' : '确认轮换'}
                        </button>
                        <button type="button" className="btn btn-sm" onClick={() => setConfirmRotateId('')} data-tool="command">
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busyId === row.id}
                        onClick={() => {
                          setConfirmRotateId(row.id);
                          setConfirmRevokeId('');
                        }} data-tool="command"
                      >
                        {rotated?.deviceId === row.id ? <ShieldCheck size={13} /> : <RefreshCw size={13} />}
                        轮换令牌
                      </button>
                    )}
                    {confirmRevokeId === row.id ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-vermilion btn-sm"
                          disabled={busyId === row.id}
                          onClick={() => void revoke(row.id)} data-tool="command"
                        >
                          确认撤销
                        </button>
                        <button type="button" className="btn btn-sm" onClick={() => setConfirmRevokeId('')} data-tool="command">
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busyId === row.id}
                        onClick={() => {
                          setConfirmRevokeId(row.id);
                          setConfirmRotateId('');
                        }} data-tool="command"
                      >
                        <ShieldOff size={13} />
                        撤销
                      </button>
                    )}
                  </div>
                )}
              </div>
              {confirmRotateId === row.id && (
                <div className="paired-rotate-confirm" role="alert">
                  <span>
                    轮换后，旧令牌会立即失效，该设备将无法继续同步，直到你更新为新令牌。确认继续吗？
                  </span>
                </div>
              )}
              {rotated?.deviceId === row.id && (
                <div className="soft-banner" style={{ marginTop: 8, fontSize: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div>新令牌仅显示一次，请复制并更新到该设备：</div>
                  <code className="path-chip" style={{ userSelect: 'all', wordBreak: 'break-all' }}>{rotated.token}</code>
                  <div className="paired-token-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => void copyToken(rotated.token)} data-tool="command"
                    >
                      {rotated.copied ? <CopySuccess /> : <><Copy size={13} />复制新令牌</>}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => setRotated(null)} data-tool="command"
                    >
                      <EyeOff size={13} />
                      我已保存，隐藏令牌
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
