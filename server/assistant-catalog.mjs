import {
  ASSISTANT_WAIT_MAX_MS,
  ATTACHMENT_CHUNK_BYTES,
  GOAL_EXPECTED_APP_GROUP_MAX_LENGTH,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_APPS,
  GOAL_EXPECTED_MAX_DOMAINS,
  GOAL_ID_MAX_LENGTH,
  GOAL_ID_MIN_LENGTH,
  GOAL_MAX_DEPTH,
  GOAL_MAX_ITEMS,
  GOAL_MAX_ITEMS_BYTES,
  GUARDIAN_TEMP_MAX_MINUTES,
  GUARDIAN_TEMP_MIN_MINUTES,
} from './limits.js';

export const LEGACY_GOAL_ACTIONS = [
  'add_goal', 'rename_goal', 'schedule_goal', 'goal_status', 'list_goals', 'append_goal', 'move_goal', 'delete_goal',
  'set_goal_expectation',
];
export const COMPANION_ACTIONS = [
  'status', 'discipline_heartbeat', 'emergency_inbox', 'emergency_decide',
  ...LEGACY_GOAL_ACTIONS,
  'rules', 'propose_rules', 'approve_rules', 'dismiss_rules',
  'targets', 'submit', 'supplement', 'query', 'request_quit', 'confirm', 'revoke_grant', 'quit_requests', 'approve_quit', 'dismiss_quit',
];

