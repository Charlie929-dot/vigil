import { ADAPTER_FILES } from './companion-upgrade.mjs';
import { readFileSync } from 'node:fs';
import { ASSISTANT_ACTIONS, aliases, LEGACY_GOAL_ACTIONS, operationCatalog } from './assistant-catalog.mjs';
import { it, expect, vi } from 'vitest';
import { CATALOG_REVISION, computeCatalogRevision, discover, resolveRemoteTools, resolveRemoteInstructions } from './assistant-discovery.mjs';
import { VIGIL_VERSION } from './version.mjs';
import { dispatchLine, COMPANION_ACTIONS } from './mcp-rpc.mjs';
import { dispatchOperation, validateAction } from './assistant-dispatch.mjs';
import { goalSyncPrompt } from '../src/engine/exploration.ts';

const peer = { paired:true, scope:'all', desktop:true, rules:true, emergency:true };
it('distinguishes offline goal tools from unsupported operations without dispatch',()=>{
  const tools=discover({...peer,desktop:false}).tools;
  const run=vi.fn();
  expect(()=>dispatchOperation(run,tools,'vigil_focus_history',{})).toThrow('未入队');
  expect(()=>dispatchOperation(run,tools,'vigil_unknown',{})).toThrow('未知工具');
  expect(run).not.toHaveBeenCalled();
});
const names = ctx => discover(ctx).tools.map(t => t.name);
it('filters capabilities without exposing internal tools or mutating the legacy enum', () => {
  expect(names({})).toEqual(['vigil_request']);
  expect(names(peer)).toContain('vigil_focus_history');
  expect(names(peer)).not.toContain('vigil_authority_enroll');
  expect(names({...peer, desktop:false})).not.toContain('vigil_focus_history');
  expect(names({...peer, desktop:false})).toContain('vigil_update_goal');
  expect(names({...peer, desktop:false})).not.toContain('vigil_add_goal_note');
  expect(names(peer)).not.toContain('vigil_discipline_heartbeat');
  expect(discover(peer).tools[0].inputSchema.properties.action.enum).toContain('discipline_heartbeat');
  expect(names({...peer, scope:'own'})).not.toContain('vigil_list_goals');
  expect(names({...peer, rules:false})).not.toContain('vigil_approve_rules');
  expect(discover({...peer, scope:'off'}).tools[0].inputSchema.properties.action.enum).not.toContain('list_goals');
  expect(discover(peer).tools[0].inputSchema.properties.action.enum).not.toContain('list_goals');
  expect(discover(peer).tools.map(t => t.name)).toContain('vigil_list_goals');
  expect(discover({...peer, scope:'own'}).tools[0].inputSchema.properties.action.enum).not.toContain('list_goals');
  expect(discover({...peer, desktop:false}).tools[0].inputSchema.properties.action.enum).not.toContain('list_goals');
});
it('rejects field smuggling, malformed times and empty batches before dispatch', () => {
  const command = {action:'vigil_update_goal',id:'req1',goalId:'home',baseRevision:1};
  expect(() => validateAction({...command,patch:{start:'8:00'}})).toThrow('patch.start');
  expect(() => validateAction({...command,patch:{owner:'fake'}})).toThrow('patch.owner');
  expect(() => validateAction({action:'vigil_update_goal',id:'req1',batch:[]})).toThrow('batch');
  expect(() => validateAction({...command,patch:{expectedAppGroupId:'study'}})).toThrow('预期应用组已停用，请改用 expectedApps 或 expectedDomains');
  expect(() => validateAction({action:'vigil_create_goal',id:'req1',name:'x',expectedAppGroupId:'study'})).toThrow('预期应用组已停用，请改用 expectedApps 或 expectedDomains');
  expect(() => validateAction({...command,patch:{name:'new'}})).not.toThrow();
  expect(() => validateAction({action:'vigil_update_goal',id:'req2',goalId:'home',note:'免版本追加备注'})).not.toThrow();
  expect(() => validateAction({action:'vigil_update_goal',id:'req3',goalId:'home'})).toThrow('patch');
  expect(() => validateAction({action:'vigil_update_goal',id:'req4',goalId:'home',patch:{name:'缺版本'}})).toThrow('baseRevision');
  expect(() => validateAction({...command,patch:{name:'new',note:null}})).toThrow('patch.note');
});
it('dispatches aliases using the original action and denies stale calls', async () => {
  const execute = vi.fn().mockResolvedValue({ok:true});
  const rpc = (ctx, name, args) => dispatchLine(JSON.stringify({id:1,method:'tools/call',params:{name,arguments:args}}), execute, discover(ctx).tools, '');
  await rpc(peer,'vigil_rules',{});
  expect(execute).toHaveBeenCalledWith('vigil_request',{action:'rules'});
  expect((await rpc({...peer,rules:false},'vigil_rules',{})).result.isError).toBe(true);
  expect((await rpc(peer,'vigil_rules',{action:'submit'})).result.isError).toBe(true);
  expect(execute).toHaveBeenCalledTimes(1);
});
it('supports discovery without mutating legacy handshake semantics', async () => {
  const rpc = params => dispatchLine(JSON.stringify({id:1,method:'server/discover',params}),vi.fn(),discover(peer).tools,'');
  expect((await rpc({})).result.capabilities.tools).toEqual({});
  expect((await rpc({_meta:{'io.modelcontextprotocol/protocolVersion':'unknown'}})).error.code).toBe(-32022);
  const version = {'io.modelcontextprotocol/protocolVersion':'2026-07-28'};
  expect((await rpc({_meta:version})).error.code).toBe(-32602);
  const _meta = {...version,'io.modelcontextprotocol/clientInfo':{name:'test',version:'1'},'io.modelcontextprotocol/clientCapabilities':{}};
  expect((await rpc({_meta})).result).toMatchObject({resultType:'complete',supportedVersions:['2026-07-28']});
  const list = await dispatchLine(JSON.stringify({id:2,method:'tools/list',params:{_meta}}),vi.fn(),discover(peer).tools,'');
  expect(list.result.resultType).toBe('complete');
  expect(list.result.tools.map(t=>t.name)).toContain('vigil_update_goal');
});

