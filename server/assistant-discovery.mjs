import { adapterTools, aliases, operationCatalog } from './assistant-catalog.mjs';
import { VIGIL_VERSION, VIGIL_PROTOCOL_VERSION } from './version.mjs';

export function catalogFor({paired,scope,rules,emergency,desktop,attachments = false}) {
  const [legacy] = structuredClone(adapterTools);
  const allowed = legacy.inputSchema.properties.action.enum.filter(action => {
    if (action === 'pair') return true;
    if (paired !== true) return false;
    if (action.includes('goal')) return scope === 'own' || scope === 'all';
    if (action.includes('rules')) return rules === true;
    if (action.startsWith('emergency_')) return emergency === true;
    return true;
  });
  legacy.inputSchema.properties.action.enum = allowed;
  if (!paired) {
    legacy.description = '调用 pair 核对身份，本机确认后刷新工具列表。';
    legacy.inputSchema.properties = { action:legacy.inputSchema.properties.action };
  }
  return [legacy,...aliases.filter(t=>allowed.includes(t.name.slice(6))),
    ...(paired === true && scope === 'all' && desktop === true ? operationCatalog.filter(t=>attachments === true || !t.name.startsWith('vigil_attachment_')) : [])];
}

export function discover(context) {
  const {paired,scope,rules,emergency,desktop,accessRevision} = context;
  return {
    apiVersion:VIGIL_PROTOCOL_VERSION, catalogRevision:VIGIL_VERSION + '/1',
    accessRevision:accessRevision ?? '0',
    permissions:{attachments:paired === true && scope === 'all' && context.attachments === true,scope:paired && ['own','all'].includes(scope) ? scope : 'off',
      rules:!!paired && rules === true, emergency:!!paired && emergency === true, desktop:!!paired && desktop === true},
    changes:['支持按授权发现工具，原 vigil_request 仍限自己创建的目标。','全量目标和专注记录需桌面在线并授权。'],
    tools:catalogFor(context),
  };
}

// Only expose operations understood locally. Remote strings never become executable schemas or instructions.
export function intersectTools(summary) {
  if (!Array.isArray(summary?.tools)) return adapterTools;
  const names = new Set(summary.tools.map(tool=>tool.name));
  const local = catalogFor({...summary.permissions,paired:true});
  const remoteActions = summary.tools.find(t=>t.name==='vigil_request')?.inputSchema?.properties?.action?.enum;
  const action = local[0].inputSchema.properties.action;
  action.enum = action.enum.filter(a=>a==='pair' || (Array.isArray(remoteActions) && remoteActions.includes(a)));
  return local.filter(t=>t.name==='vigil_request' || names.has(t.name));
}
