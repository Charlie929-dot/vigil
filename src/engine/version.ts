import type { VerifiedServerSnapshot } from '../types';
import { VIGIL_CAPABILITIES } from '../../server/version.mjs';

export const CLIENT_VIGIL_VERSION = '2.13.0';
export const CLIENT_EXPECTED_PROTOCOL_VERSION = 3;

export const REQUIRED_SERVER_CAPABILITIES = [...VIGIL_CAPABILITIES] as const;

export type ServerCompatStatus =
  | 'ok'
  | 'legacy_incompatible'
  | 'server_outdated'
  | 'bridge_outdated'
  | 'both_outdated';

export interface ServerVersionCompatibility {
  status: ServerCompatStatus;
  /** True only for pre-v2.2.0 servers missing relay & agentBrain entirely (blocks chat). */
  isLegacyIncompatible: boolean;
  /** True whenever server or connected PA bridge lags behind expected protocol version. */
  needsUpgrade: boolean;
  serverVersion: string;
  serverProtocolVersion: number;
  expectedProtocolVersion: number;
  bridgeVersion: string;
  bridgeProtocolVersion: number | null;
  missingCapabilities: string[];
  badgeLabel: string;
  summary: string;
}

export interface ServerUpgradeAction {
  title: string;
  description: string;
  badge: string;
  highlight: boolean;
}

export function describeServerUpgrade(
  compat: Pick<ServerVersionCompatibility, 'status' | 'needsUpgrade'>,
): ServerUpgradeAction {
  if (compat.status === 'bridge_outdated') {
    return {
      title: '升级 PA Bridge',
      description: '更新并重启运行中的 server/bridge.mjs，使其与当前服务端协议对齐。',
      badge: '需要升级',
      highlight: true,
    };
  }
  if (compat.status === 'both_outdated') {
    return {
      title: '升级服务端与 PA Bridge',
      description: '同步更新服务端和运行中的 server/bridge.mjs。',
      badge: '需要升级',
      highlight: true,
    };
  }
  const serverOutdated = compat.needsUpgrade && compat.status !== 'ok';
  return {
    title: '升级现有服务端',
    description: '让助手或运维终端把服务端更新到当前版本并重启。',
    badge: serverOutdated ? '需要升级' : '',
    highlight: serverOutdated,
  };
}

