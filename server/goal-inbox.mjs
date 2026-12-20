import { createHash, randomUUID } from 'node:crypto';

function requireGoal(ok, statusCode, message) {
  if (!ok) throw Object.assign(new Error(message), { statusCode });
}

// Only the local desktop can drain the inbox. A receipt means "queued", never
// "applied": neither rejection nor rollback is visible to the assistant.
export function submitGoal(store, peer, input) {
  requireGoal(peer && peer.goals !== false, 403, '未授权写入今日小目标');
  const { action, id, goalId } = input;
  const adding = action === 'add_goal';
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  requireGoal(typeof id === 'string' && /^[a-zA-Z0-9_-]{4,80}$/.test(id), 400, '请提供唯一请求编号');
  requireGoal(name && name.length <= 80 && !/[\x00-\x1f\x7f]/.test(name), 400, '目标名称需为 1–80 字的单行文字');
  requireGoal(adding ? goalId === undefined : typeof goalId === 'string' && /^[a-f0-9-]{36}$/.test(goalId),
    400, '新增不传 goalId，修改时请使用新增回执中的 goalId');

  const key = 'id:' + id;
  const fingerprint = createHash('sha256').update(JSON.stringify([action, goalId, name])).digest('hex');
  const receipts = peer.goalReceipts ??= {};
  const previous = receipts[key];
  if (previous) {
    requireGoal(previous.fingerprint === fingerprint, 409, '该编号已用于不同的目标操作');
    return { status: 'accepted', id, goalId: previous.goalId };
  }
  const owned = peer.goalIds ??= {};
  requireGoal(adding || Object.hasOwn(owned, goalId), 403, '只能修改自己创建的目标');
  const inbox = store.state.goalInbox ??= { stream: randomUUID(), seq: 0, events: [] };
  requireGoal(inbox.events.length < 512, 429, '待接收的目标过多，请先打开桌面同步');
  const target = adding ? randomUUID() : goalId;
  if (adding) owned[target] = true;
  receipts[key] = { fingerprint, goalId: target };
  inbox.events.push({
    action, goalId: target, name, seq: ++inbox.seq, at: Date.now(), peerId: peer.id, actor: peer.name,
  });
  try {
    store.save();
  } catch (error) {
    inbox.events.pop();
    inbox.seq--;
    delete receipts[key];
    if (adding) delete owned[target];
    throw error;
  }
  return { status: 'accepted', id, goalId: target };
}

export function readGoals(store) {
  const inbox = store.state.goalInbox;
  if (inbox?.events.length) return { stream: inbox.stream, events: inbox.events.slice(0, 64) };
}

export function acknowledgeGoals(store, { stream, through }) {
  const inbox = store.state.goalInbox;
  requireGoal(inbox && stream === inbox.stream && Number.isSafeInteger(through) &&
    through > 0 && through <= inbox.seq, 400, '无效的目标同步位置');
  const previous = inbox.events;
  if (!previous.length || previous[0].seq > through) return;
  inbox.events = previous.filter(event => event.seq > through);
  try { store.save(); } catch (error) { inbox.events = previous; throw error; }
}