const baseCompanionTool = {
    name: 'vigil_request',
    description: '外部数字家长（最终决策者）与 VIGIL 内部现场执行器的统一协作工具。支持：0) 状态总览（status / vigil_status 一次查看权限、桌面在线态、生效中的临时放行、待确认本机申请及待处理退出/规则/应急摘要）；1) 临时放行与收回（submit + app/domain + minutes + reason 直接签发临时许可，不设每日累计额度上限；不确定目标先查 targets；可放行规则外的有效应用或网站，浏览器本体、系统保护进程、本机地址与助手自身域名除外；单次 minutes 为 1–1440；需要提前收回时调 revoke_grant 传原申请 id 或 grantId）；2) 退出 VIGIL 托盘（request_quit + reason，无需进程名）；3) 处理本机提交的申请（query 查看表现报告 report 与 canConfirm=true，confirm 传原 id 及可选 minutes/reason 确认放行）；4) 规则调整（rules / propose_rules / approve_rules / dismiss_rules；rules 返回当前规则、可改字段 schema、ruleScope 与提案；开启「助手自主调整」时 propose_rules 校验通过后立即重签生效，无需用户确认；协作模式下仍由另一方确认）；5) 查询/补充（query / supplement / quit_requests / dismiss_quit）；6) 退出申请处理（approve_quit 传 id 或留空确认最新待处理退出申请；dismiss_quit 拒绝或撤回）；7) 应急恢复（stdio 适配器会保持事件流并通过 MCP 通知新应急申请；也可用 emergency_inbox 查询/轮询待处理申请，emergency_decide 传 requestId、target 可直接 approve/deny，需要时间判断时先用 decision=receive 开始 60 秒计时，已收件时不要重复 receive，需已开启 emergency 权限）；8) 离线联系心跳与单项预授权（discipline_heartbeat，revoke 传 SELF- 编号撤回）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: COMPANION_ACTIONS },
        name: { type: 'string', minLength: 1, maxLength: 500, description: '今日小目标名称。add_goal 新增，append_goal 追加到自己已有目标的子条目，rename_goal 修改自己添加的目标或条目。每次操作提供新的 id，重试使用相同 id。' },
        items: { type: 'array', minItems: 1, maxItems: GOAL_MAX_ITEMS, items: { anyOf: [{ type: 'string' }, { type: 'object', required: ['name'] }] },
          description: `add_goal 或 append_goal 用 items 代替 name。每项为名称或 {name,children?,note?,ordered?,start?,end?,timeExpected?,repeat?,remind?,expectedApps?,expectedAppGroupId?,expectedDomains?}。children 同格式。预期可选 expectedApps（最多 ${GOAL_EXPECTED_MAX_APPS} 个进程名）、expectedAppGroupId（当前应用组编号，≤${GOAL_EXPECTED_APP_GROUP_MAX_LENGTH} 字）与 expectedDomains（最多 ${GOAL_EXPECTED_MAX_DOMAINS} 个域名，每个 ≤${GOAL_EXPECTED_DOMAIN_MAX_LENGTH} 字符，自动规范化去重）。时间 YYYY-MM-DDTHH:mm 本机时间，end 同日。repeat 可选 daily/weekly/monthly/yearly/lunar，remind 为提前分钟数或数组。共 ${GOAL_MAX_ITEMS} 项、${GOAL_MAX_DEPTH} 层、${GOAL_MAX_ITEMS_BYTES / 1024} KiB 以内。add_goal 按顺序返回顶层 goalIds；append_goal 作为已有目标的子条目追加并返回 itemIds。校验后直接生效。仅已明确约定时段但漏填时传 timeExpected=true。` },
        revoke: {type:'string',description:'可选的离线单项预授权：discipline_heartbeat 传 target 与 minutes（1–15），否则省略 target 不授权。普通联系心跳由适配器自动发送。返回 reports，逐项撤回传 SELF- 编号。'},
        requestId: {type:'string',description:'应急申请编号，从 emergency_inbox 或 stdio 适配器的 MCP 通知获取。读取不算收件。'},
        target: {type:'string',description:'必须原样传回应急 inbox 或 MCP 通知中的 target；新应急请求使用 *，表示全局放行全部应用与网站。'},
        decision: {type:'string',enum:['receive','approve','deny'],description:'区分双阶段语义：ack（助手机器已收到）仅由 --heartbeat 在落盘 emergency-state.json 后经 HTTP 自动发出，不启动 60 秒计时且不暴露为本工具枚举；本字段的 receive 表示助手本人已收到，首次发送才开始 60 秒计时，再批准或拒绝；若助手已可直接决定，也支持在 receive 前直接发送 approve 或 deny。若请求已收件（receivedAt > 0）则直接 approve 或 deny，不要重复 receive'},
        goalId: { type: 'string', description: '自己写入的目标或条目编号。用 list_goals 查看自己的目标、条目和 revision；goal_status 省略 goalId 可查待补时间请求。append_goal 只接受顶层目标。' },
        baseRevision: { type: 'integer', minimum: 1, description: '修改、追加、移动或删除自己目标前，从 list_goals 或 goal_status 获取的当前 revision。' },
        targetGoalId: { type: 'string', description: 'move_goal 的目标顶层 goalId，只能是自己创建的目标。' },
        targetRevision: { type: 'integer', minimum: 1, description: 'move_goal 跨目标移动时目标顶层目标的当前 revision。' },
        expectedAppGroupId: { type: 'string', maxLength: GOAL_EXPECTED_APP_GROUP_MAX_LENGTH, description: `目标的预期应用组编号（从 list_goals 的 expectedAppGroups 目录选择，最长 ${GOAL_EXPECTED_APP_GROUP_MAX_LENGTH} 字，须为当前规则里的应用组）；用于 add_goal/append_goal 的 items 项或 set_goal_expectation。` },
        expectedApps: { type: 'array', maxItems: GOAL_EXPECTED_MAX_APPS, items: { type: 'string' }, description: '预期应用进程名，如 code。浏览器改用 expectedDomains。' },
        expectedDomains: { type: 'array', maxItems: GOAL_EXPECTED_MAX_DOMAINS, items: { type: 'string', maxLength: GOAL_EXPECTED_DOMAIN_MAX_LENGTH }, description: `目标的预期网站域名列表（最多 ${GOAL_EXPECTED_MAX_DOMAINS} 个，每个最长 ${GOAL_EXPECTED_DOMAIN_MAX_LENGTH} 字符，自动去协议/路径并去重排序）；用于 add_goal/append_goal 的 items 项或 set_goal_expectation。` },
        start: { type: 'string', description: 'schedule_goal 本机日期时间 YYYY-MM-DDTHH:mm' },
        end: { type: 'string', description: '同日且晚于开始时间' },
        id: { type: 'string', pattern: `^[a-zA-Z0-9_-]{${GOAL_ID_MIN_LENGTH},${GOAL_ID_MAX_LENGTH}}$`, description: `唯一请求编号（${GOAL_ID_MIN_LENGTH}–${GOAL_ID_MAX_LENGTH} 位字母、数字、下划线或连字符）；新操作使用新编号，原样重试沿用原编号。` },
        baseDigest: { type: 'string', description: 'rules 返回的原版规则摘要' },
        patch: { type: 'object', description: '仅传改动的规则字段，如 {"dailyLimitMinutes":45}。支持字段、类型与取值范围见 rules 返回的 schema（含 title、message 等）。数组完整替换，保留未变分组和原 id。不可传用量。' },
        app: { type: 'string', description: '桌面应用进程名（如 steam），可申请规则外应用，与 domain 二选一。浏览器本体不受限，请改用 domain；系统保护进程不可申请。' },
        domain: { type: 'string', description: '网站域名（如 bilibili.com），可申请规则外网站，与 app 二选一。本机地址与助手联络域名不可申请。' },
        minutes: { type: 'integer', minimum: GUARDIAN_TEMP_MIN_MINUTES, maximum: GUARDIAN_TEMP_MAX_MINUTES, description: `临时放行分钟数（${GUARDIAN_TEMP_MIN_MINUTES}–${GUARDIAN_TEMP_MAX_MINUTES}，不设每日累计额度上限）。confirm 可调整至不超过原申请时长；退出与应急放行另有各自上限。` },
        reason: { type: 'string', maxLength: 200 },
        waitMs: {
          type: 'integer',
          minimum: 0,
          maximum: 10000,
          description: '仅 query。审批中可等待结果，超时后继续用原编号查询。',
        },
      },
    },
};

