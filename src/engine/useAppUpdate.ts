import { useEffect, useState } from 'react';
import type { AppUpdateState } from '../types';
import { CLIENT_VIGIL_VERSION } from './version';
import { inTour, tourId } from './tourFrame';

const exampleVersion = CLIENT_VIGIL_VERSION.replace(/\d+$/, patch => String(Number(patch) + 1));
const example: AppUpdateState = {
  phase: 'available', currentVersion: CLIENT_VIGIL_VERSION, latestVersion: exampleVersion, isPortable: false,
  assetName: `VIGIL-Setup-${exampleVersion}.exe`,
  releaseNotes: '模拟版本 · 支持从悬浮球查看更新，点击倒计时可修改时长。',
};

export function useAppUpdate() {
  const desktop = inTour ? undefined : window.vigilDesktop;
  const [updateState, setState] = useState<AppUpdateState>(() =>
    inTour && tourId === 'updates' ? example : { phase: 'idle', currentVersion: example.currentVersion, isPortable: false });
  useEffect(() => {
    if (!desktop?.getUpdateState) return;
    // A push received while the initial snapshot is in flight takes precedence.
    let acceptSnapshot = true;
    const unsubscribe = desktop.onUpdateState?.(state => {
      acceptSnapshot = false;
      setState(state);
    });
    void desktop.getUpdateState().then(state => {
      if (acceptSnapshot) setState(state);
    }).catch(() => {});
    return () => { acceptSnapshot = false; unsubscribe?.(); };
  }, [desktop]);

  useEffect(() => {
    if (desktop) return;
    const { phase, currentVersion } = updateState;
    const next: AppUpdateState | undefined =
      phase === 'checking' ? (currentVersion === example.latestVersion
        ? { phase: 'up_to_date', currentVersion, isPortable: false } : example)
      : phase === 'downloading' ? { ...updateState, phase: 'verifying', percent: 100 }
      : phase === 'verifying' ? { ...updateState, phase: 'ready', verifiedSha256: '模拟校验' }
      : phase === 'installing' ? { phase: 'up_to_date', currentVersion: exampleVersion, isPortable: false }
      : undefined;
    if (!next) return;
    const timer = window.setTimeout(() => setState(next), 500);
    return () => window.clearTimeout(timer);
  }, [desktop, updateState]);

  function failed(error: unknown) {
    setState(prev => ({ ...prev, phase: 'error', error: String(error) }));
  }
  async function handleCheckUpdate() {
    if (!desktop) return setState(prev => ({ ...prev, phase: 'checking' }));
    try { if (desktop.checkForUpdates) setState(await desktop.checkForUpdates()); }
    catch (error) { failed(error); }
  }
  async function handleDownloadUpdate() {
    if (!desktop) return setState(prev => ({ ...prev, phase: 'downloading', percent: 45 }));
    try { if (desktop.downloadUpdate) setState(await desktop.downloadUpdate()); }
    catch (error) { failed(error); }
  }
  async function handleInstallUpdate() {
    if (!desktop) return setState(prev => ({ ...prev, phase: 'installing' }));
    try {
      const result = await desktop.installUpdate?.();
      if (result && !result.ok) failed(result.error || '安装失败');
    } catch (error) { failed(error); }
  }

  const { phase } = updateState;
  const notice = phase === 'available' || phase === 'ready' ? phase : undefined;
  return { updateState, notice, simulated: !desktop, handleCheckUpdate, handleDownloadUpdate, handleInstallUpdate };
}
