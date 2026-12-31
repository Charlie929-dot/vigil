import { operationCatalog, aliases, LEGACY_GOAL_ACTIONS } from './assistant-catalog.mjs';
import { ATTACHMENT_CHUNK_BYTES, GOAL_MAX_DEPTH, GOAL_MAX_ITEMS, GOAL_MAX_ITEMS_BYTES } from './limits.js';

function fail(field, expected, example) {
  const details = {code:'INVALID_ARGUMENT',field,expected,example,retryable:false};
  throw Object.assign(new Error(JSON.stringify(details)), {statusCode:400,details});
}

function check(schema, value, field, root, state, depth = 0) {
  if (schema.$ref) {
    if (++state.items > GOAL_MAX_ITEMS || depth >= GOAL_MAX_DEPTH) fail(field,'嵌套目标超出限制');
    schema = root.$defs.child;
  }
  const types = [schema.type].flat();
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (!types.includes(type) && !(types.includes('integer') && Number.isSafeInteger(value))) fail(field,types.join(' | '));
  if (schema.enum && !schema.enum.includes(value)) fail(field,schema.enum.join(' | '));
  if (type === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern).test(value))
      fail(field,schema.description ?? schema.pattern,schema.pattern.includes('T') ? '2026-12-26T19:00' : undefined);
    if (value.length < schema.minLength || value.length > schema.maxLength) fail(field,'字符串长度超出限制');
  } else if (type === 'number') {
    if (value < schema.minimum || value > schema.maximum) fail(field,'数字超出限制');
  } else if (type === 'array') {
    if (value.length < schema.minItems || value.length > schema.maxItems) fail(field,'数组长度超出限制');
    if (field==='batch' && state.preview) return;
    value.forEach((item,i)=>check(schema.items,item,field+'['+i+']',root,state,depth+(field==='batch'?0:1)));
  } else if (type === 'object') {
    const keys = Object.keys(value);
    if (keys.length < schema.minProperties) fail(field,'至少提供一个修改字段');
    const required = [...(schema.required ?? [])];
    if (schema.oneOf) {
      if ('batch' in value) {
        const coreKeys = keys.filter(k => k !== 'waitMs' && !(k==='dryRun' && schema.properties.dryRun));
        if (coreKeys.length !== 2 || !Object.hasOwn(value,'id')) fail('batch','批处理仅携带 id、batch 与可选 waitMs');
      } else {
        required.push(...schema.oneOf[0].required);
      }
    }
    const path = key => field ? field+'.'+key : key;
    for (const key of required) if (!Object.hasOwn(value,key)) fail(path(key),'缺少必填字段');
    for (const key of keys) {
      if (Object.hasOwn(schema.properties ?? {},key)) check(schema.properties[key],value[key],path(key),root,state,depth);
      else if (schema.additionalProperties === false) fail(path(key.slice(0,80)),'未知字段');
    }
  }
}

function containsLegacyExpectedAppGroupId(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => containsLegacyExpectedAppGroupId(item, seen));
  if (Object.prototype.hasOwnProperty.call(value, 'expectedAppGroupId')) return true;
  return Object.keys(value).some((key) => containsLegacyExpectedAppGroupId(value[key], seen));
}

export function validateAction({action,...args}) {
  const tool = operationCatalog.find(t=>t.name===action);
  if (!tool) fail('action','未知目标操作');
  if (containsLegacyExpectedAppGroupId(args)) {
    throw Object.assign(
      new Error('预期应用组已停用，请改用 expectedApps 或 expectedDomains'),
      { statusCode: 400 },
    );
  }
  if (Buffer.byteLength(JSON.stringify({action,...args})) > GOAL_MAX_ITEMS_BYTES)
    throw Object.assign(new Error('请求过大'),{statusCode:413});
  check(tool.inputSchema,args,'',tool.inputSchema,{items:args.batch?.length ?? 1,preview:action==='vigil_create_goal' && args.dryRun===true});
  if (action === 'vigil_list_goals' && args.history && (!args.rootId ||
      ['goalId','parentId','keyword','summary','fields','status'].some(k=>args[k]!==undefined)))
    fail('history','历史查询需 rootId，仅可附加日期与分页条件');
  if (action === 'vigil_update_goal') {
    const rows = Array.isArray(args.batch) ? args.batch : [args];
    rows.forEach((row, i) => {
      const prefix = Array.isArray(args.batch) ? `batch[${i}].` : '';
      const hasPatch = row.patch !== undefined;
      const hasNote = row.note !== undefined;
      if (!hasPatch && !hasNote) fail(prefix + 'patch', '至少提供 patch 或 note');
      if (hasPatch && row.baseRevision === undefined) fail(prefix + 'baseRevision', '修改目标字段需要提供 baseRevision');
      if (hasNote && !String(row.note).trim()) fail(prefix + 'note', '备注不能为空');
    });
  }
  if (action === 'vigil_attachment_write') {
    const chunk = Buffer.from(args.data,'base64');
    if (chunk.length > ATTACHMENT_CHUNK_BYTES || chunk.toString('base64') !== args.data)
      fail('data','分片超限或 Base64 编码无效');
    if (!args.transferId) {
      if (args.offset !== undefined && args.offset !== 0) fail('offset','首片从 0 开始');
      if (!(args.name ? !args.attachmentId && !args.baseRevision : args.attachmentId && args.baseRevision))
        fail('name','新文件需要名称，修改需要资料编号与当前版本');
    } else if (args.offset === undefined) {
      fail('offset','续传缺少必填字段');
    }
  }
}

