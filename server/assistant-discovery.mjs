import { RULE_SCOPES } from './limits.js';
import { adapterTools, aliases, operationCatalog } from './assistant-catalog.mjs';
import { VIGIL_VERSION, VIGIL_PROTOCOL_VERSION } from './version.mjs';

const OFFLINE_CAPABLE_GOAL_TOOLS = new Set([
  'vigil_list_goals',
  'vigil_create_goal',
  'vigil_update_goal',
  'vigil_add_goal_note',
  'vigil_move_goal',
  'vigil_delete_goal',
  'vigil_restore_goal',
  'vigil_goal_receipt',
]);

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
  return [legacy,...aliases.filter(t=>allowed.includes(t.name.slice(6))),...goalTools];
}

export function discover(context) {
  const {paired,scope,rules,ruleScope,emergency,desktop,accessRevision} = context;
  const hasFullGoals = paired === true && scope === 'all' && desktop === true;
  const effectiveRuleScope = !paired
    ? 'off'
    : RULE_SCOPES.includes(ruleScope)
      ? ruleScope
      : (ruleScope === undefined && rules === true ? 'collab' : 'off');
  return {
    apiVersion:VIGIL_PROTOCOL_VERSION, catalogRevision:VIGIL_VERSION + '/2',
    accessRevision:accessRevision ?? '0',
    permissions:{attachments:hasFullGoals && context.attachments === true,scope:paired && scope === 'all' ? scope : 'off',
      rules:effectiveRuleScope !== 'off', ruleScope:effectiveRuleScope, emergency:!!paired && emergency === true, desktop:!!paired && desktop === true},
    changes:[
      '按当前授权与桌面在线状态返回可用工具；桌面离线时仍支持目标离线持久化排队（queued_offline）与近期只读快照。',
      '支持 vigil_add_goal_note、写入附带 collabNote、patch.appendNote、根目标附件清单与协作规范 playbook。',
      '支持在事件流中实时推送目录与权限变更（event: catalog）。',
    ],
    tools:catalogFor(context),
  };
}

// Only expose operations understood locally. Remote strings never become executable schemas or instructions.
export function intersectTools(summary) {
  if (!Array.isArray(summary?.tools)) return catalogFor({});
  const names = new Set(summary.tools.map(tool=>tool.name));
  const remoteActions = summary.tools.find(t=>t.name==='vigil_request')?.inputSchema?.properties?.action?.enum;
  const paired = Array.isArray(remoteActions) && remoteActions.some(a => a !== 'pair');
  const local = catalogFor({...summary.permissions,paired});
  const action = local[0].inputSchema.properties.action;
  action.enum = action.enum.filter(a=>a==='pair' || (Array.isArray(remoteActions) && remoteActions.includes(a)));
  return local.filter(t=>t.name==='vigil_request' || names.has(t.name));
}