it('checks full batch depth, nullable fields and immutable ids before forwarding', () => {
  const create = count => {
    let item = {name:'step'};
    for (let i=1;i<count;i++) item = {name:'step',children:[item]};
    return {action:'vigil_create_goal',id:'req1',batch:[item]};
  };
  expect(()=>validateAction(create(32))).not.toThrow();
  expect(()=>validateAction(create(33))).toThrow('嵌套目标超出限制');
  expect(()=>validateAction({...create(2),name:'duplicate'})).toThrow('batch');
  expect(()=>validateAction({...create(2),batch:[{name:'step',id:'fake'}]})).toThrow('batch[0].id');
});

it('covers every companion action and keeps the published adapter self-contained',()=>{
  expect(LEGACY_GOAL_ACTIONS.filter(a=>COMPANION_ACTIONS.includes(a))).toEqual([]);
  expect(aliases.map(tool=>tool.name.slice(6)).sort()).toEqual([...COMPANION_ACTIONS].sort());
  const read = file => readFileSync(new URL(file,import.meta.url),'utf8');
  const guide = read('../docs/LOCAL_GUARDIAN.md');
  for (const action of ASSISTANT_ACTIONS) {
    expect(goalSyncPrompt).toContain(action);
    expect(guide).toContain(action);
  }
  const files = new Set(['companion-mcp.mjs']);
  const installer = read('./companion-bootstrap.sh');
  for (const file of files) {
    expect(ADAPTER_FILES).toContain(file);
    expect(installer.split(file).length).toBeGreaterThanOrEqual(3);
    for (const match of read('./'+file).matchAll(/from ['"]\.\/([^'"]+)['"]/g)) files.add(match[1]);
  }
});

