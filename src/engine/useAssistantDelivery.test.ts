import { expect, it, vi } from 'vitest';
import type { CompanionStatus } from '../types';
import { deliverAssistantRequest } from './useAssistantDelivery';
import { migrateGoals } from './goals';
import { transactAssistant } from './useGoals';

const request = {id:'test',peerId:'peer',action:'vigil_create_goal',fingerprint:'fp',lease:'lease',expires:Date.now()+90000};

it('prevents a concurrent desktop edit or lease revocation from being overwritten during recheck',async ()=>{
  let token = 'before';
  const put = vi.fn(()=>({}));
  // Only the snapshot read and the subsequent compare are needed for this negative case.
  const db = {
    transaction(_name:string,mode:string){
      const get = (key:string) => {
        const req = {result:key==='today'?migrateGoals([],1):token,onsuccess:()=>{}};
        queueMicrotask(()=>req.onsuccess());
        return req;
      };
      const tx = {objectStore:()=>({get,put}),abort:vi.fn(),oncomplete:()=>{}};
      if(mode==='readonly')queueMicrotask(()=>tx.oncomplete());
      else queueMicrotask(()=>queueMicrotask(()=>tx.oncomplete()));
      return tx;
    },
  };
  vi.stubGlobal('indexedDB',{open(){
    const req={result:db,onsuccess:()=>{}};
    queueMicrotask(()=>req.onsuccess());
    return req;
  }});
  try {
    const create={...request,name:'test'};
    await expect(transactAssistant({...create,dryRun:true},()=>true,async()=>true))
      .resolves.toMatchObject({result:{dryRun:true,goalIds:[]},next:undefined});
    await expect(transactAssistant(create,()=>true,async()=>false)).rejects.toThrow('ACCESS_DENIED');
    await expect(transactAssistant(create,()=>true,async()=>{
      token='after';
      return true;
    })).rejects.toThrow('SNAPSHOT_CHANGED');
    expect(put).not.toHaveBeenCalled();
    const saved=await transactAssistant({...create,note:'剩余两题'},()=>true,async()=>true);
    expect(saved.result).toMatchObject({note:'剩余两题',notes:['剩余两题']});
  } finally { vi.unstubAllGlobals(); }
});

it.each(['revoked','timeout','error','allowed'])('rechecks the lease after preparing the mutation (%s)',async outcome=>{
  vi.useFakeTimers();
  try {
    const actions:string[]=[];
    const manage = async (input:unknown) => {
      const { action, lease } = input as typeof request;
      expect(lease).toBe(request.lease);
      actions.push(action);
      if(actions.length===2){
        if(outcome==='timeout')return new Promise<CompanionStatus>(()=>{});
        if(outcome==='error')throw Error('offline');
      }
      return {confirmed:actions.length===1||outcome==='allowed'} as unknown as CompanionStatus;
    };
    const commit=vi.fn();
    const delivery=deliverAssistantRequest(request,manage,async (_request,_active,recheck)=>{
      if(await recheck())commit();
      return {};
    },()=>true);
    await vi.advanceTimersByTimeAsync(6000);
    await delivery;
    expect(commit).toHaveBeenCalledTimes(outcome==='allowed'?1:0);
    expect(actions).toEqual(['assistant_check','assistant_check','assistant_finish']);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('forwards only the revision conflict fields to the server',async()=>{
  const manage=vi.fn(async (_input:unknown)=>({confirmed:true} as unknown as CompanionStatus));
  const latestSnapshot = { rootId: 'root', revision: 7, name: '最新标题', done: false, childCount: 1 };
  await deliverAssistantRequest({...request,expires:Date.now()+10000},manage,async()=>{
    throw Object.assign(Error('REVISION_CONFLICT'),{currentRevision:7,revisionField:'baseRevision',rootId:'root',latestSnapshot,note:'private'});
  },()=>true);
  expect(manage.mock.calls.at(-1)?.[0]).toEqual({
    action:'assistant_finish',id:request.id,peerId:request.peerId,lease:request.lease,
    error:'REVISION_CONFLICT',currentRevision:7,revisionField:'baseRevision',rootId:'root',latestSnapshot,
  });
});
