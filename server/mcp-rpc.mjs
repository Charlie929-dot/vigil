import { VIGIL_PROTOCOL_VERSION, VIGIL_VERSION } from './version.mjs';
import {
  GOAL_EXPECTED_APP_GROUP_MAX_LENGTH,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_DOMAINS,
  GOAL_ID_MAX_LENGTH,
  GOAL_ID_MIN_LENGTH,
  GOAL_MAX_DEPTH,
  GOAL_MAX_ITEMS,
  GOAL_MAX_ITEMS_BYTES,
} from './limits.js';

export const COMPANION_ACTIONS = [
  'discipline_heartbeat', 'emergency_inbox', 'emergency_decide',
  'add_goal', 'rename_goal', 'schedule_goal', 'goal_status', 'list_goals', 'append_goal', 'move_goal', 'delete_goal',
  'set_goal_expectation',
  'rules', 'propose_rules', 'approve_rules', 'dismiss_rules',
  'targets', 'submit', 'supplement', 'query', 'request_quit', 'confirm', 'quit_requests', 'approve_quit', 'dismiss_quit',
];

const baseCompanionTool = {
    name: 'vigil_request',
    description: '外部数字家长（最终决策者）与 VIGIL 内部私人老师（现场收集表现并执行）的统一协作工具。支持：1) 受限应用/网站临时放行（submit + app/domain + minutes + reason，不确定目标先查 targets）；2) 退出 VIGIL 托盘（request_quit + reason，无需进程名）；3) 若内部评估没问题会直接执行，若内部给出劝阻意见会返回孩子现场表现 report 与 canConfirm=true，由你判断是否调用 confirm（传原 id，可选 minutes/reason）强制执行；4) 规则协作（rules / propose_rules / approve_rules / dismiss_rules）；5) 查询/补充（query / supplement / quit_requests / dismiss_quit）；6) 退出申请处理（approve_quit 传 id 或留空确认最新待处理退出申请；dismiss_quit 拒绝或撤回）；7) 应急恢复（stdio 适配器会保持事件流并通过 MCP 通知新应急申请；也可用 emergency_inbox 查询/轮询待处理申请，已收件时直接 approve/deny，否则 emergency_decide 传 requestId、target 与 decision=receive 开始 60 秒计时后 approve 或 deny，需已开启 emergency 权限）；8) 离线联系心跳与单项预授权（discipline_heartbeat，revoke 传 SELF- 编号撤回）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: COMPANION_ACTIONS },
        name: { type: 'string', minLength: 1, maxLength: 500, description: '今日小目标名称。add_goal 新增，append_goal 追加到自己已有目标的子条目，rename_goal 修改自己添加的目标或条目。每次操作提供新的 id，重试使用相同 id。' },
        items: { type: 'array', minItems: 1, maxItems: GOAL_MAX_ITEMS, items: { anyOf: [{ type: 'string' }, { type: 'object', required: ['name'] }] },
          description: `add_goal 或 append_goal 用 items 代替 name。每项为名称或 {name,children?,note?,ordered?,start?,end?,timeExpected?,repeat?,remind?,expectedAppGroupId?,expectedDomains?}。children 同格式。预期可选 expectedAppGroupId（当前应用组编号，≤${GOAL_EXPECTED_APP_GROUP_MAX_LENGTH} 字）与 expectedDomains（最多 ${GOAL_EXPECTED_MAX_DOMAINS} 个域名，每个 ≤${GOAL_EXPECTED_DOMAIN_MAX_LENGTH} 字符，自动规范化去重）。时间 YYYY-MM-DDTHH:mm 本机时间，end 同日。repeat 可选 daily/weekly/monthly/yearly/lunar，remind 为提前分钟数或数组。共 ${GOAL_MAX_ITEMS} 项、${GOAL_MAX_DEPTH} 层、${GOAL_MAX_ITEMS_BYTES / 1024} KiB 以内。add_goal 按顺序返回顶层 goalIds；append_goal 作为已有目标的子条目追加并返回 itemIds。校验后直接生效。仅已明确约定时段但漏填时传 timeExpected=true。` },
        revoke: {type:'string',description:'可选的离线单项预授权：discipline_heartbeat 传 target 与 minutes（1–15），否则省略 target 不授权。普通联系心跳由适配器自动发送。返回 reports，逐项撤回传 SELF- 编号。'},
        requestId: {type:'string',description:'应急申请编号，从 emergency_inbox 或 stdio 适配器的 MCP 通知获取。读取不算收件。'},
        target: {type:'string',description:'必须原样传回应急 inbox 或 MCP 通知中的 target；新应急请求使用 *，表示全局放行全部应用与网站。'},
        decision: {type:'string',enum:['receive','approve','deny'],description:'区分双阶段语义：ack（助手机器已收到）仅由 --heartbeat 在落盘 emergency-state.json 后经 HTTP 自动发出，不启动 60 秒计时且不暴露为本工具枚举；本字段的 receive 表示助手本人已收到，首次发送才开始 60 秒计时，再批准或拒绝。若请求已收件（receivedAt > 0）则直接 approve 或 deny，不要重复 receive'},
        goalId: { type: 'string', description: '自己写入的目标或条目编号。用 list_goals 查看自己的目标、条目和 revision；goal_status 省略 goalId 可查待补时间请求。append_goal 只接受顶层目标。' },
        baseRevision: { type: 'integer', minimum: 1, description: '修改、追加、移动或删除自己目标前，从 list_goals 或 goal_status 获取的当前 revision。' },
        targetGoalId: { type: 'string', description: 'move_goal 的目标顶层 goalId，只能是自己创建的目标。' },
        targetRevision: { type: 'integer', minimum: 1, description: 'move_goal 跨目标移动时目标顶层目标的当前 revision。' },
        expectedAppGroupId: { type: 'string', maxLength: GOAL_EXPECTED_APP_GROUP_MAX_LENGTH, description: `目标的预期应用组编号（从 list_goals 的 expectedAppGroups 目录选择，最长 ${GOAL_EXPECTED_APP_GROUP_MAX_LENGTH} 字，须为当前规则里的应用组）；用于 add_goal/append_goal 的 items 项或 set_goal_expectation。` },
        expectedDomains: { type: 'array', maxItems: GOAL_EXPECTED_MAX_DOMAINS, items: { type: 'string', maxLength: GOAL_EXPECTED_DOMAIN_MAX_LENGTH }, description: `目标的预期网站域名列表（最多 ${GOAL_EXPECTED_MAX_DOMAINS} 个，每个最长 ${GOAL_EXPECTED_DOMAIN_MAX_LENGTH} 字符，自动去协议/路径并去重排序）；用于 add_goal/append_goal 的 items 项或 set_goal_expectation。` },
        start: { type: 'string', description: 'schedule_goal 本机日期时间 YYYY-MM-DDTHH:mm' },
        end: { type: 'string', description: '同日且晚于开始时间' },
        id: { type: 'string', pattern: `^[a-zA-Z0-9_-]{${GOAL_ID_MIN_LENGTH},${GOAL_ID_MAX_LENGTH}}$` },
        baseDigest: { type: 'string', description: 'rules 返回的原版规则摘要' },
        patch: { type: 'object', description: '仅传改动的规则字段，如 {"dailyLimitMinutes":45}。数组完整替换，保留未变分组和原 id。不可传用量。' },
        app: { type: 'string', description: '受限桌面应用进程名（如 steam），与 domain 二选一。浏览器本身不受限，请改用 domain。' },
        domain: { type: 'string', description: '受限网站域名（如 bilibili.com），与 app 二选一。' },
        minutes: { type: 'integer', minimum: 1, maximum: 60 },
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

export async function dispatchLine(line, toolExecutor, tools, instructions) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    };
  }

  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const { id, method, params } = req;
  if (method === 'notifications/initialized') return null;

  try {
    if (method === 'ping') {
      return id !== undefined ? { jsonrpc: '2.0', id, result: {} } : null;
    }

    if (method === 'logging/setLevel') {
      return id !== undefined ? { jsonrpc: '2.0', id, result: {} } : null;
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {}, logging: {} },
          serverInfo: {
            name: 'vigil-digital-parent-mcp',
            version: VIGIL_VERSION,
            vigilProtocolVersion: VIGIL_PROTOCOL_VERSION,
          },
          instructions: instructions,
        },
      };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools } };
    }

    if (method === 'tools/call') {
      if (!params || typeof params.name !== 'string' || !params.name.trim()) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: missing tool name' },
        };
      }
      try {
        const result = await toolExecutor(params.name, params.arguments || {});
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        };
      } catch (toolErr) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: toolErr instanceof Error ? toolErr.message : String(toolErr),
              },
            ],
          },
        };
      }
    }

    if (id !== undefined) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    }
    return null;
  } catch (err) {
    if (id !== undefined) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      };
    }
    return null;
  }
}

