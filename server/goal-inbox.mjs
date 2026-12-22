import { createHash, randomUUID } from 'node:crypto';

function requireGoal(ok, statusCode, message) {
  if (!ok) throw Object.assign(new Error(message), { statusCode });
}

// Preserve the 8 KiB limit for other actions. Allow a 64 KiB list plus its envelope.
export async function readCompanionBody(req, route = 'http') {
  const mcp = route === 'mcp';
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    requireGoal(size <= (route === 'pair' ? 8192 : 72 * 1024), 413, '请求过大');
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const args = mcp ? input?.params?.arguments : input;
  requireGoal(size <= 8192 || (args?.action === 'add_goal' && Array.isArray(args.items) &&
    (!mcp || (input.method === 'tools/call' && input.params.name === 'vigil_request'))), 413, '请求过大');
  return input;
}

const validName = name => typeof name === 'string' && name.trim() && name.length <= 500 && !/[\x00-\x1f\x7f]/.test(name);
const fields = new Set(['name','children','start','end','repeat','remind','ordered','note','timeExpected']);
function minute(value) {
  requireGoal(typeof value === 'string' && /^20\d\d-\d\d-\d\dT\d\d:\d\d$/.test(value), 400, '使用本机时间 YYYY-MM-DDTHH:mm');
  const date = new Date(value);
  requireGoal(Number.isFinite(+date) && new Date(+date - date.getTimezoneOffset()*60000).toISOString().slice(0,16) === value, 400, '无效日期或时间');
  return +date;
}

// Flatten once so the renderer never interprets arbitrary assistant fields as task state.
function parseItems(items) {
  requireGoal(Array.isArray(items) && items.length && Buffer.byteLength(JSON.stringify(items)) <= 65536, 400, 'items 需为非空列表且不超过 64 KiB');
  let count = 0;
  function visit(value, rows, depth, parent) {
    const v = typeof value === 'string' ? { name: value } : value;
    requireGoal(++count <= 300 && depth <= 32 && v && typeof v === 'object' &&
      Object.keys(v).every(k => fields.has(k)) && validName(v.name), 400, '请检查目标字段、名称、300 项及 32 层限制');
    const row = { name: v.name.trim(), parent };
    if (v.note !== undefined) {
      requireGoal(typeof v.note === 'string' && v.note.length <= 2000, 400, '备注最多 2000 字');
      row.note = v.note;
    }
    if (v.ordered !== undefined) {
      requireGoal(typeof v.ordered === 'boolean', 400, 'ordered 必须是布尔值');
      row.ordered = v.ordered;
    }
    if (v.timeExpected !== undefined) {
      requireGoal(typeof v.timeExpected === 'boolean', 400, 'timeExpected 必须为布尔值');
      if (v.timeExpected && v.start === undefined && v.end === undefined) row.missingTime = true;
    }
    if (v.start !== undefined || v.end !== undefined || v.repeat !== undefined || v.remind !== undefined) {
      row.plan = minute(v.start);
      row.planEnd = minute(v.end);
      requireGoal(row.planEnd > row.plan && v.start.slice(0,10) === (v.end ?? v.start).slice(0,10), 400, '结束时间须在当天且晚于开始时间');
      if (v.repeat !== undefined) {
        requireGoal(['daily','weekly','monthly','yearly','lunar','none'].includes(v.repeat), 400, '无效重复周期');
        row.repeat = v.repeat;
      }
      if (v.remind !== undefined) {
        const list = Array.isArray(v.remind) ? v.remind : [v.remind];
        requireGoal(list.length <= 12 && list.every(n => Number.isInteger(n) && n >= 0 && n <= 525600), 400, '最多 12 个提醒，提前 0–525600 分钟');
        row.remind = [...new Set(list)];
      }
    }
    const index = rows.push(row) - 1;
    if (v.children !== undefined) {
      requireGoal(Array.isArray(v.children), 400, 'children 必须是列表');
      for (const child of v.children) visit(child, rows, depth + 1, index);
    }
  }
  return items.map(item => {
    const rows = [];
    visit(item, rows, 1);
    return rows;
  });
}

// Ephemeral desktop projection. Never expose local titles, progress or other peers' IDs.
const projections = new WeakMap();
export function syncGoalVersions(store, rows) {
  requireGoal(Array.isArray(rows) && rows.length <= 3000, 400, '无效目标数量');
  const versions = new Map();
  for (const { goalId, revision, missingTime } of rows) {
    requireGoal(typeof goalId === 'string' && goalId.length <= 48 &&
      Number.isSafeInteger(revision) && revision > 0 && typeof missingTime === 'boolean', 400, '无效目标版本');
    versions.set(goalId, { revision, missingTime });
  }
  projections.set(store, { at: Date.now(), versions });
}