// Static checks only. The desktop owns local time, revisions and capacity.
export function previewCreation(batch, {cleanExpectedApps,cleanExpectedDomains}) {
  const schema = operationCatalog.find(t=>t.name==='vigil_create_goal').inputSchema;
  const state = {items:batch.length};
  const errors = [];
  function inspect(row,path) {
    if (!row.name.trim()) fail(path+'.name','名称不能为空');
    if (row.note !== undefined && !row.note.trim()) fail(path+'.note','备注不能为空');
    try { cleanExpectedApps(row.expectedApps); }
    catch { fail(path+'.expectedApps','预期应用无效'); }
    try { cleanExpectedDomains(row.expectedDomains); }
    catch { fail(path+'.expectedDomains','预期域名无效'); }
    if (row.parentId !== undefined && row.baseRevision === undefined) fail(path+'.baseRevision','追加需要父目标版本');
    for (const key of ['plannedDay','start','end']) {
      const v = row[key];
      if (v == null) continue;
      const date = new Date(v.slice(0,10)+'T00:00:00Z');
      if (!Number.isFinite(+date) || date.toISOString().slice(0,10)!==v.slice(0,10) ||
          (key!=='plannedDay' && v.slice(11)>'23:59') || v.slice(14)>'59') fail(path+'.'+key,'日期或时间无效');
    }
    if (('start' in row || 'end' in row) && !(row.start===null && row.end===null)) {
      if (!row.start || !row.end || row.start>=row.end || row.start.slice(0,10)!==row.end.slice(0,10))
        fail(path+'.end','需要同日的 start 和 end，结束须晚于开始');
      if (row.plannedDay && row.plannedDay!==row.start.slice(0,10)) fail(path+'.plannedDay','plannedDay 必须与 start 同日');
    } else if ((row.repeat && row.repeat!=='none') || row.remind?.length) fail(path+'.start','提醒或重复需要时间段');
    row.children?.forEach((child,i)=>inspect(child,path+'.children['+i+']'));
  }
  batch.forEach((row,i)=>{
    const path='batch['+i+']';
    try {
      check(schema.properties.batch.items,row,path,schema,state);
      inspect(row,path);
    } catch (error) {
      if (!error.details) throw error;
      errors.push({field:error.details.field,expected:error.details.expected,code:error.details.code});
    }
  });
  return {status:'validated',dryRun:true,valid:!errors.length,errors};
}

export function rejectRemovedGoalAction(action) {
  if (!LEGACY_GOAL_ACTIONS.includes(action)) return;
  const message='旧目标接口已移除，请刷新工具列表并使用 vigil_create_goal 或 vigil_list_goals';
  throw Object.assign(new Error(message), {statusCode:400,details:{code:'UNSUPPORTED_ACTION',message,retryable:false}});
}

export function dispatchOperation(execute, tools, name, args) {
  const requestTool = tools.find(t=>t.name==='vigil_request');
  if (!requestTool) return execute(name,args);
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('arguments','需要参数对象');
  const requestEnum = Array.isArray(requestTool.inputSchema?.properties?.action?.enum)
    ? requestTool.inputSchema.properties.action.enum : [];
  if (name==='vigil_request') {
    rejectRemovedGoalAction(args.action);
    if (!requestEnum.includes(args.action))
      throw Object.assign(new Error('不支持此操作或未授权，请刷新工具列表。'), {statusCode:403});
    return execute(name,args);
  }
  const tool = tools.find(t=>t.name===name);
  if (!tool && requestTool.goalsOffline && operationCatalog.some(t=>t.name===name) && !name.startsWith('vigil_attachment_'))
    throw Object.assign(Error('桌面未连接目标服务，本次调用未入队。连接后重试。'),
      {statusCode:503,details:{code:'DESKTOP_OFFLINE',retryable:true}});
  if (!tool) throw Object.assign(new Error('未知工具或未授权，请刷新工具列表。'), {statusCode:403});
  const isAlias = aliases.some(t=>t.name===name) || (name.startsWith('vigil_') && requestEnum.includes(name.slice(6)));
  if (tool.remoteTool !== true) {
    if (operationCatalog.some(t=>t.name===name)) validateAction({...args,action:name});
    else check(tool.inputSchema,args,'',tool.inputSchema,{items:0});
  }
  if (Object.hasOwn(args,'action')) fail('action','未知字段');
  return execute('vigil_request',{...args, action:isAlias ? name.slice(6) : name});
}