const GOAL_TOOL_NOTE = ` 另可用 list_goals 查看自己写入的目标、条目、revision、expectedAppGroups 目录和待同步操作；add_goal 写入新目标，append_goal 追加到已有目标，rename_goal/schedule_goal/move_goal/delete_goal 修改、移动或删除自己写入的条目，set_goal_expectation 整体替换自己目标的预期应用组（expectedAppGroupId，≤${GOAL_EXPECTED_APP_GROUP_MAX_LENGTH} 字）与预期网站（expectedDomains，最多 ${GOAL_EXPECTED_MAX_DOMAINS} 个、每个 ≤${GOAL_EXPECTED_DOMAIN_MAX_LENGTH} 字符，省略或空值清空）；add_goal/append_goal 的 items 项也可带这两项。写入动作需新 id、goalId（新增除外）和当前 baseRevision；轮询 goal_status 获取补时请求。`;
const PAIR_TOOL_NOTE = '先用 {"action":"pair"} 核对身份，用 {"action":"targets"} 查看可申请的受限应用与网站。submit/supplement/query 均需 id。';

export const companionTools = [
  { ...baseCompanionTool, description: baseCompanionTool.description + GOAL_TOOL_NOTE },
];

export const adapterTools = structuredClone(companionTools);
adapterTools[0].description = PAIR_TOOL_NOTE + adapterTools[0].description;
adapterTools[0].inputSchema.required = ['action'];
adapterTools[0].inputSchema.properties.action.enum.unshift('pair');

