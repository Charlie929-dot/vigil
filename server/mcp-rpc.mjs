import { VIGIL_PROTOCOL_VERSION, VIGIL_VERSION } from './version.mjs';

export const companionTools = [
  {
    name: 'vigil_request',
    description: '外部数字家长（最终决策者）与 VIGIL 内部私人老师（现场收集表现并执行）的统一协作工具。支持：1) 受限应用/网站临时放行（submit + app/domain + minutes + reason，不确定目标先查 targets）；2) 退出 VIGIL 托盘（request_quit + reason，无需进程名）；3) 若内部评估没问题会直接执行，若内部给出劝阻意见会返回孩子现场表现 report 与 canConfirm=true，由你判断是否调用 confirm（传原 id，可选 minutes/reason）强制执行；4) 规则协作（rules / propose_rules / approve_rules / dismiss_rules）；5) 查询/补充（query / supplement / quit_requests / dismiss_quit）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['add_goal', 'rename_goal', 'rules', 'propose_rules', 'approve_rules', 'dismiss_rules', 'targets', 'submit', 'supplement', 'query', 'request_quit', 'confirm', 'quit_requests', 'approve_quit', 'dismiss_quit'] },
        name: { type: 'string', minLength: 1, maxLength: 500, description: '今日小目标名称。add_goal 新增，rename_goal 修改自己添加的目标。每次操作提供新的 id，重试使用相同 id。' },
        items: { type: 'array', minItems: 1, maxItems: 300, items: { anyOf: [{ type: 'string' }, { type: 'object', required: ['name'] }] },
          description: 'add_goal 用 items 代替 name。每项为名称或 {name,children?,note?,ordered?,start?,end?,repeat?,remind?}。children 同格式。时间 YYYY-MM-DDTHH:mm 本机时间，end 同日。repeat 可选 daily/weekly/monthly/yearly/lunar，remind 为提前分钟数或数组。共 300 项、32 层、64 KiB 以内。按顺序返回顶层 goalIds，用户逐棵确认。' },
        goalId: { type: 'string', description: '仅 rename_goal 传入，使用 add_goal 回执中的 goalId。accepted 表示已接收，可能仍需用户确认。' },
        id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{4,80}$' },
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
  },
];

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

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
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

companionTools[0].description += ' 另可用 add_goal（id、name 或 items）写入今日目标，排期需用户确认，保存回执 goalId 后用 rename_goal（新 id、goalId、name）更名。';
export const adapterTools = structuredClone(companionTools);
const tool = adapterTools[0];
tool.description = '先用 {"action":"pair"} 核对身份，用 {"action":"targets"} 查看可申请的受限应用与网站。submit/supplement/query 均需 id。' + tool.description;
tool.inputSchema.required = ['action'];
tool.inputSchema.properties.action.enum.unshift('pair');
export const instructions =
  '你是外部数字家长（最终决策者），VIGIL 内部是现场私人老师（收集表现证据、评估并执行）。所有申请（应用/网站 submit、退出托盘 request_quit）由你向内部提交：内部评估没问题会直接执行；若内部劝阻会返回孩子现场表现 report 和 canConfirm=true，由你结合 report 决定是否发 {"action":"confirm","id":"原编号","reason":"家长确认"} 让内部立即执行。不确定受限目标先调 targets；规则修改走 rules/propose_rules/approve_rules。';
