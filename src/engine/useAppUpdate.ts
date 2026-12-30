import { useEffect, useState } from 'react';
import type { AppUpdateState } from '../types';
import { CLIENT_VIGIL_VERSION } from './version';
import { inTour, tourId } from './tourFrame';

const SIM_TOTAL_BYTES = 40 * 1024 * 1024;
const SIM_TICK_MS = 350;
const SIM_STEP_BYTES = 6 * 1024 * 1024;
const exampleVersion = CLIENT_VIGIL_VERSION.replace(/\d+$/, patch => String(Number(patch) + 1));
const nightlyVersion = exampleVersion.replace(/\d+$/, patch => String(Number(patch) + 1)) + '-nightly.42';
const exampleReleaseNotes = [
  '### 新增',
  '- 主界面支持快捷更新弹窗，无需进入设置即可查看更新内容、一键下载和安装。',
  '- 安装并重新启动后自动弹出更新完成窗口，回顾本次更新内容。',
  '',
  '### 优化',
  '- 发现新版时主界面右上角显示醒目的更新按钮与进度，悬浮球同步提示。',
].join('\n');
const example: AppUpdateState = {
  phase: 'available',
  currentVersion: CLIENT_VIGIL_VERSION,
  latestVersion: exampleVersion,
  releaseNotes: exampleReleaseNotes,
  isPortable: false,
  assetName: `VIGIL-Setup-${exampleVersion}.exe`,
  totalBytes: 68 * 1024 * 1024,
  receivedBytes: 0,
  percent: 0,
};