const GOAL_TOOL_NOTE = ` 另可用 list_goals 查看自己写入的目标、条目、revision、expectedAppGroups 目录和待同步操作；add_goal 写入新目标，append_goal 追加到已有目标，rename_goal/schedule_goal/move_goal/delete_goal 修改、移动或删除自己写入的条目，set_goal_expectation 整体替换自己目标的预期应用（expectedApps）、预期应用组（expectedAppGroupId，≤${GOAL_EXPECTED_APP_GROUP_MAX_LENGTH} 字）与预期网站（expectedDomains，最多 ${GOAL_EXPECTED_MAX_DOMAINS} 个、每个 ≤${GOAL_EXPECTED_DOMAIN_MAX_LENGTH} 字符，省略或空值清空）；add_goal/append_goal 的 items 项也可带这两项。写入动作需新 id、goalId（新增除外）和当前 baseRevision；轮询 goal_status 获取补时请求。`;
const PAIR_TOOL_NOTE = '先用 {"action":"pair"} 核对身份，用 {"action":"targets"} 查看受限目标与单次放行上限。submit/supplement/query 均需 id。';

export const companionTools = [
  { ...baseCompanionTool, description: baseCompanionTool.description + GOAL_TOOL_NOTE },
];

export const adapterTools = structuredClone(companionTools);
adapterTools[0].description = PAIR_TOOL_NOTE + adapterTools[0].description;
adapterTools[0].inputSchema.required = ['action'];
adapterTools[0].inputSchema.properties.action.enum.unshift('pair');