export function evaluateServerCompatibility(
  snapshot: Pick<
    VerifiedServerSnapshot,
    'serverVersion' | 'serverProtocolVersion' | 'serverCapabilities' | 'agentBrain' | 'relayPresence'
  > | null | undefined,
): ServerVersionCompatibility {
  if (!snapshot) {
    return {
      status: 'ok',
      isLegacyIncompatible: false,
      needsUpgrade: false,
      serverVersion: '',
      serverProtocolVersion: 0,
      expectedProtocolVersion: CLIENT_EXPECTED_PROTOCOL_VERSION,
      bridgeVersion: '',
      bridgeProtocolVersion: null,
      missingCapabilities: [],
      badgeLabel: '',
      summary: '',
    };
  }

  const isLegacyIncompatible = !snapshot.serverVersion && !snapshot.agentBrain;
  const serverVersion = String(snapshot.serverVersion || '');
  const rawProto = Number(snapshot.serverProtocolVersion);
  const serverProtocolVersion = Number.isFinite(rawProto) && rawProto >= 1 ? Math.floor(rawProto) : 0;

  const capSet = new Set(
    Array.isArray(snapshot.serverCapabilities)
      ? snapshot.serverCapabilities.map((c) => String(c || '').trim())
      : [],
  );
  const missingCapabilities =
    capSet.size > 0
      ? REQUIRED_SERVER_CAPABILITIES.filter((cap) => !capSet.has(cap))
      : serverProtocolVersion < CLIENT_EXPECTED_PROTOCOL_VERSION
        ? [...REQUIRED_SERVER_CAPABILITIES]
        : [];

  const liveAgents = Array.isArray(snapshot.relayPresence?.agents) ? snapshot.relayPresence!.agents : [];
  let bridgeVersion = '';
  let bridgeProtocolVersion: number | null = null;
  let bridgeOutdated = false;
  if (liveAgents.length > 0) {
    const outdatedAgent = liveAgents.find((a) => {
      const p = Number(a?.protocolVersion);
      return !Number.isFinite(p) || p < CLIENT_EXPECTED_PROTOCOL_VERSION;
    });
    const refAgent = outdatedAgent || liveAgents[0];
    bridgeVersion = String(refAgent?.bridgeVersion || '');
    const p = Number(refAgent?.protocolVersion);
    bridgeProtocolVersion = Number.isFinite(p) && p >= 1 ? Math.floor(p) : 0;
    bridgeOutdated = Boolean(outdatedAgent);
  }

  if (isLegacyIncompatible) {
    return {
      status: 'legacy_incompatible',
      isLegacyIncompatible: true,
      needsUpgrade: true,
      serverVersion,
      serverProtocolVersion,
      expectedProtocolVersion: CLIENT_EXPECTED_PROTOCOL_VERSION,
      bridgeVersion,
      bridgeProtocolVersion,
      missingCapabilities: [...REQUIRED_SERVER_CAPABILITIES],
      badgeLabel: '服务端需升级',
      summary: '当前服务器缺少实时中继与状态接口，需要升级服务端后才能启用实时对话。',
    };
  }

  const serverOutdated =
    serverProtocolVersion < CLIENT_EXPECTED_PROTOCOL_VERSION || missingCapabilities.length > 0;

  if (serverOutdated && bridgeOutdated) {
    return {
      status: 'both_outdated',
      isLegacyIncompatible: false,
      needsUpgrade: true,
      serverVersion,
      serverProtocolVersion,
      expectedProtocolVersion: CLIENT_EXPECTED_PROTOCOL_VERSION,
      bridgeVersion,
      bridgeProtocolVersion,
      missingCapabilities,
      badgeLabel: '服务端可升级',
      summary: `检测到服务端（protocol v${serverProtocolVersion || 1}）与 PA Bridge（protocol v${bridgeProtocolVersion || 1}）均落后于客户端（protocol v${CLIENT_EXPECTED_PROTOCOL_VERSION}），建议同步升级以启用定时锁站、断线修复与防重复执行保护。`,
    };
  }

  if (serverOutdated) {
    return {
      status: 'server_outdated',
      isLegacyIncompatible: false,
      needsUpgrade: true,
      serverVersion,
      serverProtocolVersion,
      expectedProtocolVersion: CLIENT_EXPECTED_PROTOCOL_VERSION,
      bridgeVersion,
      bridgeProtocolVersion,
      missingCapabilities,
      badgeLabel: '服务端可升级',
      summary: `检测到服务端 ${serverVersion || '旧版'}（protocol v${serverProtocolVersion || 1}）落后于客户端（protocol v${CLIENT_EXPECTED_PROTOCOL_VERSION}），建议升级服务端并重启 PA Bridge。`,
    };
  }

  if (bridgeOutdated) {
    return {
      status: 'bridge_outdated',
      isLegacyIncompatible: false,
      needsUpgrade: true,
      serverVersion,
      serverProtocolVersion,
      expectedProtocolVersion: CLIENT_EXPECTED_PROTOCOL_VERSION,
      bridgeVersion,
      bridgeProtocolVersion,
      missingCapabilities: [],
      badgeLabel: '桥接可升级',
      summary: `服务端协议已满足要求，但 PA Bridge（protocol v${bridgeProtocolVersion || 1}）版本落后，建议让 Agent 更新并重启 server/bridge.mjs。`,
    };
  }

  return {
    status: 'ok',
    isLegacyIncompatible: false,
    needsUpgrade: false,
    serverVersion,
    serverProtocolVersion,
    expectedProtocolVersion: CLIENT_EXPECTED_PROTOCOL_VERSION,
    bridgeVersion,
    bridgeProtocolVersion,
    missingCapabilities: [],
    badgeLabel: '',
    summary: '',
  };
}
