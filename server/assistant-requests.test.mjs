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
it('keeps recovery advice on failed receipt replay and requires a fresh id for edits',()=>{
  const {requests:q,peer}=setup();
  const request={action:'vigil_create_goal',id:'plan1',name:'test',plannedDay:'2026-12-28',start:'2026-12-27T09:00',end:'2026-12-27T10:00'};
  q.enqueue(peer,request);
  q.finish('local',{...q.next('local'),error:'PLANNED_DAY_CONFLICT'});
  const receipt=q.enqueue(peer,{action:'vigil_goal_receipt',id:request.id});
  expect(receipt).toMatchObject({status:'failed',error:'PLANNED_DAY_CONFLICT',hint:expect.stringContaining('新 id')});
  expect(q.enqueue(peer,request)).toEqual(receipt);
  const fixed={...request,plannedDay:'2026-12-27'};
  expect(()=>q.enqueue(peer,fixed)).toThrow();
  expect(q.enqueue(peer,{...fixed,id:'plan2'}).status).toBe('accepted');
});
it('binds the full scope to a signed credential and a desktop',()=>{
  const {store,peer}=setup();
  expect(goalScope(store,peer)).toBe('all');
  expect(goalScope(store,{...peer,hash:'other'})).toBe('off');
  expect(goalScope(store,{...peer,goalDevice:'other'})).toBe('off');
  expect(goalScope(store,{id:'old'})).toBe('off');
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
  expect(()=>grantScope(store,peer,'own','local')).toThrow();
  grantScope(store,peer,'off','local');
  expect(()=>q.verify('local',req)).toThrow();
  expect(()=>q.enqueue(peer,command)).toThrow();
});
it.each(['LEASE_TIMEOUT','TRANSACTION_ABORTED','SNAPSHOT_CHANGED'])('retries %s only on an explicit identical replay',async error=>{
  const {requests:q,peer}=setup();
  try {
    q.enqueue(peer,command);
    const first=q.next('local');
    q.finish('local',{...first,error});
    const query={action:'vigil_goal_receipt',id:command.id};
    expect(q.enqueue(peer,query)).toMatchObject({status:'failed',error,retryable:true});
    expect(q.next('local')).toBeUndefined();
    expect(()=>q.enqueue(peer,{...command,keyword:'changed'})).toThrow();
    for(let i=2;i<=32;i++) q.enqueue(peer,{...command,id:'read'+i});
    expect(q.enqueue(peer,{...command,waitMs:500}).status).toBe('accepted');
    for(let i=2;i<=32;i++) {
      const queued=q.next('local');
      expect(queued.id).toBe('read'+i);
      q.finish('local',{...queued,result:{items:[]}});
    }
    const retry=q.next('local');
    expect(retry.id).toBe(first.id);
    expect(retry.lease).not.toBe(first.lease);
    expect(()=>q.finish('local',{...first,result:{}})).toThrow();
    expect(q.enqueue(peer,command).status).toBe('pending');
    expect(()=>q.enqueue(peer,{...command,id:'read33'})).toThrow();
    const waiting=q.waitForReceipt(peer,command.id,500);
    q.finish('local',{...retry,result:{items:[]}});
    expect(await waiting).toEqual(q.enqueue(peer,command));
    expect(q.enqueue(peer,query).status).toBe('synced');
  } finally { q.stop(); }
});
it('bounds unclaimed results and drops expired work',()=>{
  vi.useFakeTimers();
  try {
    const {requests:q,peer}=setup();
    for(let i=0;i<32;i++) q.enqueue(peer,{...command,id:'read'+i});
    expect(()=>q.enqueue(peer,{...command,id:'read32'})).toThrow();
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
  const base={action:'vigil_attachment_write',id:'part1',goalId:'root',name:'notes.txt',
    data:Buffer.alloc(ATTACHMENT_CHUNK_BYTES).toString('base64')};
  const upload={...base,offset:0};
  validateAction(base);
  validateAction(upload);
  validateAction({action:'vigil_attachment_write',id:'empty1',goalId:'root',name:'empty.txt',data:''});
  validateAction({action:'vigil_attachment_write',id:'part2',goalId:'root',transferId:'tx1',offset:ATTACHMENT_CHUNK_BYTES,data:'YQ=='});
  for (const change of [{offset:1},{offset:-1},{offset:'0'},{data:'YQ'},{data:Buffer.alloc(ATTACHMENT_CHUNK_BYTES+1).toString('base64')},{attachmentId:'file'}])
    expect(()=>validateAction({...base,...change})).toThrow();
  expect(()=>validateAction({action:'vigil_attachment_write',id:'part2',goalId:'root',transferId:'tx1',data:'YQ=='})).toThrow('续传');

  const {requests:q,peer,store}=setup();
  try {
    grantScope(store,peer,'all','local',true);
    expect(q.enqueue(peer,base).status).toBe('accepted');
    const req=q.next('local');
    expect(req.offset).toBe(0);
    // Explicit offset:0 replay with same id is idempotent against omitted offset.
    expect(q.enqueue(peer,upload)).toEqual({id:'part1',status:'pending'});
    const {peerId,action,expires,fingerprint,...fields}=req;
    const attachment={...fields,actor:peerId,action:'write'};
    q.verify('local',{id:base.id,peerId,lease:fields.lease,attachment});
  } finally { q.stop(); }
});

it('supports waitForReceipt long-polling, immediate wakeup on finish, timeout, and cleanup on cancel/stop', async () => {
  const { requests: q, peer } = setup();
  try {
    validateAction({ action: 'vigil_list_goals', id: 'wait1', waitMs: 2000 });
    validateAction({ action: 'vigil_goal_receipt', id: 'wait1', waitMs: 2000 });
    expect(() => validateAction({ action: 'vigil_list_goals', id: 'wait1', waitMs: -1 })).toThrow();
    expect(() => validateAction({ action: 'vigil_list_goals', id: 'wait1', waitMs: 20000 })).toThrow();

    expect(q.enqueue(peer, { action: 'vigil_list_goals', id: 'wait1', waitMs: 2000 })).toEqual({ id: 'wait1', status: 'accepted' });
    const req = q.next('local');
    expect(req.waitMs).toBeUndefined();
    const start = Date.now();
    const waitPromise = q.waitForReceipt(peer, 'wait1', 2000);
    setTimeout(() => q.finish('local', { ...req, result: { goals: [{ id: 'g1' }] } }), 25);
    const settled = await waitPromise;
    expect(settled).toEqual({ id: 'wait1', status: 'synced', result: { goals: [{ id: 'g1' }] } });
    expect(Date.now() - start).toBeLessThan(1000);

    // Timeout returns pending
    q.enqueue(peer, { action: 'vigil_list_goals', id: 'wait2' });
    const timedOut = await q.waitForReceipt(peer, 'wait2', 30);
    expect(timedOut).toEqual({ id: 'wait2', status: 'pending' });

    // Cancel wakes waiter immediately
    const cancelPromise = q.waitForReceipt(peer, 'wait2', 5000);
    setTimeout(() => q.cancel(peer.id), 20);
    const cancelled = await cancelPromise;
    expect(cancelled).toEqual({ id: 'wait2', status: 'pending' });

    // Invalid waitMs rejects
    await expect(q.waitForReceipt(peer, 'wait1', -5)).rejects.toThrow();
    await expect(q.waitForReceipt(peer, 'wait1', 10001)).rejects.toThrow();
  } finally {
    q.stop();
  }
});

it('reserves independent capacity for today and releases it after timeout', async()=>{
  vi.useFakeTimers();
  const {requests:q,peer}=setup();
  try {
    for(let n=0;n<32;n++) q.enqueue(peer,{...command,id:'page'+n});
    const pending=q.today(peer,()=>{});
    await expect(q.today(peer,()=>{})).rejects.toMatchObject({statusCode:429});
    await vi.advanceTimersByTimeAsync(3001);
    expect((await pending).status).toBe('pending');
    for(let n=0;n<32;n++) expect(q.has(peer,'page'+n)).toBe(true);
    const retry=q.today(peer,()=>{});
    q.cancel(peer.id);
    expect((await retry).status).toBe('pending');
  } finally {q.stop();vi.useRealTimers();}
});

it('never replays legacy writes or accepts another peer’s old receipt',()=>{
  const {requests:q,peer,store}=setup();
  try {
    peer.goalReceipts={'id:old1':{goalId:'private'}};
    store.state.goalInbox={events:[{peerId:peer.id,requestId:'old1'}]};
    const receipt={action:'vigil_goal_receipt',id:'old1'};
    expect(q.enqueue(peer,receipt)).toEqual({id:'old1',status:'unknown',legacy:true});
    expect(()=>q.enqueue(peer,{...command,id:'old1'})).toThrow();
    expect(q.next('local')).toBeUndefined();
    store.state.goalInbox.events=[];
    expect(q.enqueue(peer,receipt).status).toBe('acknowledged');
    delete peer.goalReceipts;
    expect(()=>q.enqueue(peer,receipt)).toThrow();
  } finally {q.stop();}
});

it('validates the published day example and preserves conflict metadata',async()=>{
  const {operationCatalog}=await import('./assistant-catalog.mjs');
  const {validateAction,rejectRemovedGoalAction}=await import('./assistant-dispatch.mjs');
  expect(()=>rejectRemovedGoalAction('add_goal')).toThrow(expect.objectContaining({
    details:expect.objectContaining({code:'UNSUPPORTED_ACTION',retryable:false})}));
  const action='vigil_create_goal';
  const example=operationCatalog.find(t=>t.name===action).inputSchema.examples[0];
  validateAction({action,...example,waitMs:100});
  expect(()=>validateAction({action,...example,name:'mixed'})).toThrow();
  expect(()=>validateAction({action,...example,dryRun:'true'})).toThrow();
  const {requests:q,peer}=setup();
  const single={action,id:example.id,...example.batch[0],dryRun:true};
  validateAction(single);
  q.enqueue(peer,single);
  const req=q.next('local');
  expect(req.dryRun).toBe(true);
  q.finish('local',{...req,error:'REVISION_CONFLICT',rootId:'root',currentRevision:3});
  expect(q.enqueue(peer,single).status).toBe('failed');
  expect(q.enqueue(peer,{action:'vigil_goal_receipt',id:req.id})).toMatchObject({
    status:'failed',error:'REVISION_CONFLICT',currentRevision:3,rootId:'root',retryable:false});
});

it('drains 128 concurrent waits in order without evicting another peer or unclaimed results', async()=>{
  const {requests:q,peer,store}=setup();
  try {
    const peers=[peer];
    for(let i=1;i<=32;i++) {
      const other={id:'peer'+i,hash:'credential'+i};
      store.state.companionPeers.push(other);
      grantScope(store,other,'all','local');
      peers.push(other);
    }
    const burst=Array.from({length:128},(_,i)=>{
      const owner=peers[i%4], id='burst'+i;
      expect(q.enqueue(owner,{...command,id}).status).toBe('accepted');
      return {owner,id};
    });
    const full=()=>expect(()=>q.enqueue(peers[4],command)).toThrow(
      expect.objectContaining({statusCode:429,details:expect.objectContaining({code:'QUEUE_FULL'})}));
    full();
    const waits=burst.map(({owner,id})=>q.waitForReceipt(owner,id,10000));
    for(const {owner,id} of burst) {
      const req=q.next('local');
      expect([req.peerId,req.id]).toEqual([owner.id,id]);
      q.finish('local',{...req,result:{id}});
    }
    expect(()=>q.enqueue(peer,command)).toThrow();
    const receipts=await Promise.all(waits);
    expect(receipts).toEqual(burst.map(({id})=>({id,status:'synced',result:{id}})));
    full();
    expect(q.enqueue(peer,command).status).toBe('accepted');
    expect(q.has(peer,'burst0')).toBe(false);
    expect(q.has(peers[1],'burst1')).toBe(true);
  } finally { q.stop(); }
});

it('persists offline goal writes, drains on reconnect, serves offline snapshots and strips unauthorized attachments', () => {
  vi.useFakeTimers();
  const { requests: q, peer, store } = setup();
  try {
    q.updateSnapshot('local', {
      date: '2026-12-29',
      syncedAt: Date.now(),
      dataRevision: 5,
      items: [{
        goalId: 'g-1',
        rootId: 'g-1',
        revision: 2,
        status: 'today',
        name: '写论文',
        done: false,
        note: '原备注',
        attachments: [{ id: 'a1', name: 'paper.pdf', kind: 'file', revision: 'r1' }],
      }],
    });
    vi.advanceTimersByTime(91_000);
    expect(q.online(peer)).toBe(false);

    const snapUnauth = q.enqueue(peer, { action: 'vigil_list_goals', id: 'off-list-1' });
    expect(snapUnauth).toMatchObject({ status: 'synced', stale: true, offline: true });
    expect(snapUnauth.result.items[0].attachments).toBeUndefined();

    grantScope(store, peer, 'all', 'local', true);
    const snapAuth = q.enqueue(peer, { action: 'vigil_list_goals', id: 'off-list-2' });
    expect(snapAuth.result.items[0].attachments).toEqual([{ id: 'a1', name: 'paper.pdf', kind: 'file', revision: 'r1' }]);

    const queuedCreate = q.enqueue(peer, { action: 'vigil_create_goal', id: 'off-w1', name: '离线新建' });
    expect(queuedCreate.status).toBe('queued_offline');
    const queuedNote = q.enqueue(peer, { action: 'vigil_add_goal_note', id: 'off-w2', goalId: 'g-1', text: '离线留痕' });
    expect(queuedNote.status).toBe('queued_offline');
    expect(q.offlineQueueCount('local')).toBe(2);
    expect(q.enqueue(peer, { action: 'vigil_goal_receipt', id: 'off-w1' }).status).toBe('queued_offline');

    q.listen('local');
    const first = q.next('local');
    expect(first).toMatchObject({ id: 'off-w1', action: 'vigil_create_goal', offlineQueued: true });
    q.finish('local', { ...first, result: { goalIds: ['new-1'] } });
    expect(q.offlineQueueCount('local')).toBe(1);
    expect(q.enqueue(peer, { action: 'vigil_goal_receipt', id: 'off-w1' })).toMatchObject({
      status: 'synced',
      result: { goalIds: ['new-1'] },
    });

    const second = q.next('local');
    expect(second).toMatchObject({ id: 'off-w2', action: 'vigil_add_goal_note', offlineQueued: true });
    q.finish('local', { ...second, result: { conflict: true, error: 'REVISION_CONFLICT', notePreserved: true } });
    expect(q.offlineQueueCount('local')).toBe(0);
    expect(q.enqueue(peer, { action: 'vigil_goal_receipt', id: 'off-w2' }).status).toBe('conflict');

    q.cancel(peer.id);
    expect(q.readSnapshot(peer)).toBeNull();
  } finally {
    q.stop();
    vi.useRealTimers();
  }
});

it('defaults today() to summary:true, filters offline snapshots by rootId/summary/fields, preserves latestSnapshot on REVISION_CONFLICT, and attaches retryAfterMs on 429', async () => {
  const { requests: q, peer, store } = setup();
  try {
    // 1. today() enqueues summary:true
    const todayPromise = q.today(peer, () => {
      const req = q.next('local');
      expect(req).toMatchObject({ action: 'vigil_list_goals', status: 'active', summary: true });
      q.finish('local', { ...req, result: { date: '2026-12-29', dataRevision: 1, summary: true, counts: { roots: 1, total: 2, today: 1, future: 0, backlog: 0 }, items: [{ goalId: 'r1', rootId: 'r1', name: '根目标', childCount: 1 }] } });
    });
    const todayRes = await todayPromise;
    expect(todayRes).toMatchObject({ status: 'synced', result: { summary: true } });

    // 2. REVISION_CONFLICT preserves bounded latestSnapshot and ignores malformed/oversized snapshots
    const latestSnapshot = { rootId: 'r1', revision: 4, name: '最新标题', done: false, childCount: 1 };
    q.enqueue(peer, { action: 'vigil_update_goal', id: 'conf-1', goalId: 'r1', baseRevision: 2, patch: { name: '旧' } });
    const confReq = q.next('local');
    q.finish('local', { ...confReq, error: 'REVISION_CONFLICT', rootId: 'r1', currentRevision: 4, revisionField: 'baseRevision', latestSnapshot });
    const confReceipt = q.enqueue(peer, { action: 'vigil_goal_receipt', id: 'conf-1' });
    expect(confReceipt).toMatchObject({
      status: 'failed',
      error: 'REVISION_CONFLICT',
      rootId: 'r1',
      currentRevision: 4,
      latestSnapshot,
      hint: expect.stringContaining('latestSnapshot'),
    });

    q.enqueue(peer, { action: 'vigil_update_goal', id: 'conf-big', goalId: 'r1', baseRevision: 2, patch: { name: '旧2' } });
    const bigReq = q.next('local');
    q.finish('local', { ...bigReq, error: 'REVISION_CONFLICT', rootId: 'r1', currentRevision: 4, latestSnapshot: { junk: 'x'.repeat(40_000) } });
    expect(q.enqueue(peer, { action: 'vigil_goal_receipt', id: 'conf-big' }).latestSnapshot).toBeUndefined();

    // 3. Offline readSnapshot supports rootId, summary, and fields
    grantScope(store, peer, 'all', 'local', true);
    q.updateSnapshot('local', {
      date: '2026-12-29',
      syncedAt: Date.now(),
      dataRevision: 5,
      items: [
        { goalId: 'r1', rootId: 'r1', revision: 4, status: 'today', name: '根1', done: false, notes: [{ text: 'n1' }], attachments: [{ id: 'a1', name: 'f.pdf' }] },
        { goalId: 'c1', parentId: 'r1', rootId: 'r1', revision: 4, status: 'today', name: '子1', done: true },
        { goalId: 'r2', rootId: 'r2', revision: 1, status: 'future', name: '根2', done: false },
      ],
    });
    const sumSnap = q.readSnapshot(peer, { status: 'active', summary: true });
    expect(sumSnap).toMatchObject({ summary: true, counts: { roots: 2, total: 3, today: 1, future: 1, backlog: 0 } });
    expect(sumSnap.items).toHaveLength(2);
    expect(sumSnap.items[0]).toMatchObject({ goalId: 'r1', childCount: 1, doneChildCount: 1, noteCount: 1, attachmentCount: 1 });
    expect(sumSnap.items[0]).not.toHaveProperty('notes');

    const filteredSnap = q.readSnapshot(peer, { status: 'active', rootId: 'r1', fields: ['goalId', 'rootId', 'name'] });
    expect(filteredSnap.items).toEqual([
      { goalId: 'r1', rootId: 'r1', name: '根1' },
      { goalId: 'c1', rootId: 'r1', name: '子1' },
    ]);

    // 4. 429 QUEUE_FULL carries retryAfterMs
    const { requests: q2, peer: peer2 } = setup();
    try {
      for (let i = 0; i < 32; i++) q2.enqueue(peer2, { action: 'vigil_list_goals', id: 'full-' + i });
      let queueErr;
      try { q2.enqueue(peer2, { action: 'vigil_list_goals', id: 'full-32' }); } catch (e) { queueErr = e; }
      expect(queueErr?.statusCode).toBe(429);
      expect(queueErr?.details).toMatchObject({ code: 'QUEUE_FULL', retryable: true, retryAfterMs: 5000 });
    } finally {
      q2.stop();
    }
  } finally {
    q.stop();
  }
});