const legacy = baseCompanionTool.inputSchema.properties;
const text = { type:'string', minLength:1 };
const day = { type:'string', pattern:'^\\d{4}-\\d{2}-\\d{2}$', description:'本机日期 YYYY-MM-DD' };
const time = { type:'string', pattern:'^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$', description:'本机时间 YYYY-MM-DDTHH:mm' };
const clear = schema => ({ ...schema, type:[schema.type,'null'] });
const object = (properties, required = []) => ({type:'object', properties, required, additionalProperties:false});
const revision = { type:'integer', minimum:1, description:'从最新目标列表读取对应根目标的 revision' };
const target = { goalId:text, baseRevision:revision };
const mutable = {
  name:{type:'string', minLength:1, maxLength:500}, note:clear({type:'string',maxLength:2000}), ordered:{type:'boolean'},
  plannedDay:clear(day), start:clear(time), end:clear(time),
  repeat:{type:'string',enum:['none','daily','weekly','monthly','yearly','lunar']},
  remind:clear({type:'array',items:{type:'integer',minimum:0},maxItems:12}),
  expectedAppGroupId:clear({...legacy.expectedAppGroupId,description:'预期应用组编号'}),
  expectedApps:clear(legacy.expectedApps),
  expectedDomains:clear({...legacy.expectedDomains,description:'预期网站域名'}),
};
const children = { type:'array',maxItems:GOAL_MAX_ITEMS,items:{$ref:'#/$defs/child'} };
const page = {
  goalId:text, from:day, to:day, cursor:text, limit:{type:'integer',minimum:1,maximum:100},
};
const waitMsSchema = {
  type: 'integer',
  minimum: 0,
  maximum: ASSISTANT_WAIT_MAX_MS,
  description: `可选长轮询等待毫秒数（0–${ASSISTANT_WAIT_MAX_MS}），等待桌面执行完成后直接返回 synced/failed 结果，减少二次查询。`,
};
function goal(name, description, fields, required = [], write = false) {
  const inputSchema = object({id:legacy.id,waitMs:waitMsSchema,...fields}, write ? ['id'] : ['id', ...required]);
  if (write) {
    inputSchema.properties.batch = {type:'array',minItems:1,maxItems:GOAL_MAX_ITEMS,items:object(fields,required)};
    inputSchema.oneOf = [{ required, not:{required:['batch']} },{required:['batch'],maxProperties:3}];
  }
  if (fields.children) inputSchema.$defs = {child:object({...mutable, children},['name'])};
  return {name,description:description + (name === 'vigil_goal_receipt' ? ' 支持传 waitMs 等待桌面回执。' :
    ' 每次用新 id，原样重试沿用原 id。可传 waitMs 直接等待结果；若仍为 pending/accepted 再用 vigil_goal_receipt 查询。'),inputSchema};
}
const offset = {type:'integer',minimum:0};
const file = {goalId:text,attachmentId:text,baseRevision:text};
export const operationCatalog = [
  goal('vigil_attachment_list','列出根目标资料。进入文件夹传 attachmentId，翻页用返回的 offset。',
    {goalId:text,attachmentId:text,offset},['goalId']),
  goal('vigil_attachment_read','按当前资料版本读取 Base64 分片，用返回的 offset 继续至 eof。',
    {...file,offset},Object.keys(file)),
  goal('vigil_attachment_write','分片写入库内副本。首片 offset 为 0，新文件传 name，更新传 attachmentId 和 baseRevision。续传使用返回的 transferId 和 offset。每片最多 '+ATTACHMENT_CHUNK_BYTES+' 字节。',
    {...file,offset,name:text,transferId:text,data:{...text,maxLength:4*Math.ceil(ATTACHMENT_CHUNK_BYTES/3)}},['goalId','offset','data']),
  goal('vigil_attachment_commit','提交已上传的资料副本，原件保持不变。',
    {...file,transferId:text},['goalId','transferId']),
  goal('vigil_list_goals','按日期、状态或关键词查询全部授权目标。details=true 含正文。', {
    ...page, parentId:text,keyword:text,details:{type:'boolean'},
    status:{type:'string',enum:['today','future','backlog','archived','trash','all']},
  }),
  goal('vigil_focus_history','查询已结束的目标关联轮次、备注与实际投入。旧轮次分项时长可能未知。',page),
  goal('vigil_create_goal','创建目标或追加子步骤。主动按任务选择必要的 expectedApps 或 expectedDomains，直接写入目标字段，无需逐项确认。浏览器只填网站，不确定留空。指定 parentId 时传 baseRevision。', {
    ...mutable, children, parentId:text, baseRevision:revision,
  }, ['name'],true),
  goal('vigil_update_goal','局部更新目标。省略字段保持原值，可空字段传 null 清除。取消时间同时清空 start 和 end。修改整组重复规则传 series=true。', {
    ...target,patch:{...object({...mutable,done:{type:'boolean'}}),minProperties:1},series:{type:'boolean'},
  }, ['goalId','baseRevision','patch'],true),
  goal('vigil_move_goal','移动或调整顺序。跨树传目标根版本 targetRevision。', {
    ...target,targetId:text,targetRevision:revision,place:{type:'string',enum:['before','after','inside','active','backlog']},
  },['goalId','baseRevision','place'],true),
  goal('vigil_delete_goal','将整个目标分支移入回收站。',target,Object.keys(target),true),
  goal('vigil_restore_goal','按原编号恢复回收站中的目标。',target,Object.keys(target),true),
  goal('vigil_goal_receipt','传原请求 id 查询结果。仅 synced 表示桌面已确认写入。',{}),
];
export const ASSISTANT_ACTIONS = operationCatalog.map(t => t.name);

