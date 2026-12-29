import { ADAPTER_FILES } from './companion-upgrade.mjs';
import { readFileSync } from 'node:fs';
import { ASSISTANT_ACTIONS, aliases, LEGACY_GOAL_ACTIONS } from './assistant-catalog.mjs';
import { it, expect, vi } from 'vitest';
import { discover } from './assistant-discovery.mjs';
import { dispatchLine, COMPANION_ACTIONS } from './mcp-rpc.mjs';
import { dispatchOperation, validateAction } from './assistant-dispatch.mjs';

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
  expect(names({...peer, desktop:false})).toContain('vigil_add_goal_note');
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
  expect(() => validateAction({...command,patch:{name:'new',note:null}})).not.toThrow();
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
  const prompt = read('../src/engine/exploration.ts');
  const guide = read('../docs/LOCAL_GUARDIAN.md');
  for (const action of ASSISTANT_ACTIONS) {
    expect(prompt).toContain(action);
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
