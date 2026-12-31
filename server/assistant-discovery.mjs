import { RULE_SCOPES } from './limits.js';
import { adapterTools, aliases, operationCatalog } from './assistant-catalog.mjs';
import { instructionsFor } from './mcp-rpc.mjs';
import { VIGIL_VERSION, VIGIL_PROTOCOL_VERSION } from './version.mjs';

const CANONICAL_INSTRUCTIONS = instructionsFor([...adapterTools, ...aliases, ...operationCatalog]);

// Pure-JS deterministic hash (browser-safe, no node:crypto dependency).
function shortHash8(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ ((code << 7) | (code >>> 1)), 0x85ebca6b);
  }
  const mixed = ((h1 ^ (h2 >>> 13)) >>> 0);
  return mixed.toString(16).padStart(8, '0');
}

export function computeCatalogRevision({
  version = VIGIL_VERSION,
  adapterTools: baseAdapterTools = adapterTools,
  aliases: baseAliases = aliases,
  operationCatalog: baseOperations = operationCatalog,
  instructions = CANONICAL_INSTRUCTIONS,
} = {}) {
  const digest = shortHash8(JSON.stringify({
    adapterTools: baseAdapterTools,
    aliases: baseAliases,
    operationCatalog: baseOperations,
    instructions,
  }));
  return `${version}/${digest}`;
}

export const CATALOG_REVISION = computeCatalogRevision();
export const ADAPTER_VERSION = VIGIL_VERSION;
export const ADAPTER_VERSION_HEADER = 'X-Vigil-Adapter-Version';
export const CATALOG_REVISION_HEADER = 'X-Vigil-Catalog-Revision';
export const ADAPTER_UPGRADE_HEADER = 'X-Vigil-Adapter-Upgrade';
export const ADAPTER_VERSION_RE = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/;
export const CATALOG_REVISION_RE = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}\/[0-9a-f]{8}$/;

export function normalizeAdapterVersion(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return ADAPTER_VERSION_RE.test(trimmed) ? trimmed : '';
}

export function normalizeCatalogRevision(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return CATALOG_REVISION_RE.test(trimmed) ? trimmed : '';
}

