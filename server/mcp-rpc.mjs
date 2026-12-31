import { VIGIL_PROTOCOL_VERSION, VIGIL_VERSION } from './version.mjs';
import { ASSISTANT_PROMPT_FRAGMENTS } from './assistant-catalog.mjs';
export { adapterTools, companionTools, COMPANION_ACTIONS } from './assistant-catalog.mjs';
import { dispatchOperation } from './assistant-dispatch.mjs';
import {
  GUARDIAN_TEMP_MAX_MINUTES,
  GUARDIAN_TEMP_MIN_MINUTES,
} from './limits.js';

const serverInfo = {name:'vigil-digital-parent-mcp',version:VIGIL_VERSION,vigilProtocolVersion:VIGIL_PROTOCOL_VERSION};
const supportedVersions = ['2026-07-28'];
export function toolNotice(id, kind) {
  const _meta = {'io.modelcontextprotocol/subscriptionId':id};
  if (kind === 'end') return {jsonrpc:'2.0',id,result:{resultType:'complete',_meta}};
  if (kind === 'ack') return {jsonrpc:'2.0',method:'notifications/subscriptions/acknowledged',
    params:{_meta,notifications:{toolsListChanged:true}}};
  if (kind === 'change') return {jsonrpc:'2.0',method:'notifications/tools/list_changed',params:{_meta}};
  throw Error('Unknown subscription notification');
}

export function instructionsFor(tools, base = instructions) {
  let text = base;
  if (tools.length === 1 && tools[0].name === 'vigil_request' &&
      tools[0].inputSchema?.properties?.action?.enum?.length === 1) {
    return '请使用 vigil_request 的 pair 核对身份，等待本机确认后刷新工具列表。';
  }
  if (tools.some(t=>t.name==='vigil_list_goals')) {
    const hasAttachments = tools.some(t => t.name === 'vigil_attachment_list' || t.name === 'vigil_attachment_fetch');
    const attachmentStep = hasAttachments ? `2) ${ASSISTANT_PROMPT_FRAGMENTS.attachmentGuidance}3) ` : '2) ';
    text += ` 已授权全部目标：查树或子树务必按 rootId / parentId 调 vigil_list_goals（支持 summary 与 fields 过滤），不要按名字猜；新增用 vigil_create_goal（可带 note），移动/删除/恢复用 vigil_move_goal / vigil_delete_goal / vigil_restore_goal，复盘用 vigil_focus_history；写操作与 batch 回执仅返回改动结果，不附带全量 todayGoals。${ASSISTANT_PROMPT_FRAGMENTS.unifiedNoteGuidance}${ASSISTANT_PROMPT_FRAGMENTS.offlineAndSyncGuidance}协作规范：1) 遵循 todayGoals.playbook / vigil_status.goalPlaybook 中的风格与自定义习惯；${attachmentStep}删除/放弃目标、改动明确约定的时段或大幅重排计划前先问用户确认。${ASSISTANT_PROMPT_FRAGMENTS.goalExpectationGuidance}`;
  }
  if (tools.some(t=>t.name==='vigil_status'))
    text += ' 优先使用语义化工具（如 vigil_status、vigil_submit、vigil_rules），旧版 vigil_request 仍保持兼容。';
  return text;
}

export async function dispatchLine(line, toolExecutor, tools, instructions, listChanged = false, subscribe, options = {}) {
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
  const meta = params?._meta;
  const version = meta?.['io.modelcontextprotocol/protocolVersion'];
  if (version !== undefined && !supportedVersions.includes(version)) {
    return {jsonrpc:'2.0',id,error:{code:-32022,message:'Unsupported protocol version',data:{supported:supportedVersions}}};
  }
  if (version) {
    const info = meta['io.modelcontextprotocol/clientInfo'];
    const caps = meta['io.modelcontextprotocol/clientCapabilities'];
    if (!info || typeof info.name !== 'string' || typeof info.version !== 'string' || !caps || typeof caps !== 'object' || Array.isArray(caps))
      return {jsonrpc:'2.0',id,error:{code:-32602,message:'Invalid client metadata'}};
  }
  const complete = version ? {resultType:'complete',_meta:{'io.modelcontextprotocol/serverInfo':serverInfo}} : {};
  if (!options?.prebuiltInstructions) {
    instructions = instructionsFor(tools, instructions);
  }
  if (method === 'server/discover') {
    return {jsonrpc:'2.0',id,result:{resultType:'complete',supportedVersions,capabilities:{tools:subscribe ? {listChanged:true} : {}},
      _meta:{'io.modelcontextprotocol/serverInfo':serverInfo},instructions,ttlMs:0,cacheScope:'private'}};
  }

  try {
    if (method === 'subscriptions/listen' && subscribe) {
      if (!version || req.jsonrpc !== '2.0' ||
          !(Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 128)) ||
          params?.notifications?.toolsListChanged !== true) {
        return {jsonrpc:'2.0',id:id ?? null,error:{code:-32602,message:'Expected a modern toolsListChanged subscription'}};
      }
      await subscribe(id);
      return null;
    }

    if (method === 'ping') {
      return id !== undefined ? { jsonrpc: '2.0', id, result: complete } : null;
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
          capabilities: { tools: listChanged ? {listChanged:true} : {}, logging: {} },
          serverInfo,
          instructions: instructions,
        },
      };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { ...complete, tools } };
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
        const result = await dispatchOperation(toolExecutor, tools, params.name, params.arguments ?? {});
        return {
          jsonrpc: '2.0',
          id,
          result: {
            ...complete,
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        };
      } catch (toolErr) {
        const message = toolErr instanceof Error ? toolErr.message : String(toolErr);
        const text = toolErr?.details && typeof toolErr.details === 'object' && !message.trim().startsWith('{')
          ? `${message}\n${JSON.stringify(toolErr.details)}`
          : message;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            ...complete,
            isError: true,
            content: [
              {
                type: 'text',
                text,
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

export const instructions =
  `你是外部数字家长（最终决策者），VIGIL 内部是现场执行器。${ASSISTANT_PROMPT_FRAGMENTS.lowCallGuidance}临时放行（submit，${GUARDIAN_TEMP_MIN_MINUTES}–${GUARDIAN_TEMP_MAX_MINUTES} 分钟、无每日累计上限）验证后直接签发，提前收回用 revoke_grant；本机申请经 query 查看 report 且 canConfirm=true 后由 confirm 放行。规则变更经 rules/propose_rules/approve_rules/dismiss_rules（字段以 rules 返回 schema 为准；ruleScope="auto" 直接重签生效，"collab" 需另一方确认）。退出申请用 request_quit/quit_requests/approve_quit/dismiss_quit。联系心跳由 stdio 适配器自动发送，勿为保活手动调 discipline_heartbeat。开启 emergency 权限后，stdio 适配器经 MCP 通知推送新申请，--heartbeat 写入 emergency-state.json（可选 VIGIL_EMERGENCY_HOOK）并自动发 HTTP 机器回执 ack（助手机器已收到，不启动 60 秒计时）；能判断时直接 emergency_decide 传 approve/deny，需观察期才先传 receive 启动 60 秒计时（已收件勿重复 receive），无事件流时查 emergency_inbox。${ASSISTANT_PROMPT_FRAGMENTS.todayGoalsNote}易重建环境请持久化 VIGIL_SERVER_URL、助手名与恢复密钥（VIGIL_COMPANION_PROFILE_KEY）并常驻运行 node server/companion-mcp.mjs --heartbeat（vigil-doctor 自检、watchdog.sh 看护）；Tailscale 私网优先直连，轮换代理用 VIGIL_PROXY_FILE。`;
