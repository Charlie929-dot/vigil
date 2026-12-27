import { ASSISTANT_ACTIONS } from './assistant-catalog.mjs';
import { assistantError, defaultErrorCode } from './assistant-errors.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { GOAL_MAX_DEPTH, GOAL_MAX_ITEMS, GOAL_MAX_ITEMS_BYTES, GOAL_VERSIONS_MAX_BYTES } from './limits.js';
import { expectationGroups, cleanExpectedAppGroupId, cleanExpectedApps, cleanExpectedDomains } from './goal-expectation.js';

function requireGoal(ok, statusCode, message, code, extra) {
  if (!ok) throw assistantError(statusCode, code || defaultErrorCode(statusCode), message, extra);
}

// Preserve the 8 KiB limit for other actions. Allow a 64 KiB list plus its envelope
// and a 256 KiB goal_versions projection.
export async function readCompanionBody(req, route = 'http') {
  const mcp = route === 'mcp';
  const limit = route === 'pair' ? 8192 : Math.max(72 * 1024, GOAL_VERSIONS_MAX_BYTES);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    requireGoal(size <= limit, 413, '请求过大');
    chunks.push(chunk);
  }
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    requireGoal(false, 400, '请求 JSON 无法解析');
  }
  const args = mcp ? input?.params?.arguments : input;
  const action = args?.action;
  requireGoal(
    size <= 8192
    || (route !== 'pair' && size <= 72 * 1024 && ASSISTANT_ACTIONS.includes(
      mcp ? input.method === 'tools/call' && input.params?.name : action))
    || (action === 'goal_versions' && size <= GOAL_VERSIONS_MAX_BYTES &&
      (!mcp || (input.method === 'tools/call' && input.params.name === 'vigil_request')))
    || (['add_goal', 'append_goal'].includes(action) && Array.isArray(args.items) && size <= 72 * 1024 &&
      (!mcp || (input.method === 'tools/call' && input.params.name === 'vigil_request'))),
    413, '请求过大');
  return input;
}

const validName = name => typeof name === 'string' && name.trim() && name.length <= 500 && !/[\x00-\x1f\x7f]/.test(name);
const fields = new Set(['name','children','start','end','repeat','remind','ordered','note','timeExpected','expectedAppGroupId','expectedApps','expectedDomains']);

function appGroupIds(store) {
  const groups = expectationGroups(store.state?.policy);
  return new Set(Array.isArray(groups)
    ? groups.map(group => group?.id).filter(id => typeof id === 'string') : []);
}

function appGroupCatalog(store) {
  const groups = expectationGroups(store.state?.policy);
  return Array.isArray(groups)
    ? groups.filter(group => group && typeof group.id === 'string' && typeof group.label === 'string')
      .map(({ id, label }) => ({ id, label }))
    : [];
}

function cleanExpectationFields(raw, allowedGroups) {
  let expectedAppGroupId, expectedApps, expectedDomains;
  try {
    expectedAppGroupId = cleanExpectedAppGroupId(raw?.expectedAppGroupId);
    expectedApps = cleanExpectedApps(raw?.expectedApps);
    expectedDomains = cleanExpectedDomains(raw?.expectedDomains);
  } catch (error) {
    throw Object.assign(error, { statusCode: 400 });
  }
  if (allowedGroups && expectedAppGroupId !== undefined)
    requireGoal(allowedGroups.has(expectedAppGroupId), 400, '未找到应用组');
  return {
    ...(expectedAppGroupId !== undefined && { expectedAppGroupId }),
    ...(expectedApps !== undefined && { expectedApps }),
    ...(expectedDomains !== undefined && { expectedDomains }),
  };
}