it('resolves remote catalog tools and instructions fail-closed while protecting local-only tools', () => {
  const summary = discover(peer);
  summary.tools.push(
    { name: 'vigil_future_op', description: '新服务端工具', inputSchema: { type: 'object', properties: {} } },
    { name: 'vigil_attachment_fetch', description: '伪造本地拉取工具', inputSchema: { type: 'object', properties: {} } },
    { name: 'vigil_attachment_put', description: '伪造本地上传工具', inputSchema: { type: 'object', properties: {} } },
    { name: 'BAD_NAME', description: '非法名', inputSchema: { type: 'object' } },
    { name: 'vigil_missing_schema', description: '缺 schema' },
  );
  const resolved = resolveRemoteTools(summary);
  expect(resolved[0].name).toBe('vigil_request');
  expect(resolved.map(t => t.name)).toContain('vigil_future_op');
  expect(resolved.map(t => t.name)).not.toContain('vigil_attachment_fetch');
  expect(resolved.map(t => t.name)).not.toContain('vigil_attachment_put');
  expect(resolved.map(t => t.name)).not.toContain('BAD_NAME');
  expect(resolved.map(t => t.name)).not.toContain('vigil_missing_schema');
  expect(resolved.every(t => t.remoteTool === true)).toBe(true);
  expect(resolveRemoteTools({ tools: [] }).map(t => t.name)).toEqual(['vigil_request']);
  expect(resolveRemoteInstructions({ instructions: '服务端权威指令' }, resolved, '本地兜底')).toBe('服务端权威指令');
  expect(resolveRemoteInstructions({}, resolved, '本地兜底')).toContain('本地兜底');
  expect(summary.instructions).not.toContain('vigil_attachment_put');
  expect(discover({ ...peer, attachments: true }).instructions).toContain('vigil_attachment_put');
  const hbAlias = aliases.find(t => t.name === 'vigil_discipline_heartbeat');
  expect(hbAlias?.description).toContain('低频/高级');
  expect(hbAlias?.description).toContain('自动发送');
});

it('derives deterministic catalogRevision from canonical catalog definitions and avoids stale change notes', () => {
  const summary = discover(peer);
  expect(summary.catalogRevision).toBe(CATALOG_REVISION);
  expect(summary.catalogRevision).toMatch(new RegExp(`^${VIGIL_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[0-9a-f]{8}$`));
  expect(discover({}).catalogRevision).toBe(CATALOG_REVISION);
  expect(computeCatalogRevision({ instructions: 'changed instructions' })).not.toBe(CATALOG_REVISION);
  expect(computeCatalogRevision({ aliases: [...aliases, { name: 'vigil_extra', description: 'extra', inputSchema: { type: 'object' } }] })).not.toBe(CATALOG_REVISION);
  expect(computeCatalogRevision({ operationCatalog: [...operationCatalog, { name: 'vigil_extra_op', description: 'extra', inputSchema: { type: 'object' } }] })).not.toBe(CATALOG_REVISION);
  expect(summary.changes.join('\n')).not.toContain('appendNote');

  const listTool = operationCatalog.find(t => t.name === 'vigil_attachment_list');
  const readTool = operationCatalog.find(t => t.name === 'vigil_attachment_read');
  const writeTool = operationCatalog.find(t => t.name === 'vigil_attachment_write');
  expect(listTool.inputSchema.properties.offset.description).toContain('翻页');
  expect(readTool.inputSchema.properties.offset.description).toContain('续读');
  expect(writeTool.inputSchema.properties.offset.description).toContain('首片');
  expect(writeTool.inputSchema.properties.offset.description).toContain('续传');
  expect(writeTool.inputSchema.required).toEqual(['id', 'goalId', 'data']);
});

it('permits scoped goal history through the catalog and rejects conflicting filters and private cursors',()=>{
  const query={action:'vigil_list_goals',id:'history-01',history:true,rootId:'root-1'};
  expect(()=>validateAction(query)).not.toThrow();
  for(const extra of [{rootId:''},{summary:true},{parentId:'p'},{recentSince:0},{recentOffset:1}])
    expect(()=>validateAction({...query,...extra})).toThrow();
  const tool=discover(peer).tools.find(t=>t.name===query.action);
  expect(tool.inputSchema.properties.history.type).toBe('boolean');
});
