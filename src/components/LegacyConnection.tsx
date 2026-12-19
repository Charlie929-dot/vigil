import { useState } from 'react';
import { GuardianBrainSetup, type GuardianBrainSetupProps } from './GuardianBrainSetup';

export function LegacyConnection({
  connect,
  ...props
}: GuardianBrainSetupProps & {
  connect: (url?: string, code?: string) => Promise<void>;
}) {
  const [open, toggle] = useState(false);
  const [address, setAddress] = useState('');
  const [pairing, setPairing] = useState('');
  const [error, show] = useState('');
  const [busy, setBusy] = useState(false);
  async function switchEngine(remote: boolean) {
    setBusy(true);
    show('');
    try {
      await connect(remote ? address.trim() : undefined, remote ? pairing.trim() : undefined);
      setPairing('');
    } catch (e) {
      show(e instanceof Error ? e.message : '无法切换连接');
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="drawer-section" onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>高级 · 旧版服务器与 Personal Agent</summary>
      {open && (
        <>
          <p>远程配对会切换当前守护服务器。接入仅能申请的伙伴请使用「外部助手」。</p>
          <fieldset disabled={busy}>
            <input
              className="text-input"
              placeholder="服务器 URL"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
            <input
              className="text-input"
              type="password"
              autoComplete="off"
              placeholder="配对码"
              value={pairing}
              onChange={(e) => setPairing(e.target.value)}
            />
            <button
              className="btn"
              disabled={!address.trim() || !pairing.trim()}
              onClick={() => switchEngine(true)}
            >
              配对并切换
            </button>
            {props.runtime.connectionMode !== 'local' && (
              <button className="btn" onClick={() => switchEngine(false)}>
                切回本机
              </button>
            )}
          </fieldset>
          {error && <p role="alert">{error}</p>}
          <GuardianBrainSetup {...props} compact />
        </>
      )}
    </details>
  );
}