// Reuse legacy field schemas and domain handlers; a semantic alias cannot select its own action.
function alias(action, description, required = [], optional = []) {
  const fields = [...required,...optional].map(key => [key,legacy[key]]);
  if (!COMPANION_ACTIONS.includes(action) || fields.some(([,value]) => !value)) throw new Error('未知助手操作或字段');
  return {name:'vigil_'+action,description,inputSchema:object(Object.fromEntries(fields),required)};
}
export const aliases = [
  alias('status','一次查看当前守护状态、权限范围、生效中的临时放行、待确认本机申请与待处理退出/规则/应急摘要。'),
  alias('discipline_heartbeat','联系心跳或离线单项预授权，最多 15 分钟。',[],['target','minutes','revoke']),
  alias('emergency_inbox','查询待收件的紧急申请。'),
  alias('emergency_decide','原样传回申请号与目标，可直接 approve 或 deny；需要时间判断时先用 receive 开始 60 秒计时，已收件时不要重复 receive。批准默认放行 30 分钟，可指定 5–60 分钟。',['requestId','target','decision'],['minutes']),
  alias('rules','读取规则、可改字段 schema、ruleScope 权限档位与提案。'),
  alias('propose_rules','调整规则（字段与范围见 rules 返回的 schema）。自主管理模式下直接重签生效，协作模式下生成待确认提案。',['baseDigest','patch','reason']),
  alias('approve_rules','批准另一方的规则提案。',['id'],['reason']),
  alias('dismiss_rules','驳回或撤回规则提案。',['id'],['reason']),
  alias('targets','查看受限目标与单次放行时长上限。'),
  alias('submit','直接签发临时放行，可指定规则外有效应用或网站，不设每日累计额度。app 与 domain 二选一。',['id','minutes','reason'],['app','domain']),
  alias('supplement','补充申请理由。',['id','reason']),
  alias('query','查询申请进度。',['id'],['waitMs']),
  alias('request_quit','向本机提交退出申请。',['id','reason']),
  alias('confirm','仅在 canConfirm=true 时，传原申请 id 确认执行，可调整 minutes。',['id'],['minutes','reason']),
  alias('revoke_grant','提前收回仍生效的临时放行许可，传原申请 id 或 grantId。',['id'],['reason']),
  alias('quit_requests','查看待处理退出申请。'),
  alias('approve_quit','批准退出申请，省略 id 处理最新申请。',[],['id','reason']),
  alias('dismiss_quit','拒绝或撤回退出申请。',[],['id','reason']),
];
export function checkedTools(tools) {
  if (new Set(tools.map(t=>t.name)).size !== tools.length || tools.some(t=>!t.description || !t.inputSchema))
    throw new Error('工具定义缺失或重复');
  return tools;
}
checkedTools([...adapterTools,...aliases,...operationCatalog]);
