import { createHash, randomUUID } from 'node:crypto';
import { assistantError, defaultErrorCode } from './assistant-errors.mjs';
import { signText, verifyText } from './crypto.mjs';
import { ASSISTANT_WAIT_MAX_MS, GOAL_MAX_DEPTH, GOAL_MAX_ITEMS_BYTES, GOAL_VERSIONS_MAX_BYTES, GOAL_ID_MIN_LENGTH, GOAL_ID_MAX_LENGTH } from './limits.js';

function check(ok, statusCode = 403, message = '目标授权已失效', code, extra) {
  if (!ok) throw assistantError(statusCode, code || defaultErrorCode(statusCode), message, extra);
}
function proof(peer) {
  return JSON.stringify(['vigil-goals-v1', peer.id, peer.hash, peer.recoveryHash ?? null,
    peer.goalDevice, peer.goalRevision, peer.goalScope, ...(peer.attachments === true ? ['attachments'] : [])]);
}
export function grantScope(store, peer, scope, device, attachments = false) {
  check(['all','own','off'].includes(scope),400,'无效目标范围');
  if (scope === 'all') check(device && Object.hasOwn(store.state.devices,device));
  const fields = {attachments:scope === 'all' && attachments === true,goals:scope !== 'off',goalScope:scope,goalDevice:device,goalRevision:randomUUID()};
  const signature = scope === 'all' ? signText(store.identity.privateKey,proof({...peer,...fields})) : undefined;
  Object.assign(peer,fields,{goalProof:signature});
}
export function goalScope(store, peer) {
  if (!peer || peer.legacy || peer.goals === false) return 'off';
  if (peer.goalScope === undefined || peer.goalScope === 'own') return 'own';
  return peer.goalScope === 'all' && peer.goals === true && peer.goalDevice &&
    Object.hasOwn(store.state.devices,peer.goalDevice) &&
    verifyText(store.identity.publicKey,proof(peer),peer.goalProof) ? 'all' : 'off';
}

function canonical(value, depth=0) {
  check(depth <= GOAL_MAX_DEPTH*2+8,400,'嵌套过深');
  if (Array.isArray(value)) return value.map(item=>canonical(item,depth+1));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key],depth+1)]));
}

