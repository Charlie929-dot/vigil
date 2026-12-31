import { createHash, randomUUID } from 'node:crypto';
import { assistantError, defaultErrorCode } from './assistant-errors.mjs';
import { signText, verifyText } from './crypto.mjs';
import {
  ASSISTANT_WAIT_MAX_MS,
  GOAL_CONFLICT_SNAPSHOT_MAX_BYTES,
  GOAL_LIST_FIELDS,
  GOAL_MAX_DEPTH,
  GOAL_MAX_ITEMS_BYTES,
  GOAL_VERSIONS_MAX_BYTES,
  GOAL_ID_MIN_LENGTH,
  GOAL_ID_MAX_LENGTH,
  GOAL_OFFLINE_QUEUE_MAX_BYTES,
  GOAL_OFFLINE_QUEUE_MAX_GLOBAL,
  GOAL_OFFLINE_QUEUE_MAX_PER_PEER,
  GOAL_OFFLINE_QUEUE_TTL_MS,
  GOAL_OFFLINE_RECEIPT_LIMIT,
  GOAL_OFFLINE_SNAPSHOT_MAX_BYTES,
} from './limits.js';

const goalHints = new Map([
  ['INVALID_PLANNED_DAY','plannedDay 请用有效的本机日期 YYYY-MM-DD。'],
  ['PLANNED_DAY_CONFLICT','plannedDay 须与时段同日。改期请一起更新 start 和 end，仅保留日期时将两者设为 null。'],
  ['INVALID_TIME_FORMAT','start 和 end 请用本机时间 YYYY-MM-DDTHH:mm，不带秒或时区。取消时段须同时设为 null。'],
  ['START_REQUIRED','请补充开始时间 start。'],
  ['END_REQUIRED','请补充结束时间 end。'],
  ['INVALID_TIME_RANGE','新增时段请同时传 start 和 end，结束须晚于开始且在同一天。'],
  ['TIME_REQUIRED','设置重复或提醒前请提供 start 和 end。'],
  ['SERIES_REQUIRED','修改重复目标的排期会影响整个系列，确认后传 series=true。'],
  ['REVISION_CONFLICT','目标版本已变化，请核对回带的 latestSnapshot 与 currentRevision（切勿盲覆盖），确认后使用最新根目标版本重试；如需完整子树请按 rootId 调 vigil_list_goals。'],
]);

