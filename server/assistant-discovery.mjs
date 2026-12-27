import { adapterTools, aliases, LEGACY_GOAL_ACTIONS, operationCatalog } from './assistant-catalog.mjs';
import { VIGIL_VERSION, VIGIL_PROTOCOL_VERSION } from './version.mjs';

export function catalogFor({paired,scope,rules,ruleScope,emergency,desktop,attachments = false}) {
  const [legacy] = structuredClone(adapterTools);
  const hasFullGoals = paired === true && scope === 'all' && desktop === true;
  const hasRules = ruleScope === 'auto' || ruleScope === 'collab' || (ruleScope === undefined && rules === true);
  const allowed = legacy.inputSchema.properties.action.enum.filter(action => {
    if (action === 'pair') return true;
    if (paired !== true) return false;
    if (LEGACY_GOAL_ACTIONS.includes(action)) return !hasFullGoals && (scope === 'own' || scope === 'all');
    if (action.includes('rules')) return hasRules;
    if (action.startsWith('emergency_')) return emergency === true;
    return true;
  });
  legacy.inputSchema.properties.action.enum = allowed;
  if (!paired) {
    legacy.description = '调用 pair 核对身份，本机确认后刷新工具列表。';
    legacy.inputSchema.properties = { action:legacy.inputSchema.properties.action };
  }
  return [legacy,...aliases.filter(t=>allowed.includes(t.name.slice(6))),
    ...(hasFullGoals ? operationCatalog.filter(t=>attachments === true || !t.name.startsWith('vigil_attachment_')) : [])];
}

export function discover(context) {
  const {paired,scope,rules,ruleScope,emergency,desktop,accessRevision} = context;
  const hasFullGoals = paired === true && scope === 'all' && desktop === true;
  const effectiveRuleScope = !paired
    ? 'off'
    : (ruleScope === 'auto' || ruleScope === 'collab' || ruleScope === 'off')
      ? ruleScope
      : (ruleScope === undefined && rules === true ? 'collab' : 'off');
  return {
    apiVersion:VIGIL_PROTOCOL_VERSION, catalogRevision:VIGIL_VERSION + '/1',
    accessRevision:accessRevision ?? '0',
    permissions:{attachments:hasFullGoals && context.attachments === true,scope:paired && ['own','all'].includes(scope) ? scope : 'off',
      rules:effectiveRuleScope !== 'off', ruleScope:effectiveRuleScope, emergency:!!paired && emergency === true, desktop:!!paired && desktop === true},
    changes:[
      '按当前授权与桌面在线状态仅返回当前支持的工具；已授权全部目标且桌面在线时直接暴露 vigil_list_goals 等新版目标工具。',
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
