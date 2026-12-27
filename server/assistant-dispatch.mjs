import { operationCatalog, aliases } from './assistant-catalog.mjs';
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
    value.forEach((item,i)=>check(schema.items,item,field+'['+i+']',root,state,depth+(field==='batch'?0:1)));
  } else if (type === 'object') {
    const keys = Object.keys(value);
    if (keys.length < schema.minProperties) fail(field,'至少提供一个修改字段');
    const required = [...(schema.required ?? [])];
    if (schema.oneOf) {
      if ('batch' in value) {
        const coreKeys = keys.filter(k => k !== 'waitMs');
        if (coreKeys.length !== 2) fail('batch','批处理仅携带 id、batch 与可选 waitMs');
      } else required.push(...schema.oneOf[0].required);
    }
    const path = key => field ? field+'.'+key : key;
    for (const key of required) if (!Object.hasOwn(value,key)) fail(path(key),'缺少必填字段');
    for (const key of keys) {
      if (Object.hasOwn(schema.properties ?? {},key)) check(schema.properties[key],value[key],path(key),root,state,depth);
      else if (schema.additionalProperties === false) fail(path(key.slice(0,80)),'未知字段');
    }
  }
}

export function validateAction({action,...args}) {
  const tool = operationCatalog.find(t=>t.name===action);
  if (!tool) fail('action','未知目标操作');
  if (Buffer.byteLength(JSON.stringify({action,...args})) > GOAL_MAX_ITEMS_BYTES)
    throw Object.assign(new Error('请求过大'),{statusCode:413});
  check(tool.inputSchema,args,'',tool.inputSchema,{items:args.batch?.length ?? 1});
  if (action === 'vigil_attachment_write') {
    const chunk = Buffer.from(args.data,'base64');
    if (chunk.length > ATTACHMENT_CHUNK_BYTES || chunk.toString('base64') !== args.data)
      fail('data','分片超限或 Base64 编码无效');
    if (!args.transferId && args.offset !== 0) fail('offset','首片从 0 开始');
    if (!args.transferId && !(args.name ? !args.attachmentId && !args.baseRevision : args.attachmentId && args.baseRevision))
      fail('name','新文件需要名称，修改需要资料编号与当前版本');
  }
}

export function dispatchOperation(execute, tools, name, args) {
  if (!tools.some(t=>t.name==='vigil_request')) return execute(name,args);
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('arguments','需要参数对象');
  if (name==='vigil_request') {
    if (!tools[0].inputSchema.properties.action.enum.includes(args.action))
      throw Object.assign(new Error('不支持此操作或未授权，请刷新工具列表。'), {statusCode:403});
    return execute(name,args);
  }
  const tool = tools.find(t=>t.name===name);
  if (!tool) throw Object.assign(new Error('未知工具或未授权，请刷新工具列表。'), {statusCode:403});
  const alias = aliases.some(t=>t.name===name);
  if (alias) check(tool.inputSchema,args,'',tool.inputSchema,{items:0});
  else validateAction({...args,action:name});
  if (Object.hasOwn(args,'action')) fail('action','未知字段');
  return execute('vigil_request',{...args, action:alias ? name.slice(6) : name});
}