function check(ok, statusCode = 403, message = '目标授权已失效', code, extra) {
  if (!ok) throw assistantError(statusCode, code || defaultErrorCode(statusCode), message, extra);
}
function proof(peer) {
  return JSON.stringify(['vigil-goals-v1', peer.id, peer.hash, peer.recoveryHash ?? null,
    peer.goalDevice, peer.goalRevision, peer.goalScope, ...(peer.attachments === true ? ['attachments'] : [])]);
}
export function grantScope(store, peer, scope, device, attachments = false) {
  check(['all','off'].includes(scope),400,'无效目标范围');
  if (scope === 'all') check(device && Object.hasOwn(store.state.devices,device));
  const fields = {attachments:scope === 'all' && attachments === true,goals:scope !== 'off',goalScope:scope,goalDevice:device,goalRevision:randomUUID()};
  const signature = scope === 'all' ? signText(store.identity.privateKey,proof({...peer,...fields})) : undefined;
  Object.assign(peer,fields,{goalProof:signature});
}
export function goalScope(store, peer) {
  if (!peer || peer.legacy || peer.goals === false) return 'off';
  if (peer.goalScope === undefined || peer.goalScope === 'own') return 'off';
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

const perPeerLimit = 32;
const globalLimit = 128;
const ttl = 90_000;
const idPattern = new RegExp(`^[a-zA-Z0-9_-]{${GOAL_ID_MIN_LENGTH},${GOAL_ID_MAX_LENGTH}}$`);
export const OFFLINE_WRITE_ACTIONS = new Set([
  'vigil_create_goal',
  'vigil_update_goal',
  'vigil_add_goal_note',
  'vigil_move_goal',
  'vigil_delete_goal',
  'vigil_restore_goal',
]);
export function createAssistantRequests(store, onPresence = () => {}) {
  const entries = new Map();
  const listeners = new Map();
  const waiters = new Map();
  const snapshots = new Map();
  let expiry;
  let stopped = false;
  function offlineQueue() {
    if (!Array.isArray(store.state.offlineGoalQueue)) store.state.offlineGoalQueue = [];
    return store.state.offlineGoalQueue;
  }
  function offlineReceipts() {
    if (!store.state.offlineGoalReceipts || typeof store.state.offlineGoalReceipts !== 'object' || Array.isArray(store.state.offlineGoalReceipts)) {
      store.state.offlineGoalReceipts = {};
    }
    return store.state.offlineGoalReceipts;
  }
  function saveOfflineState() {
    if (typeof store.save === 'function') store.save();
  }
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
    const now = Date.now();
    for (const [k,row] of entries) {
      if (row.expires <= now || !store.state.companionPeers.includes(row.peer) ||
          row.peer.goalRevision !== row.revision) {
        entries.delete(k);
        wake(k);
      }
    }
    const queue = offlineQueue();
    if (queue.length) {
      const kept = queue.filter(item => {
        if (!item || item.expires <= now) return false;
        const peer = store.state.companionPeers?.find(p => p.id === item.peerId);
        return Boolean(peer && peer.goalRevision === item.revision && goalScope(store, peer) === 'all');
      });
      if (kept.length !== queue.length) {
        store.state.offlineGoalQueue = kept;
        try { saveOfflineState(); } catch { /* ignore prune save error */ }
      }
    }
    for (const deviceId of [...snapshots.keys()]) {
      if (!Object.hasOwn(store.state.devices, deviceId)) snapshots.delete(deviceId);
    }
    const before = listeners.size;
    for (const [id,until] of listeners) {
      if (until <= now || !Object.hasOwn(store.state.devices, id)) listeners.delete(id);
    }
    if (listeners.size !== before) onPresence();
  }
  function online(peer) {
    return goalScope(store,peer)==='all' && listeners.get(peer.goalDevice)>Date.now();
  }
  function updateSnapshot(device, snapshot) {
    check(device && Object.hasOwn(store.state.devices, device), 403, '无效设备');
    check(snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot), 400, '无效目标快照');
    check(typeof snapshot.date === 'string' && Array.isArray(snapshot.items), 400, '无效目标快照');
    const serialized = JSON.stringify(snapshot);
    check(Buffer.byteLength(serialized) <= GOAL_OFFLINE_SNAPSHOT_MAX_BYTES, 413, '目标快照过大');
    snapshots.set(device, {
      date: snapshot.date,
      syncedAt: Number(snapshot.syncedAt) || Date.now(),
      dataRevision: Number(snapshot.dataRevision) || 0,
      items: snapshot.items,
      ...(snapshot.truncated ? { truncated: true } : {}),
    });
  }
  const allowedFields = new Set(GOAL_LIST_FIELDS);
  function projectSnapshotRow(row, fields) {
    if (!fields) return row;
    const out = {};
    for (const key of fields) {
      if (Object.prototype.hasOwnProperty.call(row, key) && row[key] !== undefined) out[key] = row[key];
    }
    return out;
  }
  function readSnapshot(peer, query = {}) {
    prune();
    if (goalScope(store, peer) !== 'all') return null;
    const snap = snapshots.get(peer.goalDevice);
    if (!snap) return null;
    const allowAttachments = peer.attachments === true;
    const status = typeof query.status === 'string' ? query.status : (query.from || query.to ? 'all' : 'today');
    const from = typeof query.from === 'string' ? query.from : undefined;
    const to = typeof query.to === 'string' ? query.to : undefined;
    const goalId = typeof query.goalId === 'string' ? query.goalId : undefined;
    const rootId = typeof query.rootId === 'string' ? query.rootId : undefined;
    const parentId = typeof query.parentId === 'string' ? query.parentId : undefined;
    const keyword = typeof query.keyword === 'string' ? query.keyword.toLowerCase() : undefined;
    const summary = query.summary === true;
    const fields = Array.isArray(query.fields) && query.fields.length
      ? [...new Set(query.fields.filter(f => typeof f === 'string' && allowedFields.has(f)))]
      : undefined;
    const limit = typeof query.limit === 'number' && Number.isSafeInteger(query.limit) ? Math.min(100, Math.max(1, query.limit)) : 100;
    const items = [];
    if (summary) {
      const byRoot = new Map();
      for (const raw of snap.items) {
        if (!raw || typeof raw !== 'object') continue;
        const rid = raw.rootId || raw.goalId;
        if (!rid) continue;
        if (!byRoot.has(rid)) byRoot.set(rid, []);
        byRoot.get(rid).push(raw);
      }
      const counts = { roots: 0, total: 0, today: 0, future: 0, backlog: 0 };
      const rootOnly = !parentId && !goalId;
      for (const [rid, tree] of byRoot) {
        if (rootId && rid !== rootId) continue;
        if (rootOnly) {
          const root = tree.find(t => t.goalId === rid || !t.parentId) || tree[0];
          if (!root) continue;
          const statusOk = status === 'all'
            || (status === 'active' ? root.status !== 'archived' && root.status !== 'trash' : root.status === status);
          if (!statusOk) continue;
          const itemDay = root.plannedDay || (typeof root.start === 'string' ? root.start.slice(0, 10) : snap.date);
          if (from && itemDay < from) continue;
          if (to && itemDay > to) continue;
          if (keyword && !tree.some(t => String(t.name || '').toLowerCase().includes(keyword))) continue;
          const descendants = tree.filter(t => t.goalId !== root.goalId);
          counts.roots += 1;
          counts.total += tree.length;
          if (root.status === 'today') counts.today += 1;
          else if (root.status === 'future') counts.future += 1;
          else if (root.status === 'backlog') counts.backlog += 1;
          if (items.length < limit) {
            const row = {
              goalId: root.goalId,
              rootId: rid,
              revision: root.revision,
              status: root.status,
              name: root.name,
              done: Boolean(root.done),
              ...(root.plannedDay ? { plannedDay: root.plannedDay } : {}),
              ...(root.start ? { start: root.start } : {}),
              ...(root.end ? { end: root.end } : {}),
              childCount: descendants.length,
              doneChildCount: descendants.filter(t => t.done).length,
              noteCount: Array.isArray(root.notes) ? root.notes.length : 0,
              ...(allowAttachments && Array.isArray(root.attachments) && root.attachments.length ? { attachmentCount: root.attachments.length } : {}),
            };
            items.push(projectSnapshotRow(row, fields));
          }
          continue;
        }
        for (const raw of tree) {
          const statusOk = status === 'all'
            || (status === 'active' ? raw.status !== 'archived' && raw.status !== 'trash' : raw.status === status);
          if (!statusOk) continue;
          if (goalId && raw.goalId !== goalId && raw.rootId !== goalId) continue;
          if (parentId && raw.parentId !== parentId) continue;
          if (keyword && !String(raw.name || '').toLowerCase().includes(keyword)) continue;
          const itemDay = raw.plannedDay || (typeof raw.start === 'string' ? raw.start.slice(0, 10) : snap.date);
          if (from && itemDay < from) continue;
          if (to && itemDay > to) continue;
          const directChildren = tree.filter(t => t.parentId === raw.goalId);
          if (raw.goalId === rid) counts.roots += 1;
          counts.total += 1;
          if (raw.status === 'today') counts.today += 1;
          else if (raw.status === 'future') counts.future += 1;
          else if (raw.status === 'backlog') counts.backlog += 1;
          if (items.length < limit) {
            const row = {
              goalId: raw.goalId,
              ...(raw.parentId ? { parentId: raw.parentId } : {}),
              rootId: rid,
              revision: raw.revision,
              status: raw.status,
              name: raw.name,
              done: Boolean(raw.done),
              ...(raw.plannedDay ? { plannedDay: raw.plannedDay } : {}),
              ...(raw.start ? { start: raw.start } : {}),
              ...(raw.end ? { end: raw.end } : {}),
              childCount: directChildren.length,
              doneChildCount: directChildren.filter(t => t.done).length,
              noteCount: Array.isArray(raw.notes) ? raw.notes.length : 0,
              ...(allowAttachments && raw.goalId === rid && Array.isArray(raw.attachments) && raw.attachments.length ? { attachmentCount: raw.attachments.length } : {}),
            };
            items.push(projectSnapshotRow(row, fields));
          }
        }
      }
      return {
        items,
        summary: true,
        ...(items.length < (rootOnly ? counts.roots : counts.total) && { truncated:true }),
        counts,
        date: from ?? to ?? snap.date,
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        dataRevision: snap.dataRevision,
        stale: true,
        offline: true,
        syncedAt: snap.syncedAt,
        ...(snap.truncated ? { truncated: true } : {}),
      };
    }
    for (const raw of snap.items) {
      if (!raw || typeof raw !== 'object') continue;
      const statusOk = status === 'all'
        || (status === 'active' ? raw.status !== 'archived' && raw.status !== 'trash' : raw.status === status);
      if (!statusOk) continue;
      if (rootId && raw.rootId !== rootId) continue;
      if (goalId && raw.goalId !== goalId && raw.rootId !== goalId) continue;
      if (parentId && raw.parentId !== parentId) continue;
      if (keyword && !String(raw.name || '').toLowerCase().includes(keyword)) continue;
      const itemDay = raw.plannedDay || (typeof raw.start === 'string' ? raw.start.slice(0, 10) : snap.date);
      if (from && itemDay < from) continue;
      if (to && itemDay > to) continue;
      if (allowAttachments) items.push(projectSnapshotRow(raw, fields));
      else {
        const { attachments: _stripped, ...rest } = raw;
        items.push(projectSnapshotRow(rest, fields));
      }
      if (items.length > limit) break;
    }
    return {
      items: items.slice(0,limit),
      ...(items.length > limit && { truncated:true }),
      date: from ?? to ?? snap.date,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      dataRevision: snap.dataRevision,
      stale: true,
      offline: true,
      syncedAt: snap.syncedAt,
      ...(snap.truncated ? { truncated: true } : {}),
    };
  }
  function verify(device,input) {
    prune();
    const row = entries.get(key(input));
    check(row && !row.receipt && row.device === device && row.request.lease === input.lease &&
      online(row.peer));
    if (input.attachment !== undefined) {
      const {
        action, peerId, actorName: _actor, expires, fingerprint,
        attachmentsAuthorized: _auth, offlineQueued: _off, queuedAt: _q,
        ...fields
      } = row.request;
      check(row.peer.attachments === true && action.startsWith('vigil_attachment_'));
      const expected = {...fields,action:action.slice('vigil_attachment_'.length),actor:peerId};
      check(JSON.stringify(canonical(input.attachment)) === JSON.stringify(canonical(expected)));
    }
    return row;
  }
  function enqueue(peer,input,automatic=false) {
    prune();
    check(goalScope(store,peer)==='all');
    if (input.action.startsWith('vigil_attachment_')) check(peer.attachments === true,403,'未授权访问目标资料');
    const id = input.id;
    check(typeof id==='string' && idPattern.test(id),400,'请求编号无效');
    const { waitMs: _ignoredWaitMs, ...cleanInput } = input;
    if (cleanInput.action === 'vigil_attachment_write' && !cleanInput.transferId && cleanInput.offset === undefined) {
      cleanInput.offset = 0;
    }
    const k = key({peerId:peer.id,id});
    const old = entries.get(k);
    const query = cleanInput.action === 'vigil_goal_receipt';
    if (!old && Object.hasOwn(peer.goalReceipts ?? {},'id:'+id)) {
      check(query,409,'旧请求编号已使用，请先核对原操作');
      const pending = store.state.goalInbox?.events?.some(e=>e.peerId===peer.id && e.requestId===id);
      return {id,status:pending?'unknown':'acknowledged',legacy:true};
    }
    const queue = offlineQueue();
    const queuedItem = queue.find(item => item.peerId === peer.id && item.id === id);
    const savedReceipts = offlineReceipts();
    const savedOfflineReceipt = savedReceipts[k];
    const fingerprint = query ? undefined : createHash('sha256').update(JSON.stringify(canonical(cleanInput))).digest('hex');
    if (query) {
      if (old) {
        check(old.peer === peer);
        if (old.request.action.startsWith('vigil_attachment_')) check(peer.attachments === true && online(peer));
        if (old.receipt) old.claimed = true;
        return old.receipt ?? {id,status:'pending'};
      }
      if (queuedItem) {
        return { id, status: 'queued_offline', queuedAt: queuedItem.queuedAt, expires: queuedItem.expires };
      }
      if (savedOfflineReceipt) {
        const { fingerprint: _fp, ...pub } = savedOfflineReceipt;
        return pub;
      }
      check(false,404,'请求已过期或不存在');
    }
    if (old) {
      check(old.peer === peer);
      if (old.request.action.startsWith('vigil_attachment_')) check(peer.attachments === true && online(peer));
      check(old.request.fingerprint === fingerprint,409,'请求编号已用于其他内容','IDEMPOTENCY_CONFLICT',{field:'id',retryable:false});
      if (old.receipt?.status !== 'failed' || !old.receipt.retryable) {
        if (old.receipt) old.claimed = true;
        return old.receipt ?? {id,status:'pending'};
      }
    }
    if (queuedItem) {
      check(queuedItem.fingerprint === fingerprint, 409, '请求编号已用于其他内容', 'IDEMPOTENCY_CONFLICT', { field: 'id', retryable: false });
      return { id, status: 'queued_offline', queuedAt: queuedItem.queuedAt, expires: queuedItem.expires };
    }
    if (savedOfflineReceipt) {
      check(savedOfflineReceipt.fingerprint === fingerprint, 409, '请求编号已用于其他内容', 'IDEMPOTENCY_CONFLICT', { field: 'id', retryable: false });
      if (savedOfflineReceipt.status !== 'failed' || !savedOfflineReceipt.retryable) {
        const { fingerprint: _fp, ...pub } = savedOfflineReceipt;
        return pub;
      }
    }
    const isOnline = listeners.get(peer.goalDevice) > Date.now();
    if (!isOnline) {
      // Offline read-only snapshot for vigil_list_goals (without cursor).
      if (cleanInput.action === 'vigil_list_goals' && !cleanInput.cursor && !cleanInput.history) {
        const page = readSnapshot(peer, cleanInput);
        if (page) return { id, status: 'synced', stale: true, offline: true, result: page };
      }
      // Persist offline write requests so the assistant never has to resend after reconnect.
      if (!automatic && !cleanInput.dryRun && OFFLINE_WRITE_ACTIONS.has(cleanInput.action)) {
        check(Buffer.byteLength(JSON.stringify(cleanInput)) <= GOAL_MAX_ITEMS_BYTES, 413, '请求过大');
        let tracksAllowance = false;
        if (['vigil_create_goal', 'vigil_update_goal'].includes(cleanInput.action)) {
          tracksAllowance = store.precheckGoalExpectationCredentialRequest?.(cleanInput) === true;
        }
        const peerQueued = queue.filter(item => item.peerId === peer.id).length;
        check(
          peerQueued < GOAL_OFFLINE_QUEUE_MAX_PER_PEER && queue.length < GOAL_OFFLINE_QUEUE_MAX_GLOBAL,
          429,
          '离线待同步目标队列已满，请等桌面上线同步后再试',
          'OFFLINE_QUEUE_FULL',
          { retryable: true, retryAfterMs: 30_000 },
        );
        const now = Date.now();
        const item = {
          id,
          peerId: peer.id,
          actorName: peer.name,
          device: peer.goalDevice,
          revision: peer.goalRevision,
          fingerprint,
          request: cleanInput,
          queuedAt: now,
          expires: now + GOAL_OFFLINE_QUEUE_TTL_MS,
          tracksAllowance,
        };
        const nextBytes = Buffer.byteLength(JSON.stringify([...queue, item]));
        check(nextBytes <= GOAL_OFFLINE_QUEUE_MAX_BYTES, 429, '离线待同步队列体积已满', 'OFFLINE_QUEUE_FULL', { retryable: true, retryAfterMs: 30_000 });
        queue.push(item);
        try {
          saveOfflineState();
        } catch (err) {
          queue.pop();
          throw err;
        }
        return {
          id,
          status: 'queued_offline',
          queuedAt: now,
          expires: item.expires,
          message: '桌面当前离线，请求已持久化排队，桌面上线后将自动同步。',
        };
      }
      check(false,503,'桌面未连接目标服务，本次请求未入队。连接后重试','DESKTOP_OFFLINE',{retryable:true});
    }
    check(Buffer.byteLength(JSON.stringify(cleanInput))<=GOAL_MAX_ITEMS_BYTES,413,'请求过大');
    let tracksAllowance = false;
    if (!cleanInput.dryRun && ['vigil_create_goal','vigil_update_goal'].includes(cleanInput.action)) {
      tracksAllowance = store.precheckGoalExpectationCredentialRequest?.(cleanInput) === true;
    }
    let total = 0, mine = 0, candidate;
    for (const row of entries.values()) {
      if (row === old || row.automatic !== automatic) continue;
      total++;
      if (row.peer !== peer) continue;
      mine++;
      if (row.claimed && !candidate) candidate = row;
    }
    if (automatic) {
      check(!mine && total<8,429,'今日目标查询繁忙','RATE_LIMITED',{retryable:true,retryAfterMs:3000});
    } else if (mine>=perPeerLimit || total>=globalLimit) {
      check(candidate,429,'待处理请求过多，请先查询回执','QUEUE_FULL',{retryable:true,retryAfterMs:5000});
      entries.delete(key(candidate.request));
    }
    const expires = Date.now()+ttl;
    const isAttachment = cleanInput.action.startsWith('vigil_attachment_');
    const request = {
      ...cleanInput,
      peerId: peer.id,
      ...(!isAttachment ? {
        actorName: peer.name,
        attachmentsAuthorized: peer.attachments === true,
      } : {}),
      accessRevision: peer.goalRevision,
      fingerprint,
      lease: randomUUID(),
      expires,
    };
    if (tracksAllowance) store.rememberGoalDelivery(request);
    if (old) entries.delete(k); // Rejoin at the tail behind already queued requests.
    entries.set(k,{automatic,peer,device:peer.goalDevice,revision:peer.goalRevision,request,expires});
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
    check(set.size < 4, 429, '该请求已有等待中的查询', 'RATE_LIMITED', { retryable: true, retryAfterMs: 2000 });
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
    enqueue,waitForReceipt,online,verify,updateSnapshot,readSnapshot,
    offlineQueueCount(device) {
      prune();
      return offlineQueue().filter(item => !device || item.device === device).length;
    },
    has(peer,id) { return entries.has(key({peerId:peer.id,id})); },
    async today(peer, notify, status = false) {
      const id = randomUUID();
      const seen = peer.goalSeen?.revision === peer.goalRevision ? peer.goalSeen : undefined;
      enqueue(peer,{
        action:'vigil_list_goals',id,status:'active',summary:true,
        ...(status && {recentSince:seen?.at ?? 0, recentOffset:seen?.offset ?? 0}),
      },true);
      const k = key({peerId:peer.id,id});
      try {
        notify();
        return await waitForReceipt(peer,id,3000);
      } finally {
        entries.delete(k);
        scheduleExpiry();
      }
    },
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
      for (const row of entries.values()) {
        if (!row.receipt && row.device===device && online(row.peer)) return row.request;
      }
      // Drain persisted offline writes in FIFO order once the desktop reconnects.
      const queue = offlineQueue();
      for (const item of queue) {
        if (item.device !== device) continue;
        const peer = store.state.companionPeers?.find(p => p.id === item.peerId);
        if (!peer || !online(peer) || peer.goalRevision !== item.revision) continue;
        const k = key({ peerId: peer.id, id: item.id });
        if (entries.has(k)) continue;
        const expires = Date.now() + ttl;
        const request = {
          ...item.request,
          peerId: peer.id,
          actorName: peer.name,
          attachmentsAuthorized: peer.attachments === true,
          accessRevision: peer.goalRevision,
          fingerprint: item.fingerprint,
          lease: randomUUID(),
          expires,
          offlineQueued: true,
          queuedAt: item.queuedAt,
        };
        if (item.tracksAllowance) store.rememberGoalDelivery?.(request);
        entries.set(k, {
          automatic: false,
          peer,
          device: peer.goalDevice,
          revision: peer.goalRevision,
          request,
          expires,
          fromOfflineQueue: true,
        });
        scheduleExpiry();
        return request;
      }
    },
    finish(device,input) {
      const row = verify(device,input);
      const {id,error,result} = input;
      check(error || (result && typeof result==='object'),400,'缺少桌面结果');
      check(Buffer.byteLength(JSON.stringify(result ?? null))<=GOAL_VERSIONS_MAX_BYTES/2,413,'结果过大');
      const hasValidConflictSnapshot = error === 'REVISION_CONFLICT'
        && input.latestSnapshot
        && typeof input.latestSnapshot === 'object'
        && !Array.isArray(input.latestSnapshot)
        && Buffer.byteLength(JSON.stringify(input.latestSnapshot)) <= GOAL_CONFLICT_SNAPSHOT_MAX_BYTES * 2;
      const isOfflineConflict = !error && result?.conflict === true;
      row.receipt = error ? {id,status:'failed',error:String(error).slice(0,200),
        retryable:['LEASE_TIMEOUT','TRANSACTION_ABORTED','SNAPSHOT_CHANGED'].includes(error),
        ...(error==='REVISION_CONFLICT' && typeof input.rootId==='string' && input.rootId.length<=200 && {rootId:input.rootId}),
        ...(error==='REVISION_CONFLICT' && Number.isSafeInteger(input.currentRevision) &&
          {currentRevision:input.currentRevision,revisionField:input.revisionField==='targetRevision'?'targetRevision':'baseRevision'}),
        ...(hasValidConflictSnapshot && {latestSnapshot:input.latestSnapshot}),
        ...(error==='PLANNED_DAY_CONFLICT' && {message:'plannedDay 必须与 start 同日。改为仅日期请同时清空 start 和 end。'})}
        : isOfflineConflict
          ? { id, status: 'conflict', error: 'REVISION_CONFLICT', result }
          : {id,status:'synced',result};
      if (!error && !isOfflineConflict && !row.request.dryRun) {
        let authorized;
        try {
          authorized = store.applyGoalExpectationCredentialUpdates?.(row.request, result);
        } catch {
          authorized = false;
        }
        if (row.request.action === 'vigil_create_goal' || row.request.action === 'vigil_update_goal') {
          const { expectationDigest, originalLease, ...publicResult } = result;
          row.receipt.result = authorized === false ? { ...publicResult, goalAllowance: 'failed' } : publicResult;
        }
      }
      // Keep replay identity and attachment scope without retaining the payload.
      const {action,peerId,fingerprint} = row.request;
      row.request = {action,peerId,id,fingerprint};
      const hint = goalHints.get(row.receipt.error);
      if (hint) row.receipt.hint = hint + ' 修改请求后请使用新 id。';
      if (row.fromOfflineQueue) {
        const queue = offlineQueue();
        const idx = queue.findIndex(item => item.peerId === peerId && item.id === id);
        if (idx >= 0) queue.splice(idx, 1);
        const saved = offlineReceipts();
        saved[key({ peerId, id })] = { ...row.receipt, fingerprint, finishedAt: Date.now() };
        const allKeys = Object.keys(saved);
        while (allKeys.length > GOAL_OFFLINE_RECEIPT_LIMIT) {
          delete saved[allKeys.shift()];
        }
        try { saveOfflineState(); } catch { /* ignore */ }
      }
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
      const queue = offlineQueue();
      const kept = queue.filter(item => item.peerId !== peerId);
      let dirty = kept.length !== queue.length;
      if (dirty) store.state.offlineGoalQueue = kept;
      const saved = offlineReceipts();
      for (const k of Object.keys(saved)) {
        if (k.startsWith(JSON.stringify([peerId, '']).slice(0, -3))) {
          delete saved[k];
          dirty = true;
        }
      }
      if (dirty) {
        try { saveOfflineState(); } catch { /* ignore */ }
      }
      // Clear cached device snapshots if no authorized peer remains for that device.
      for (const deviceId of [...snapshots.keys()]) {
        const hasAuthorized = (store.state.companionPeers ?? []).some(
          p => p.id !== peerId && p.goalDevice === deviceId && goalScope(store, p) === 'all',
        );
        if (!hasAuthorized) snapshots.delete(deviceId);
      }
    },
    stop() { stopped = true; clearTimeout(expiry); expiry = undefined; wakeAll(); entries.clear(); listeners.clear(); snapshots.clear(); },
  };
}
