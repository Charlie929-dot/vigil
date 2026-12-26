import { it, expect, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { grantScope, goalScope, createAssistantRequests } from './assistant-requests.mjs';

const identity = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
function setup() {
  const peer = {id:'a',hash:'credential'};
  const store = {identity,state:{companionPeers:[peer], devices:{local:{}}}};
  grantScope(store,peer,'all','local');
  const requests = createAssistantRequests(store);
  requests.listen('local');
  return {requests,peer,store};
}
const command = {action:'vigil_list_goals', id:'read1'};
it('binds the full scope to a signed credential and a desktop',()=>{
  const {store,peer}=setup();
  expect(goalScope(store,peer)).toBe('all');
  expect(goalScope(store,{...peer,hash:'other'})).toBe('off');
  expect(goalScope(store,{...peer,goalDevice:'other'})).toBe('off');
  expect(goalScope(store,{id:'old'})).toBe('own');
  expect(goalScope(store,{goals:false})).toBe('off');
});
it('isolates results, verifies leases and rejects conflicting replays',()=>{
  const {requests:q,peer,store}=setup();
  expect(q.enqueue(peer,command).status).toBe('accepted');
  expect(q.next('other')).toBeUndefined();
  const req=q.next('local');
  expect(()=>q.enqueue(peer,{...command,keyword:'x'})).toThrow();
  q.verify('local',req);
  q.finish('local',{...req,result:{items:[]}});
  expect(q.enqueue(peer,command)).toMatchObject({status:'synced',result:{items:[]}});
  grantScope(store,peer,'own','local');
  expect(()=>q.verify('local',req)).toThrow();
  expect(()=>q.enqueue(peer,command)).toThrow();
});
it('bounds unclaimed results and drops expired work',()=>{
  vi.useFakeTimers();
  try {
    const {requests:q,peer}=setup();
    for(let i=0;i<4;i++) q.enqueue(peer,{...command,id:'read'+i});
    expect(()=>q.enqueue(peer,{...command,id:'read5'})).toThrow();
    vi.advanceTimersByTime(90001);
    expect(q.next('local')).toBeUndefined();
    expect(q.online(peer)).toBe(false);
  } finally { vi.useRealTimers(); }
});

import { validateAction } from './assistant-dispatch.mjs';
import { discover } from './assistant-discovery.mjs';
import { ATTACHMENT_CHUNK_BYTES } from './limits.js';

const read = {action:'vigil_attachment_read',id:'read1',goalId:'root',attachmentId:'file',baseRevision:'v1'};
it('requires independent signed attachment access, including discovery and cached receipts',()=>{
  const {requests:q,peer,store}=setup();
  try {
    const capabilities = {paired:true,desktop:true,scope:'all'};
    const names = args => discover({...capabilities,...args}).tools.map(t=>t.name);
    expect(names({})).not.toContain(read.action);
    expect(names({attachments:true,scope:'own'})).not.toContain(read.action);
    expect(names({attachments:true,desktop:false})).not.toContain(read.action);
    expect(names({attachments:true})).toContain(read.action);
    expect(()=>q.enqueue(peer,read)).toThrow();
    expect(goalScope(store,{...peer,attachments:true})).toBe('off');
    grantScope(store,peer,'all','local',true);
    q.enqueue(peer,read);
    const {peerId,action,expires,fingerprint,...fields}=q.next('local');
    const attachment = {...fields,actor:peerId,action:'read'};
    const proof = {id:read.id,peerId,lease:fields.lease,attachment};
    q.verify('local',proof);
    for (const change of [{goalId:'other'},{baseRevision:'v2'},{actor:'other'},{action:'commit'}])
      expect(()=>q.verify('local',{...proof,attachment:{...attachment,...change}})).toThrow();
    expect(()=>q.verify('local',{...proof,lease:'stale'})).toThrow();
    q.finish('local',{...proof,result:{data:'YQ=='}});
    const receipt = {action:'vigil_goal_receipt',id:read.id};
    expect(q.enqueue(peer,receipt).result.data).toBe('YQ==');
    grantScope(store,peer,'all','local');
    expect(()=>q.enqueue(peer,receipt)).toThrow();
    grantScope(store,peer,'all','local',true);
    expect(()=>q.enqueue(peer,receipt)).toThrow();
  } finally { q.stop(); }
});
it('rejects expired attachment leases even when desktop reconnects',()=>{
  vi.useFakeTimers();
  const {requests:q,peer,store}=setup();
  try {
    grantScope(store,peer,'all','local',true);
    q.enqueue(peer,read);
    const request=q.next('local');
    vi.advanceTimersByTime(90001);
    q.listen('local');
    expect(()=>q.finish('local',{...request,result:{data:'YQ=='}})).toThrow();
  } finally { q.stop(); vi.useRealTimers(); }
});
it('rejects malformed, oversized and out-of-order first chunks',()=>{
  const upload={action:'vigil_attachment_write',id:'part1',goalId:'root',offset:0,name:'notes.txt',
    data:Buffer.alloc(ATTACHMENT_CHUNK_BYTES).toString('base64')};
  validateAction(upload);
  for (const change of [{offset:1},{data:'YQ'},{data:Buffer.alloc(ATTACHMENT_CHUNK_BYTES+1).toString('base64')},{attachmentId:'file'}])
    expect(()=>validateAction({...upload,...change})).toThrow();
});