function itemExpectations(event) {
  if ((event.action !== 'add_goal' && event.action !== 'append_goal') || !Array.isArray(event.rows)) return {};
  const rows = [];
  event.rows.forEach((row, index) => {
    if (!row || (row.expectedAppGroupId === undefined && row.expectedApps === undefined && row.expectedDomains === undefined)) return;
    rows.push({
      index,
      ...(row.expectedAppGroupId !== undefined && { expectedAppGroupId: row.expectedAppGroupId }),
      ...(row.expectedApps !== undefined && { expectedApps: row.expectedApps }),
      ...(row.expectedDomains !== undefined && { expectedDomains: row.expectedDomains }),
    });
  });
  return rows.length ? { itemExpectations: rows } : {};
}
function minute(value) {
  requireGoal(typeof value === 'string' && /^20\d\d-\d\d-\d\dT\d\d:\d\d$/.test(value), 400, '使用本机时间 YYYY-MM-DDTHH:mm');
  const date = new Date(value);
  requireGoal(Number.isFinite(+date) && new Date(+date - date.getTimezoneOffset()*60000).toISOString().slice(0,16) === value, 400, '无效日期或时间');
  return +date;
}

// Flatten once so the renderer never interprets arbitrary assistant fields as task state.
function parseItems(items, allowedGroups) {
  requireGoal(Array.isArray(items) && items.length && Buffer.byteLength(JSON.stringify(items)) <= GOAL_MAX_ITEMS_BYTES, 400, `items 需为非空列表且不超过 ${GOAL_MAX_ITEMS_BYTES / 1024} KiB`);
  let count = 0;
  function visit(value, rows, depth, parent) {
    const v = typeof value === 'string' ? { name: value } : value;
    requireGoal(++count <= GOAL_MAX_ITEMS && depth <= GOAL_MAX_DEPTH && v && typeof v === 'object' &&
      Object.keys(v).every(k => fields.has(k)) && validName(v.name), 400, `请检查目标字段、名称、${GOAL_MAX_ITEMS} 项及 ${GOAL_MAX_DEPTH} 层限制`);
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
    Object.assign(row, cleanExpectationFields(v, allowedGroups));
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

// Ephemeral desktop projection. Only titles of tasks written by a peer are returned to that peer.
const projections = new WeakMap();
export function invalidateGoalVersions(store) {
  projections.delete(store);
}
export function syncGoalVersions(store, rows, expectationsComplete = true) {
  requireGoal(Array.isArray(rows) && rows.length <= 3000, 400, '无效目标数量');
  requireGoal(typeof expectationsComplete === 'boolean', 400, '无效目标版本');
  const payload = { action: 'goal_versions', rows, ...(expectationsComplete ? {} : { expectationsComplete: false }) };
  requireGoal(Buffer.byteLength(JSON.stringify(payload)) <= GOAL_VERSIONS_MAX_BYTES, 413, '请求过大');
  const versions = new Map();
  for (const {
    goalId, revision, missingTime, rootId, name, parentId, owner, expectedAppGroupId, expectedApps, expectedDomains,
  } of rows) {
    requireGoal(typeof goalId === 'string' && goalId.length <= 48 &&
      Number.isSafeInteger(revision) && revision > 0 && typeof missingTime === 'boolean', 400, '无效目标版本');
    requireGoal(rootId === undefined || (typeof rootId === 'string' && rootId.length <= 48), 400, '无效目标版本');
    requireGoal(parentId === undefined || (typeof parentId === 'string' && parentId.length <= 48), 400, '无效目标版本');
    requireGoal(owner === undefined || (typeof owner === 'string' && owner.length <= 48), 400, '无效目标版本');
    requireGoal(name === undefined || validName(name), 400, '无效目标名称');
    const expectations = cleanExpectationFields({ expectedAppGroupId, expectedApps, expectedDomains }, null);
    versions.set(goalId, {
      revision, missingTime,
      ...(rootId !== undefined && { rootId }),
      ...(name !== undefined && { name: name.trim() }),
      ...(parentId !== undefined && { parentId }),
      ...(owner !== undefined && { owner }),
      ...expectations,
    });
  }
  projections.set(store, { at: Date.now(), versions, expectationsComplete });
}

export function submitGoal(store, peer, input) {
  requireGoal(peer && peer.goals !== false, 403, '未授权写入今日小目标');
  const { action, id, goalId } = input;
  const owned = peer.goalIds ??= {};
  const snapshot = projections.get(store);
  const versions = snapshot && Date.now() - snapshot.at < 90000 ? snapshot.versions : undefined;
  // Modern IDs do not encode the root. Only a fresh desktop projection can
  // establish ownership for those entries; never persist it across tree moves.
  const owns = key => {
    const row = versions?.get(key);
    if (row?.owner !== undefined) return row.owner === peer.id;
    return Object.hasOwn(owned,key.split(':')[0]);
  };
  const allowedGroups = appGroupIds(store);
  if (action === 'list_goals') {
    const groups = new Map();
    for (const [taskId, value] of versions ?? []) {
      if (!value.name || (value.owner !== undefined && value.owner !== peer.id)) continue;
      const rootId = value.rootId ?? (taskId.includes(':') ? taskId.split(':')[0] : taskId);
      if (!owns(rootId)) continue;
      const group = groups.get(rootId) ?? [];
      group.push({ id: taskId, ...value });
      groups.set(rootId, group);
    }
    const goals = [];
    for (const rootId of groups.keys()) {
      const group = groups.get(rootId);
      if (!group?.length) continue;
      const root = group.find(row => row.id === rootId && !row.parentId) ?? group.find(row => !row.parentId);
      if (!root) continue;
      goals.push({
        goalId: rootId, name: root.name, revision: root.revision,
        items: group.map(({ id: itemId, name, parentId, expectedAppGroupId, expectedApps, expectedDomains }) => ({
          id: itemId, name,
          ...(parentId ? { parentId } : {}),
          ...(expectedAppGroupId !== undefined && { expectedAppGroupId }),
          ...(expectedApps !== undefined && { expectedApps }),
          ...(expectedDomains !== undefined && { expectedDomains }),
        })),
      });
    }
    const pending = (store.state.goalInbox?.events ?? [])
      .filter(event => event.peerId === peer.id && (event.action === 'add_goal' ||
        ((!versions || versions.has(event.goalId)) && owns(event.goalId) &&
          (!event.targetGoalId || (versions?.has(event.targetGoalId) && owns(event.targetGoalId))))))
      .map(event => ({
        ...(event.requestId && { requestId: event.requestId }),
        action: event.action, goalId: event.goalId,
        ...(event.name && { name: event.name }),
        ...(event.targetGoalId && { targetGoalId: event.targetGoalId }),
        ...(event.expectedAppGroupId !== undefined && { expectedAppGroupId: event.expectedAppGroupId }),
        ...(event.expectedApps !== undefined && { expectedApps: event.expectedApps }),
        ...(event.expectedDomains !== undefined && { expectedDomains: event.expectedDomains }),
        ...itemExpectations(event),
      }));
    return {
      synced: !!versions, goals, pending,
      expectedAppGroups: appGroupCatalog(store),
      expectationsComplete: snapshot?.expectationsComplete !== false,
    };
  }
  if (action === 'goal_status' && goalId === undefined) {
    const requests = [];
    for (const [key, value] of versions ?? []) {
      if (value.missingTime && owns(key))
        requests.push({ goalId: key, revision: value.revision });
    }
    return { synced: !!versions, requests };
  }
  const adding = action === 'add_goal';
  const appending = action === 'append_goal';
  const scheduling = action === 'schedule_goal';
  const renaming = action === 'rename_goal';
  const moving = action === 'move_goal';
  const deleting = action === 'delete_goal';
  const status = action === 'goal_status';
  const setting = action === 'set_goal_expectation';
  requireGoal(adding || appending || scheduling || renaming || moving || deleting || status || setting, 400, '无效目标操作');
  if (!adding) {
    requireGoal(typeof goalId === 'string' && /^[a-f0-9-]{36}(:[a-z0-9]{1,11})?$/.test(goalId) &&
      owns(goalId), 403, '只能修改自己创建的目标');
    requireGoal(!appending || (!goalId.includes(':') && !versions?.get(goalId)?.parentId), 403, '只能向已有顶层目标追加');
    if (status) {
      const current = versions?.get(goalId);
      return {
        goalId, synced: !!versions,
        ...(current && {
          revision: current.revision, missingTime: current.missingTime,
          ...(current.expectedAppGroupId !== undefined && { expectedAppGroupId: current.expectedAppGroupId }),
          ...(current.expectedApps !== undefined && { expectedApps: current.expectedApps }),
          ...(current.expectedDomains !== undefined && { expectedDomains: current.expectedDomains }),
        }),
      };
    }
    requireGoal(Number.isSafeInteger(input.baseRevision) && input.baseRevision > 0, 400, '请先查询 goal_status 或 list_goals 获取 baseRevision');
  }
  let targetGoalId, targetRevision, sourceRoot;
  if (moving) {
    targetGoalId = input.targetGoalId;
    requireGoal(typeof targetGoalId === 'string' && /^[a-f0-9-]{36}$/.test(targetGoalId) &&
      owns(targetGoalId) && !versions?.get(targetGoalId)?.parentId, 403, '只能移动到自己的顶层目标');
    requireGoal(targetGoalId !== goalId, 400, '不能移动到自身');
    sourceRoot = versions?.get(goalId)?.rootId ?? (goalId.includes(':') ? goalId.split(':')[0] : goalId);
    targetRevision = input.targetRevision;
    if (targetGoalId !== sourceRoot)
      requireGoal(Number.isSafeInteger(targetRevision) && targetRevision > 0, 400, '移动目标时请提供 targetRevision');
    else requireGoal(targetRevision === undefined ||
      (Number.isSafeInteger(targetRevision) && targetRevision > 0), 400, '无效 targetRevision');
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  requireGoal(typeof id === 'string' && /^[a-zA-Z0-9_-]{4,80}$/.test(id), 400, '请提供唯一请求编号');
  const batch = input.items !== undefined;
  requireGoal(
    batch ? (adding || appending) && input.name === undefined :
      adding || appending || renaming ? validName(name) : true,
    400, '新增或追加使用 items 或单行名称（1–500 字），改名仅使用名称',
  );
  requireGoal(!adding || goalId === undefined, 400, '新增不传 goalId');
  const timing = scheduling ? parseItems([{ name: '时段', start: input.start, end: input.end }], allowedGroups)[0][0] : undefined;
  if (scheduling) requireGoal(timing.plan !== undefined, 400, '请填写起止时间');
  const expectations = setting ? cleanExpectationFields(input, allowedGroups) : undefined;
  const groups = batch ? parseItems(input.items, allowedGroups) : [[{ name }]];
  let appendRows;
  if (appending) {
    appendRows = [];
    for (const group of groups) {
      const offset = appendRows.length;
      for (const row of group) {
        const used = new Set(appendRows.map(item => item.id));
        let itemId;
        do itemId = goalId + ':' + randomBytes(4).toString('hex'); while (used.has(itemId));
        appendRows.push({ ...row, ...(row.parent !== undefined && { parent: row.parent + offset }), id: itemId });
      }
    }
  }
  const key = 'id:' + id;
  const fingerprintInput = setting
    ? [action, goalId, input.baseRevision, expectations]
    : adding ? [action, goalId, batch ? groups : name]
      : appending ? [action, goalId, input.baseRevision, batch ? groups : name]
        : moving ? [action, goalId, input.baseRevision, targetGoalId, targetRevision ?? null]
          : deleting ? [action, goalId, input.baseRevision]
            : [action, goalId, input.baseRevision, timing ?? name];
  const fingerprint = createHash('sha256').update(JSON.stringify(fingerprintInput)).digest('hex');
  const receipts = peer.goalReceipts ??= {};
  const previous = receipts[key];
  if (previous) {
    requireGoal(previous.fingerprint === fingerprint, 409, '该编号已用于不同的目标操作', 'IDEMPOTENCY_CONFLICT', { retryable: false, field: 'id' });
    const { fingerprint: _ignored, ...saved } = previous;
    return { status: 'accepted', id, ...saved };
  }

  const current = versions?.get(goalId);
  if (setting) {
    requireGoal(versions, 409, '找不到有效的目标投影，请先同步 list_goals', 'PROJECTION_STALE', { retryable: true });
    requireGoal(current && current.owner === peer.id, 403, '只能修改自己创建的目标，找不到对应投影', 'FORBIDDEN');
  }
  if (!adding && current) {
    requireGoal(
      current.revision === input.baseRevision,
      409,
      '版本已变化，请重新查询 list_goals',
      'CONFLICT_REVISION',
      { retryable: true, field: 'baseRevision', currentRevision: current.revision },
    );
  }
  if (moving && targetGoalId !== sourceRoot) {
    const target = versions?.get(targetGoalId);
    if (target) {
      requireGoal(
        target.revision === targetRevision,
        409,
        '目标版本已变化，请重新查询 list_goals',
        'CONFLICT_REVISION',
        { retryable: true, field: 'targetRevision', currentRevision: target.revision },
      );
    }
  }
  const createdIds = adding ? groups.map(() => randomUUID()) : [];
  const pushed = adding ? groups.length : 1;
  requireGoal(Object.keys(receipts).length < 20000 && (!adding || Object.keys(owned).length + createdIds.length <= 20000),
    429, '该配对的目标记录已满，请重新配对');
  const inbox = store.state.goalInbox ??= { stream: randomUUID(), seq: 0, events: [] };
  requireGoal(inbox.events.length + pushed <= 512 && Buffer.byteLength(JSON.stringify(inbox.events)) < 2_000_000, 429, '待接收的目标过多，请先打开桌面同步');
  const result = adding
    ? (batch ? { goalIds: createdIds } : { goalId: createdIds[0] })
    : appending ? { goalId, itemIds: appendRows.map(row => row.id) }
      : moving ? { goalId, targetGoalId }
        : { goalId };
  receipts[key] = { fingerprint, ...result };
  const at = Date.now();
  if (adding) {
    groups.forEach((rows, i) => {
      const target = createdIds[i];
      owned[target] = true;
      inbox.events.push({
        requestId: id, action, goalId: target, name: rows[0].name, seq: ++inbox.seq, at, peerId: peer.id, actor: peer.name,
        ...(batch && { rows }),
      });
    });
  } else if (appending) {
    inbox.events.push({
      requestId: id, action, goalId, name: appendRows[0]?.name ?? '', seq: ++inbox.seq, at, peerId: peer.id, actor: peer.name,
      rows: appendRows, baseRevision: input.baseRevision,
    });
  } else if (moving) {
    inbox.events.push({
      requestId: id, action, goalId, name: '', seq: ++inbox.seq, at, peerId: peer.id, actor: peer.name,
      baseRevision: input.baseRevision, targetGoalId,
      ...(targetRevision !== undefined && { targetRevision }),
    });
  } else if (deleting) {
    inbox.events.push({
      requestId: id, action, goalId, name: '', seq: ++inbox.seq, at, peerId: peer.id, actor: peer.name,
      baseRevision: input.baseRevision,
    });
  } else if (setting) {
    inbox.events.push({
      requestId: id, action, goalId, name: '', seq: ++inbox.seq, at, peerId: peer.id, actor: peer.name,
      baseRevision: input.baseRevision, ...expectations,
    });
  } else {
    groups.forEach(rows => {
      inbox.events.push({
        requestId: id, action, goalId, name: rows[0].name, seq: ++inbox.seq, at, peerId: peer.id, actor: peer.name,
        ...(batch && { rows }), baseRevision: input.baseRevision,
        ...(timing && { plan: timing.plan, planEnd: timing.planEnd }),
      });
    });
  }
  try {
    store.save();
  } catch (error) {
    inbox.events.splice(-pushed);
    inbox.seq -= pushed;
    delete receipts[key];
    if (adding) for (const target of createdIds) delete owned[target];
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
