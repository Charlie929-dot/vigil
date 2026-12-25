import { useEffect, useState } from 'react';
import type { AppUpdateState } from '../types';
import { CLIENT_VIGIL_VERSION } from './version';
import { inTour, tourId } from './tourFrame';

const exampleVersion = CLIENT_VIGIL_VERSION.replace(/\d+$/, patch => String(Number(patch) + 1));
const exampleReleaseNotes = [
  '• 主界面支持快捷更新弹窗，无需进入设置即可查看更新内容、一键下载和安装。',
  '• 支持在主界面顶栏与提醒条实时查看下载进度与 SHA-256 校验状态。',
  '• 优化桌面与网页预览的交互体验，修复若干已知问题。',
].join('\n');
const example: AppUpdateState = {
  phase: 'available',
  currentVersion: CLIENT_VIGIL_VERSION,
  latestVersion: exampleVersion,
  releaseNotes: exampleReleaseNotes,
  isPortable: false,
  assetName: `VIGIL-Setup-${exampleVersion}.exe`,
  totalBytes: 68 * 1024 * 1024,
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
    const { phase, currentVersion, channel = 'stable' } = updateState;
    const latestVersion = channel === 'nightly' ? exampleVersion + '-nightly.42' : exampleVersion;
    const next: AppUpdateState | undefined =
      phase === 'checking' ? (currentVersion === latestVersion
        ? { phase: 'up_to_date', currentVersion, channel, isPortable: false } : { ...example, currentVersion, channel, latestVersion, assetName: `VIGIL-Setup-${latestVersion}.exe` })
      : phase === 'downloading' ? { ...updateState, phase: 'verifying', percent: 100 }
      : phase === 'verifying' ? { ...updateState, phase: 'ready', verifiedSha256: '模拟校验' }
      : phase === 'installing' ? { phase: 'up_to_date', currentVersion: latestVersion, channel, isPortable: false }
      : undefined;
    if (!next) return;
    const timer = window.setTimeout(() => setState(next), 500);
    return () => window.clearTimeout(timer);
  }, [desktop, updateState]);

  function failed(error: unknown) {
    setState(prev => ({ ...prev, phase: 'error', error: String(error) }));
  }
  async function handleCheckUpdate(channel = updateState.channel) {
    if (!desktop) return setState(prev => ({ currentVersion: prev.currentVersion, isPortable: false, channel, phase: 'checking' }));
    try { if (desktop.checkForUpdates) setState(await desktop.checkForUpdates(channel)); }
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
  function handleSimulateUpdate() {
    if (desktop) return;
    setState(prev => {
      const channel = prev.channel ?? 'stable';
      const latestVersion = channel === 'nightly' ? `${exampleVersion}-nightly.42` : exampleVersion;
      return {
        ...example,
        channel,
        latestVersion,
        assetName: `VIGIL-Setup-${latestVersion}.exe`,
      };
    });
  }

  const { phase } = updateState;
  const notice = phase === 'available' || phase === 'ready' ? phase : undefined;
  return {
    updateState,
    notice,
    simulated: !desktop,
    handleCheckUpdate,
    handleDownloadUpdate,
    handleInstallUpdate,
    handleSimulateUpdate,
  };
}