const ttl = 90_000;
const idPattern = new RegExp(`^[a-zA-Z0-9_-]{${GOAL_ID_MIN_LENGTH},${GOAL_ID_MAX_LENGTH}}$`);
export function createAssistantRequests(store, onPresence = () => {}) {
  const entries = new Map();
  const listeners = new Map();
  const waiters = new Map();
  let expiry;
  let stopped = false;
  function wake(k) {
    const set = waiters.get(k);
    if (!set) return;
    waiters.delete(k);
    for (const done of set) done();
  }
  function wakeAll() {
    for (const k of [...waiters.keys()]) wake(k);
  }
  function scheduleExpiry() {
    if (stopped || expiry || (!listeners.size && !entries.size)) return;
    let next = Infinity;
    for (const row of entries.values()) next = Math.min(next, row.expires);
    for (const until of listeners.values()) next = Math.min(next, until);
    expiry = setTimeout(() => {
      expiry = undefined;
      prune();
      scheduleExpiry();
    }, Math.max(0, next - Date.now()));
    expiry.unref();
  }
  const key = ({peerId,id}) => JSON.stringify([peerId,id]);
  function prune() {
    for (const [k,row] of entries) {
      if (row.expires <= Date.now() || !store.state.companionPeers.includes(row.peer) ||
          row.peer.goalRevision !== row.revision) {
        entries.delete(k);
        wake(k);
      }
    }
    const before = listeners.size;
    for (const [id,until] of listeners) {
      if (until <= Date.now() || !Object.hasOwn(store.state.devices, id)) listeners.delete(id);
    }
    if (listeners.size !== before) onPresence();
  }
  function online(peer) {
    return goalScope(store,peer)==='all' && listeners.get(peer.goalDevice)>Date.now();
  }
  function verify(device,input) {
    prune();
    const row = entries.get(key(input));
    check(row && !row.receipt && row.device === device && row.request.lease === input.lease &&
      online(row.peer));
    if (input.attachment !== undefined) {
      const {action,peerId,expires,fingerprint,...fields} = row.request;
      check(row.peer.attachments === true && action.startsWith('vigil_attachment_'));
      const expected = {...fields,action:action.slice('vigil_attachment_'.length),actor:peerId};
      check(JSON.stringify(canonical(input.attachment)) === JSON.stringify(canonical(expected)));
    }
    return row;
  }
  function enqueue(peer,input) {
    prune();
    check(goalScope(store,peer)==='all');
    if (input.action.startsWith('vigil_attachment_')) check(peer.attachments === true,403,'未授权访问目标资料');
    const id = input.id;
    check(typeof id==='string' && idPattern.test(id),400,'请求编号无效');
    const { waitMs: _ignoredWaitMs, ...cleanInput } = input;
    const k = key({peerId:peer.id,id});
    const old = entries.get(k);
    const query = cleanInput.action === 'vigil_goal_receipt';
    if (query) check(old,404,'请求已过期或不存在');
    const fingerprint = createHash('sha256').update(JSON.stringify(canonical(cleanInput))).digest('hex');
    if (old) {
      check(old.peer === peer);
      if (old.request.action.startsWith('vigil_attachment_')) check(peer.attachments === true && online(peer));
      check(query || old.request.fingerprint === fingerprint,409,'请求编号已用于其他内容','IDEMPOTENCY_CONFLICT',{field:'id',retryable:false});
      if (old.receipt) old.claimed = true;
      return old.receipt ?? {id,status:'pending'};
    }
    check(online(peer),503,'本机桌面未连接或版本不支持','DESKTOP_OFFLINE',{retryable:true});
    check(Buffer.byteLength(JSON.stringify(cleanInput))<=GOAL_MAX_ITEMS_BYTES,413,'请求过大');
    const mine = [...entries.values()].filter(r=>r.peer===peer);
    const candidate = (mine.length>=4 || entries.size>=32) ? mine.find(r=>r.claimed) : undefined;
    if (candidate) entries.delete(key(candidate.request));
    check(entries.size<32 && [...entries.values()].filter(r=>r.peer===peer).length<4,429,'待处理请求过多');
    const expires = Date.now()+ttl;
    const request = {...cleanInput,peerId:peer.id,accessRevision:peer.goalRevision,fingerprint,lease:randomUUID(),expires};
    entries.set(k,{peer,device:peer.goalDevice,revision:peer.goalRevision,request,expires});
    scheduleExpiry();
    return {id,status:'accepted'};
  }
  async function waitForReceipt(peer, id, waitMs) {
    check(Number.isInteger(waitMs) && waitMs >= 0 && waitMs <= ASSISTANT_WAIT_MAX_MS, 400, `waitMs 须为 0–${ASSISTANT_WAIT_MAX_MS} 的整数`, 'INVALID_ARGUMENT', { field: 'waitMs' });
    prune();
    const k = key({ peerId: peer.id, id });
    const row = entries.get(k);
    if (!row) return { id, status: 'pending' };
    if (row.receipt) {
      row.claimed = true;
      return row.receipt;
    }
    if (!waitMs) return { id, status: 'pending' };
    const set = waiters.get(k) || new Set();
    check(set.size < 4, 429, '该请求已有等待中的查询');
    waiters.set(k, set);
    await new Promise((resolve) => {
      const timer = setTimeout(done, waitMs);
      timer.unref?.();
      function done() {
        clearTimeout(timer);
        set.delete(done);
        if (!set.size) waiters.delete(k);
        resolve();
      }
      set.add(done);
    });
    prune();
    const updated = entries.get(k);
    if (updated?.receipt) {
      updated.claimed = true;
      return updated.receipt;
    }
    return { id, status: 'pending' };
  }
  return {
    enqueue,waitForReceipt,online,verify,
    listen(device) {
      prune();
      if (!stopped && device && Object.hasOwn(store.state.devices,device)) {
        const first = !listeners.has(device);
        listeners.set(device,Date.now()+ttl);
        scheduleExpiry();
        if (first) onPresence();
      }
    },
    next(device) {
      prune();
      return [...entries.values()].find(row=>!row.receipt && row.device===device && online(row.peer))?.request;
    },
    finish(device,input) {
      const row = verify(device,input);
      const {id,error,result} = input;
      check(error || (result && typeof result==='object'),400,'缺少桌面结果');
      check(Buffer.byteLength(JSON.stringify(result ?? null))<=GOAL_VERSIONS_MAX_BYTES/2,413,'结果过大');
      row.receipt = error ? {id,status:'failed',error:String(error).slice(0,200)} : {id,status:'synced',result};
      row.expires = Math.max(row.expires, Date.now() + 30_000);
      scheduleExpiry();
      wake(key(row.request));
    },
    cancel(peerId) {
      for (const [k,row] of entries) {
        if (row.peer.id===peerId) {
          entries.delete(k);
          wake(k);
        }
      }
    },
    stop() { stopped = true; clearTimeout(expiry); expiry = undefined; wakeAll(); entries.clear(); listeners.clear(); },
  };
}