function compareSemver(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

export function evaluateAdapterVersion({
  adapterVersion = '',
  catalogRevision = '',
  expectedVersion = VIGIL_VERSION,
  expectedCatalogRevision = CATALOG_REVISION,
} = {}) {
  const reportedVersion = normalizeAdapterVersion(adapterVersion);
  const reportedCatalog = normalizeCatalogRevision(catalogRevision);
  const expectedVer = normalizeAdapterVersion(expectedVersion) || String(expectedVersion || '');
  const expectedCat = normalizeCatalogRevision(expectedCatalogRevision) || String(expectedCatalogRevision || '');

  if (!reportedVersion && !reportedCatalog) {
    return {
      status: 'unknown',
      mismatch: false,
      upgradeAvailable: undefined,
      adapterVersion: '',
      catalogRevision: '',
      expectedVersion: expectedVer,
      expectedCatalogRevision: expectedCat,
      notice: undefined,
    };
  }

  const versionCmp = reportedVersion && normalizeAdapterVersion(expectedVer)
    ? compareSemver(reportedVersion, expectedVer)
    : 0;
  const catalogMismatch = Boolean(reportedCatalog && expectedCat && reportedCatalog !== expectedCat);

  let status = 'ok';
  let upgradeAvailable = false;
  let mismatch = false;

  if (reportedVersion && versionCmp < 0) {
    status = 'adapter_outdated';
    upgradeAvailable = true;
    mismatch = true;
  } else if (reportedVersion && versionCmp > 0) {
    status = 'server_outdated';
    upgradeAvailable = false;
    mismatch = true;
  } else if (catalogMismatch) {
    status = 'catalog_mismatch';
    upgradeAvailable = true;
    mismatch = true;
  }

  if (!mismatch) {
    return {
      status,
      mismatch: false,
      upgradeAvailable,
      adapterVersion: reportedVersion,
      catalogRevision: reportedCatalog,
      expectedVersion: expectedVer,
      expectedCatalogRevision: expectedCat,
      notice: undefined,
    };
  }

  let message = '';
  let command = '';
  if (status === 'adapter_outdated') {
    const catalogNote = catalogMismatch
      ? `，且工具目录修订号（${reportedCatalog}）与服务端（${expectedCat}）不一致`
      : '';
    message = `检测到外部助手适配器版本（v${reportedVersion}）落后于当前 VIGIL 服务端（v${expectedVer}）${catalogNote}，请提醒用户升级适配器（运行 ~/.vigil-companion/vigil-upgrade 或在 VIGIL 桌面端「外部助手」复制原位升级指令，无需重新配对）。`;
    command = '~/.vigil-companion/vigil-upgrade';
  } else if (status === 'catalog_mismatch') {
    message = `检测到外部助手工具目录修订号（${reportedCatalog}）与当前 VIGIL 服务端（${expectedCat}）不一致，可能缺少最新工具定义或参数说明，请提醒用户升级适配器（运行 ~/.vigil-companion/vigil-upgrade 或在 VIGIL 桌面端「外部助手」复制原位升级指令）。`;
    command = '~/.vigil-companion/vigil-upgrade';
  } else {
    message = `检测到外部助手适配器版本（v${reportedVersion}）高于当前 VIGIL 服务端（v${expectedVer}），请提醒用户升级 VIGIL 桌面端/服务端以对齐版本。`;
  }

  const notice = {
    status,
    mismatch: true,
    upgradeRequired: status !== 'server_outdated',
    ...(reportedVersion ? { adapterVersion: reportedVersion } : {}),
    expectedVersion: expectedVer,
    ...(reportedCatalog ? { catalogRevision: reportedCatalog } : {}),
    expectedCatalogRevision: expectedCat,
    message,
    ...(command ? { command } : {}),
  };

  return {
    status,
    mismatch: true,
    upgradeAvailable,
    adapterVersion: reportedVersion,
    catalogRevision: reportedCatalog,
    expectedVersion: expectedVer,
    expectedCatalogRevision: expectedCat,
    notice,
  };
}

function readHeaderValue(headers, name) {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  if (typeof headers.get === 'function') {
    const value = headers.get(lower);
    return value === null ? undefined : value;
  }
  if (typeof headers === 'object') {
    const value = headers[lower] ?? headers[name];
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

export function extractAdapterReport(headers, body, meta, clientInfo) {
  const fromBodyVersion = body && typeof body === 'object' ? body.adapterVersion : undefined;
  const fromBodyCatalog = body && typeof body === 'object' ? body.catalogRevision : undefined;
  const fromMetaVersion = meta && typeof meta === 'object' ? meta['vigil/adapterVersion'] : undefined;
  const fromMetaCatalog = meta && typeof meta === 'object' ? meta['vigil/catalogRevision'] : undefined;
  const fromClientVersion = clientInfo && typeof clientInfo === 'object' &&
    typeof clientInfo.name === 'string' && clientInfo.name.startsWith('vigil-')
    ? clientInfo.version
    : undefined;
  const fromHeaderVersion = readHeaderValue(headers, ADAPTER_VERSION_HEADER);
  const fromHeaderCatalog = readHeaderValue(headers, CATALOG_REVISION_HEADER);

  const adapterVersion = fromBodyVersion !== undefined
    ? fromBodyVersion
    : fromMetaVersion !== undefined
      ? fromMetaVersion
      : fromHeaderVersion !== undefined
        ? fromHeaderVersion
        : fromClientVersion;

  const catalogRevision = fromBodyCatalog !== undefined
    ? fromBodyCatalog
    : fromMetaCatalog !== undefined
      ? fromMetaCatalog
      : fromHeaderCatalog;

  return {
    ...(adapterVersion !== undefined ? { adapterVersion } : {}),
    ...(catalogRevision !== undefined ? { catalogRevision } : {}),
  };
}


const OFFLINE_CAPABLE_GOAL_TOOLS = new Set([
  'vigil_list_goals',
  'vigil_create_goal',
  'vigil_update_goal',
  'vigil_move_goal',
  'vigil_delete_goal',
  'vigil_restore_goal',
  'vigil_goal_receipt',
]);
export const HIDDEN_ALIAS_TOOLS = new Set(['vigil_discipline_heartbeat']);

export function catalogFor({paired,scope,rules,ruleScope,emergency,desktop,attachments = false}) {
  const [legacy] = structuredClone(adapterTools);
  const hasGoalScope = paired === true && scope === 'all';
  const hasFullGoals = hasGoalScope && desktop === true;
  const hasRules = ruleScope === 'auto' || ruleScope === 'collab' || (ruleScope === undefined && rules === true);
  const allowed = legacy.inputSchema.properties.action.enum.filter(action => {
    if (action === 'pair') return true;
    if (paired !== true) return false;
    if (action.includes('rules')) return hasRules;
    if (action.startsWith('emergency_')) return emergency === true;
    return true;
  });
  legacy.inputSchema.properties.action.enum = allowed;
  if (!paired) {
    legacy.description = '调用 pair 核对身份，本机确认后刷新工具列表。';
    legacy.inputSchema.properties = { action:legacy.inputSchema.properties.action };
  }
  // Keep presence local to dispatch. Offline peers still see queueable goal tools.
  if (hasGoalScope && desktop === false)
    Object.defineProperty(legacy,'goalsOffline',{value:true});
  const goalTools = hasFullGoals
    ? operationCatalog.filter(t => attachments === true || !t.name.startsWith('vigil_attachment_'))
    : hasGoalScope
      ? operationCatalog.filter(t => OFFLINE_CAPABLE_GOAL_TOOLS.has(t.name))
      : [];
  return [legacy,...aliases.filter(t=>!HIDDEN_ALIAS_TOOLS.has(t.name) && allowed.includes(t.name.slice(6))),...goalTools];
}

export function discover(context) {
  const {paired,scope,rules,ruleScope,emergency,desktop,accessRevision} = context;
  const hasFullGoals = paired === true && scope === 'all' && desktop === true;
  const effectiveRuleScope = !paired
    ? 'off'
    : RULE_SCOPES.includes(ruleScope)
      ? ruleScope
      : (ruleScope === undefined && rules === true ? 'collab' : 'off');
  const tools = catalogFor(context);
  return {
    apiVersion:VIGIL_PROTOCOL_VERSION, catalogRevision:CATALOG_REVISION,
    accessRevision:accessRevision ?? '0',
    permissions:{attachments:hasFullGoals && context.attachments === true,scope:paired && scope === 'all' ? scope : 'off',
      rules:effectiveRuleScope !== 'off', ruleScope:effectiveRuleScope, emergency:!!paired && emergency === true, desktop:!!paired && desktop === true},
    changes:[
      '按当前授权与桌面在线状态返回可用工具；桌面离线时仍支持目标离线持久化排队（queued_offline）与只读快照。',
      '统一备注流（notes/note）：vigil_update_goal 支持免 baseRevision 纯追加备注或批量修改，不再拆分独立协作备注概念。',
      '接口减负与过滤：todayGoals 默认精简为根目标摘要与计数，写操作与 batch 回执不再附带全量 todayGoals；vigil_list_goals 支持 rootId、summary、fields 过滤（按 rootId/parentId 查树，不按名字猜）。',
      '错误诊断增强：REVISION_CONFLICT 回带目标最新快照 latestSnapshot（不盲覆盖），限流与队列满错误补充 retryAfterMs 字段。',
      '支持在事件流中实时推送目录与权限变更（event: catalog）。',
    ],
    instructions:instructionsFor(tools),
    tools,
  };
}

export const LOCAL_ONLY_TOOLS = new Set(['vigil_attachment_fetch', 'vigil_attachment_put']);
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;

// The desktop/server catalog is the single source of truth for remote tools, schemas, and instructions.
// Validate structure fail-closed and never let remote definitions shadow local-only adapter tools.
export function resolveRemoteTools(summary) {
  if (!Array.isArray(summary?.tools)) return catalogFor({});
  const seen = new Set();
  const valid = [];
  for (const tool of summary.tools) {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) continue;
    if (typeof tool.name !== 'string' || !TOOL_NAME_RE.test(tool.name)) continue;
    if (LOCAL_ONLY_TOOLS.has(tool.name) || seen.has(tool.name)) continue;
    if (typeof tool.description !== 'string' || !tool.description.trim() || tool.description.length > 16384) continue;
    if (!tool.inputSchema || typeof tool.inputSchema !== 'object' || Array.isArray(tool.inputSchema)) continue;
    if (tool.inputSchema.type !== 'object') continue;
    seen.add(tool.name);
    const cloned = structuredClone(tool);
    Object.defineProperty(cloned, 'remoteTool', { value: true });
    valid.push(cloned);
  }
  const requestIndex = valid.findIndex(t => t.name === 'vigil_request');
  if (requestIndex < 0) return catalogFor({});
  const requestTool = valid[requestIndex];
  const remoteActions = requestTool.inputSchema?.properties?.action?.enum;
  if (!Array.isArray(remoteActions) || !remoteActions.every(a => typeof a === 'string' && TOOL_NAME_RE.test(a))) {
    return catalogFor({});
  }
  if (requestIndex > 0) {
    valid.splice(requestIndex, 1);
    valid.unshift(requestTool);
  }
  if (summary.permissions?.scope === 'all' && summary.permissions?.desktop === false) {
    Object.defineProperty(requestTool, 'goalsOffline', { value: true });
  }
  return valid;
}

export function resolveRemoteInstructions(summary, tools, fallback) {
  if (typeof summary?.instructions === 'string' && summary.instructions.trim() && summary.instructions.length <= 32768) {
    return summary.instructions;
  }
  return instructionsFor(tools, fallback);
}

export const intersectTools = resolveRemoteTools;