export function submitGoal(store, peer, input) {
  requireGoal(peer && peer.goals !== false, 403, '未授权写入今日小目标');
  const { action, id, goalId } = input;
  const adding = action === 'add_goal';
  const scheduling = action === 'schedule_goal';
  const owned = peer.goalIds ??= {};
  const snapshot = projections.get(store);
  const versions = snapshot && Date.now() - snapshot.at < 90000 ? snapshot.versions : undefined;
  if (action === 'goal_status' && goalId === undefined) {
    const requests = [];
    for (const [key, value] of versions ?? []) {
      if (value.missingTime && Object.hasOwn(owned, key.split(':')[0]))
        requests.push({ goalId: key, revision: value.revision });
    }
    return { synced: !!versions, requests };
  }
  requireGoal(adding || scheduling || action === 'rename_goal' || action === 'goal_status', 400, '无效目标操作');
  if (!adding) {
    requireGoal(typeof goalId === 'string' && /^[a-f0-9-]{36}(:[1-9][0-9]{0,2})?$/.test(goalId) &&
      Object.hasOwn(owned, goalId.split(':')[0]), 403, '只能修改自己创建的目标');
    requireGoal(action !== 'rename_goal' || !goalId.includes(':'), 403, '只允许改名原顶层目标');
    if (action === 'goal_status') return { goalId, synced: !!versions, ...versions?.get(goalId) };
    requireGoal(Number.isSafeInteger(input.baseRevision) && input.baseRevision > 0, 400, '请先查询 goal_status 获取 baseRevision');
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  requireGoal(typeof id === 'string' && /^[a-zA-Z0-9_-]{4,80}$/.test(id), 400, '请提供唯一请求编号');
  const batch = input.items !== undefined;
  requireGoal(batch ? adding && input.name === undefined : scheduling || validName(name), 400, '新增使用 items 或单行名称（1–500 字），改名仅使用名称');
  requireGoal(!adding || goalId === undefined, 400, '新增不传 goalId');
  const timing = scheduling ? parseItems([{ name: '时段', start: input.start, end: input.end }])[0][0] : undefined;
  if (scheduling) requireGoal(timing.plan !== undefined, 400, '请填写起止时间');
  const groups = batch ? parseItems(input.items) : [[{ name }]];
  const key = 'id:' + id;
  const fingerprint = createHash('sha256').update(JSON.stringify(adding ? [action, goalId, batch ? groups : name] : [action, goalId, input.baseRevision, timing ?? name])).digest('hex');
  const receipts = peer.goalReceipts ??= {};
  const previous = receipts[key];
  if (previous) {
    requireGoal(previous.fingerprint === fingerprint, 409, '该编号已用于不同的目标操作');
    return { status: 'accepted', id, ...(batch ? { goalIds: previous.goalIds } : { goalId: previous.goalId }) };
  }

  const current = versions?.get(goalId);
  if (!adding && current) requireGoal(current.revision === input.baseRevision, 409, '版本已变化，请重新查询 goal_status');
  requireGoal(Object.keys(receipts).length < 20000 && (!adding || Object.keys(owned).length + groups.length <= 20000),
    429, '该配对的目标记录已满，请重新配对');
  const inbox = store.state.goalInbox ??= { stream: randomUUID(), seq: 0, events: [] };
  requireGoal(inbox.events.length + groups.length <= 512 && Buffer.byteLength(JSON.stringify(inbox.events)) < 2_000_000, 429, '待接收的目标过多，请先打开桌面同步');
  const ids = groups.map(() => adding ? randomUUID() : goalId);
  const result = batch ? { goalIds: ids } : { goalId: ids[0] };
  receipts[key] = { fingerprint, ...result };
  const at = Date.now();
  groups.forEach((rows, i) => {
    const target = ids[i];
    if (adding) owned[target] = true;
    inbox.events.push({
      action, goalId: target, name: rows[0].name, seq: ++inbox.seq, at, peerId: peer.id, actor: peer.name,
      ...(batch && { rows }),
      ...(!adding && { baseRevision: input.baseRevision }),
      ...(timing && { plan: timing.plan, planEnd: timing.planEnd }),
    });
  });
  try {
    store.save();
  } catch (error) {
    inbox.events.splice(-groups.length);
    inbox.seq -= groups.length;
    delete receipts[key];
    if (adding) for (const target of ids) delete owned[target];
    throw error;
  }
  return { status: 'accepted', id, ...result };
}

export function readGoals(store) {
  const inbox = store.state.goalInbox;
  if (!inbox?.events.length) return;
  // Keep each transaction small enough to fit an empty desktop decision queue.
  let count = 0;
  const events = [];
  for (const event of inbox.events) {
    count += event.rows?.length ?? 1;
    if (count > 300 || events.length >= 64) break;
    events.push(event);
  }
  return { stream: inbox.stream, events };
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