export function useAppUpdate() {
  const desktop = inTour ? undefined : window.vigilDesktop;
  const [updateState, setState] = useState<AppUpdateState>(() =>
    inTour && (tourId === 'updates' || tourId === 'thoughts') ? example : { phase: 'idle', currentVersion: example.currentVersion, isPortable: false });
  const [browserDownloadNote, setBrowserDownloadNote] = useState<string | null>(null);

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
    const latestVersion = channel === 'nightly' ? nightlyVersion : exampleVersion;
    if (phase === 'downloading') {
      const total = updateState.totalBytes || SIM_TOTAL_BYTES;
      const current = updateState.receivedBytes || 0;
      const nextBytes = Math.min(total, current + SIM_STEP_BYTES);
      const timer = window.setTimeout(() => {
        if (nextBytes >= total) {
          setState(prev => ({
            ...prev,
            phase: 'verifying',
            receivedBytes: total,
            totalBytes: total,
            percent: 100,
            bytesPerSecond: undefined,
            retrying: false,
          }));
        } else {
          setState(prev => ({
            ...prev,
            phase: 'downloading',
            receivedBytes: nextBytes,
            totalBytes: total,
            percent: Math.min(99, Math.round((nextBytes / total) * 100)),
            bytesPerSecond: Math.round(SIM_STEP_BYTES * (1000 / SIM_TICK_MS)),
            retrying: false,
          }));
        }
      }, SIM_TICK_MS);
      return () => window.clearTimeout(timer);
    }
    const next: AppUpdateState | undefined =
      phase === 'checking' ? (currentVersion === latestVersion
        ? { phase: 'up_to_date', currentVersion, channel, isPortable: false }
        : { ...example, currentVersion, channel, latestVersion,
            downgradeId: channel === 'stable' && currentVersion === nightlyVersion ? crypto.randomUUID() : undefined,
            assetName: `VIGIL-Setup-${latestVersion}.exe` })
      : phase === 'verifying' ? { ...updateState, phase: 'ready', verifiedSha256: undefined, bytesPerSecond: undefined }
      : phase === 'installing' ? {
          phase: 'up_to_date',
          currentVersion: latestVersion,
          channel,
          isPortable: false,
          justUpdated: {
            fromVersion: updateState.currentVersion,
            toVersion: latestVersion,
            releaseNotes: updateState.releaseNotes || exampleReleaseNotes,
            releaseUrl: updateState.releaseUrl,
            channel,
            installedAt: Date.now(),
          },
        }
      : undefined;
    if (!next) return;
    const timer = window.setTimeout(() => setState(next), 500);
    return () => window.clearTimeout(timer);
  }, [desktop, updateState]);

  function failed(error: unknown) {
    setState(prev => ({ ...prev, phase: 'error', error: String(error), bytesPerSecond: undefined, retrying: false }));
  }
  async function handleCheckUpdate(channel = updateState.channel) {
    setBrowserDownloadNote(null);
    if (!desktop) return setState(prev => ({ currentVersion: prev.currentVersion, isPortable: false, channel, phase: 'checking' }));
    try { if (desktop.checkForUpdates) setState(await desktop.checkForUpdates(channel)); }
    catch (error) { failed(error); }
  }
  async function handleDownloadUpdate() {
    setBrowserDownloadNote(null);
    if (!desktop) {
      return setState(prev => {
        const total = prev.totalBytes || SIM_TOTAL_BYTES;
        const startBytes = prev.receivedBytes && prev.receivedBytes < total ? prev.receivedBytes : 0;
        return {
          ...prev,
          phase: 'downloading',
          receivedBytes: startBytes,
          totalBytes: total,
          percent: Math.min(99, Math.round((startBytes / total) * 100)),
          bytesPerSecond: undefined,
          retrying: false,
          retryAttempt: 0,
          maxRetries: 3,
          canRetryDownload: undefined,
          error: undefined,
        };
      });
    }
    try { if (desktop.downloadUpdate) setState(await desktop.downloadUpdate()); }
    catch (error) { failed(error); }
  }
  async function handleCancelDownload() {
    setBrowserDownloadNote(null);
    if (!desktop) {
      return setState(prev => {
        if (prev.phase !== 'downloading') return prev;
        const total = prev.totalBytes || SIM_TOTAL_BYTES;
        const kept = prev.receivedBytes || 0;
        return {
          ...prev,
          phase: 'available',
          receivedBytes: kept,
          totalBytes: total,
          percent: Math.min(99, Math.round((kept / total) * 100)),
          bytesPerSecond: undefined,
          retrying: false,
          retryAttempt: undefined,
          maxRetries: undefined,
          canRetryDownload: undefined,
          error: undefined,
        };
      });
    }
    try { if (desktop.cancelUpdateDownload) setState(await desktop.cancelUpdateDownload()); }
    catch (error) { failed(error); }
  }
  async function handleOpenBrowserDownload() {
    if (!desktop) {
      setBrowserDownloadNote('未能打开系统浏览器，请稍后重试。');
      return;
    }
    try {
      const opened = await desktop.openUpdateDownload?.();
      setBrowserDownloadNote(opened === false ? '暂无可用的官方下载地址，请先检查更新。' : null);
    } catch {
      setBrowserDownloadNote('未能打开系统浏览器，请稍后重试。');
    }
  }
  async function handleInstallUpdate(downgradeId?: string) {
    if (updateState.phase !== 'ready' || downgradeId !== updateState.downgradeId) return;
    setBrowserDownloadNote(null);
    if (!desktop) return setState(prev => prev === updateState ? { ...prev, phase: 'installing' } : prev);
    try {
      const result = await desktop.installUpdate?.(downgradeId);
      if (result && !result.ok) failed(result.error || '安装失败');
    } catch (error) { failed(error); }
  }
  function handleSimulateUpdate() {
    if (desktop) return;
    setState(prev => {
      const channel = prev.channel ?? 'stable';
      const latestVersion = channel === 'nightly' ? nightlyVersion : exampleVersion;
      return {
        ...example,
        channel,
        latestVersion,
        assetName: `VIGIL-Setup-${latestVersion}.exe`,
      };
    });
  }
  function handleSimulateUpdateCompleted() {
    if (desktop) return;
    setState(prev => {
      const channel = prev.channel ?? 'stable';
      const latestVersion = channel === 'nightly' ? nightlyVersion : exampleVersion;
      return {
        phase: 'up_to_date',
        channel,
        currentVersion: latestVersion,
        isPortable: prev.isPortable,
        justUpdated: {
          fromVersion: prev.currentVersion === latestVersion ? example.currentVersion : prev.currentVersion,
          toVersion: latestVersion,
          releaseNotes: prev.releaseNotes || exampleReleaseNotes,
          releaseUrl: prev.releaseUrl,
          channel,
          installedAt: Date.now(),
        },
      };
    });
  }
  async function handleDismissUpdateCompleted() {
    setState(prev => {
      if (!prev.justUpdated) return prev;
      const { justUpdated: _completed, ...rest } = prev;
      return rest;
    });
    if (!desktop?.dismissUpdateCompleted) return;
    try {
      const next = await desktop.dismissUpdateCompleted();
      if (next) setState(next);
    } catch {
      // The next state push or restart remains authoritative for the desktop marker.
    }
  }

  const { phase } = updateState;
  const notice = phase === 'available' || phase === 'ready' ? phase : undefined;
  return {
    updateState,
    notice,
    simulated: !desktop,
    browserDownloadNote,
    handleCheckUpdate,
    handleDownloadUpdate,
    handleCancelDownload,
    handleOpenBrowserDownload,
    handleInstallUpdate,
    handleDismissUpdateCompleted,
    previewUpdate(restart: boolean) {
      if (desktop || !import.meta.env.DEV) return () => {};
      if (restart) handleSimulateUpdateCompleted();
      else handleSimulateUpdate();
      return () => setState(updateState);
    },
    handleSimulateUpdate,
    handleSimulateUpdateCompleted,
  };
}
