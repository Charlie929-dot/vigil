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
