import { VIGIL_PROTOCOL_VERSION, VIGIL_VERSION } from './version.mjs';

export const companionTools = [
  {
    name: 'vigil_request',
    description: '查询可申请的受限目标（targets），或申请单个受限应用（app）/受限网站（domain）临时放行、补充理由、查询进度。新申请使用唯一编号，补充和查询沿用原编号。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['targets', 'submit', 'supplement', 'query'] },
        id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{4,80}$' },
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

export const adapterTools = structuredClone(companionTools);
const tool = adapterTools[0];
tool.description = '先用 {"action":"pair"} 核对身份，用 {"action":"targets"} 查看可申请的受限应用与网站。submit/supplement/query 均需 id。' + tool.description;
tool.inputSchema.required = ['action'];
tool.inputSchema.properties.action.enum.unshift('pair');
export const instructions =
  '仅按用户请求使用 vigil_request。配对中展示核对码，确认后重试。不确定受限目标时先调用 targets（浏览器进程不可申请，受限网站请传 domain）。断线或 pending 用原编号 query，禁止转发聊天历史或截图。';