export const instructions =
  `你是外部数字家长（最终决策者），VIGIL 内部是现场私人老师（收集表现证据、评估并执行）。联系心跳由配置的 stdio 适配器自动发送，无需为该流程手动调用 discipline_heartbeat（该动作仅用于离线单项预授权或撤回）。所有申请（应用/网站 submit、退出托盘 request_quit）由你向内部提交：内部评估没问题会直接执行；若内部劝阻会返回孩子现场表现 report 和 canConfirm=true，由你结合 report 决定是否发 {"action":"confirm","id":"原编号","reason":"家长确认"} 让内部立即执行。不确定受限目标先调 targets；规则修改走 rules/propose_rules/approve_rules/dismiss_rules。退出申请可用 quit_requests 查看、approve_quit 确认或 dismiss_quit 拒绝。已开启 emergency 权限时，stdio 适配器会保持事件流并通过 MCP 通知新应急申请（通知带 receivedAt，已收件时直接 approve/deny，不要重复 receive）；headless --heartbeat 同样订阅事件流，原子写入 emergency-state.json（可选 VIGIL_EMERGENCY_HOOK 本地安全唤醒），落盘成功后发送 HTTP 专用机器回执 ack（助手机器已收到，不启动 60 秒计时，不会自动 receive/approve/deny）。只有助手本人确认收到后调用 emergency_decide 传 receive 才开始 60 秒计时，再 approve/deny；未使用事件流时可用 emergency_inbox 查询/轮询。目标预期：list_goals 返回 expectedAppGroups 目录（仅 id 与名称）和 expectationsComplete；写入或修改自己目标的预期用 expectedAppGroupId（最长 ${GOAL_EXPECTED_APP_GROUP_MAX_LENGTH} 字，须为当前应用组）与 expectedDomains（最多 ${GOAL_EXPECTED_MAX_DOMAINS} 个域名、每个最长 ${GOAL_EXPECTED_DOMAIN_MAX_LENGTH} 字符）。add_goal/append_goal 的 items 项可带这两项；修改已有目标用 set_goal_expectation（goalId、baseRevision、新 id，整体替换，省略或空值清空），仅能操作自己写入的目标。若你的运行环境会被重建或按需启动，请把 VIGIL_SERVER_URL、助手名和恢复密钥（VIGIL_COMPANION_PROFILE_KEY）存入平台密钥或持久配置，并设置开机自启和失败自动重启的常驻任务运行 node server/companion-mcp.mjs --heartbeat（可用 vigil-doctor 自检、watchdog.sh 看护并默认 exit 0 防退避）；实例重建后可凭恢复密钥自动恢复心跳与操作，无需本地文件或重新配对。同一 Tailscale 私网内优先直连、不经环境代理；必须走会轮换凭证的代理时用 VIGIL_PROXY_FILE 指向最新代理地址文件。`;
