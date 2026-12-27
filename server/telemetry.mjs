export function snapshotDevice(d) {
  return {
    id: d.id,
    name: d.name,
    platform: d.platform,
    pairedAt: d.pairedAt,
    lastSeenAt: d.lastSeenAt,
    sampleEpoch: d.sampleEpoch || Math.floor((d.lastSeenAt || 0) / 1000),
    enforcedPolicyDigest: d.enforcedPolicyDigest || '',
    activeProcess: d.activeProcess,
    activeUrl: d.activeUrl,
    extensionConnected: d.extensionConnected,
    desktopWatcherReady: d.desktopWatcherReady,
  };
}

export function telemetryFreshness(devices, currentDigest, nowMs) {
  if (!devices.length) {
    return {
      hasDevice: false,
      isFresh: false,
      policyMatches: false,
      ageSeconds: null,
      currentPolicyDigest: currentDigest,
      warning: '尚未配对任何桌面设备',
    };
  }

  let latest = devices[0];
  for (const device of devices) {
    if ((device.lastSeenAt || 0) > (latest.lastSeenAt || 0)) latest = device;
  }
  const nowSec = Math.floor(nowMs / 1000);
  const sampleEpoch = latest.sampleEpoch || Math.floor((latest.lastSeenAt || 0) / 1000);
  const ageSeconds = nowSec - sampleEpoch;
  const isFresh = ageSeconds >= -5 && ageSeconds <= 30;
  const enforcedDigest = latest.enforcedPolicyDigest || '';
  const policyMatches = Boolean(enforcedDigest && currentDigest && enforcedDigest === currentDigest);

  let warning = '';
  if (!isFresh) {
    warning = `桌面端遥测已过期（距今 ${ageSeconds} 秒，新鲜阈值 -5..30 秒）`;
  } else if (enforcedDigest && !policyMatches) {
    warning = '桌面端尚未同步到最新签名策略（policy_sha256 不一致）';
  }

  return {
    hasDevice: true,
    deviceId: latest.id,
    deviceName: latest.name,
    sampleEpoch,
    ageSeconds,
    isFresh,
    policyMatches,
    enforcedPolicyDigest: enforcedDigest,
    currentPolicyDigest: currentDigest,
    warning,
  };
}
