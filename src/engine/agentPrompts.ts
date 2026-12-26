import { GUARDIAN_TEMP_MAX_MINUTES, GUARDIAN_TEMP_MIN_MINUTES } from '../../server/limits.js';

const MAX_PROMPT_FIELD_LENGTH = 200;

/** Keep user/internal text from injecting control characters or unbounded instructions into agent prompts. */
export function sanitizePromptField(raw: unknown, maxLength = MAX_PROMPT_FIELD_LENGTH): string {
  return String(raw ?? '')
    .replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function newRequestId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  return `req-${randomUuid ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}`;
}

export function buildQuitPromptForAgent(opts?: {
  reason?: string;
  contextLabel?: string;
  requestId?: string;
}): string {
  const reason = sanitizePromptField(opts?.reason) || '测试结束，需要退出托盘';
  const safeReason = JSON.stringify(reason);
  const contextLabel = sanitizePromptField(opts?.contextLabel);
  const ctx = contextLabel ? `（当前状态：${contextLabel}）` : '';
  if (opts?.requestId) {
    return (
      `我申请退出 VIGIL 桌面托盘${ctx}，但内部给出了劝阻意见。` +
      `请用 VIGIL 的 vigil_request 调用 {"action":"quit_requests"} 核对申请 ${opts.requestId} 的现场表现报告 report；` +
      `若你判断可以退出，请调用 {"action":"confirm","id":${JSON.stringify(opts.requestId)},"reason":"家长确认退出"} 签发 quit1 退出令，` +
      `若不同意请调用 {"action":"dismiss_quit","id":${JSON.stringify(opts.requestId)},"reason":"说明原因"}。请告诉我处理结果。`
    );
  }
  return (
    `请帮我向 VIGIL 申请退出桌面托盘${ctx}，理由：${reason}。` +
    `请用 VIGIL 的 vigil_request 调用 {"action":"request_quit","reason":${safeReason}}（无需填进程名）。` +
    `如果内部直接批准就会签发 quit1 退出令；如果内部给出劝阻意见并返回我的表现报告 report 与 canConfirm=true，` +
    `请你核对表现后决定是否调用 {"action":"confirm","id":"返回的申请编号","reason":"家长确认退出"} 放行。请告诉我结果。`
  );
}

export function buildAccessPromptForAgent(opts: {
  kind: 'app' | 'domain';
  target: string;
  minutes?: number;
  reason?: string;
}): string {
  const mins = Math.max(GUARDIAN_TEMP_MIN_MINUTES, Math.min(GUARDIAN_TEMP_MAX_MINUTES, Math.round(opts.minutes || 15)));
  const reason = sanitizePromptField(opts.reason) || '需要临时处理事项';
  const target = sanitizePromptField(opts.target);
  const reqId = newRequestId();
  const targetField =
    opts.kind === 'domain'
      ? `"domain":${JSON.stringify(target)}`
      : `"app":${JSON.stringify(target)}`;
  const targetDesc = opts.kind === 'domain' ? `网站 ${target}` : `应用 ${target}`;
  return (
    `请帮我向 VIGIL 申请临时使用 ${targetDesc} ${mins} 分钟，理由：${reason}。` +
    `请用 VIGIL 的 vigil_request 调用 {"action":"submit","id":${JSON.stringify(reqId)},${targetField},"minutes":${mins},"reason":${JSON.stringify(reason)}}。` +
    `若内部评估没问题会直接放行；若内部给出劝阻意见并返回我的表现报告 report 与 canConfirm=true，` +
    `请你结合表现决定是否调用 {"action":"confirm","id":${JSON.stringify(reqId)},"reason":"家长确认放行"} 放行。请告诉我结果。`
  );
}

export function buildConfirmPromptForAgent(opts: {
  id: string;
  targetLabel: string;
  teacherReason?: string;
  minutes?: number;
}): string {
  const targetLabel = sanitizePromptField(opts.targetLabel);
  const teacherReason = sanitizePromptField(opts.teacherReason);
  const teacherNote = teacherReason ? `，内部意见：「${teacherReason}」` : '';
  const minsPart = opts.minutes ? `,"minutes":${Math.max(GUARDIAN_TEMP_MIN_MINUTES, Math.min(GUARDIAN_TEMP_MAX_MINUTES, Math.round(opts.minutes)))}` : '';
  return (
    `我向 VIGIL 申请使用 ${targetLabel}（编号 ${opts.id}）未直接通过${teacherNote}。` +
    `请用 VIGIL 的 vigil_request 先调用 {"action":"query","id":${JSON.stringify(opts.id)}} 查看我的现场表现报告 report；` +
    `若你判断可以放行，请调用 {"action":"confirm","id":${JSON.stringify(opts.id)}${minsPart},"reason":"家长确认放行"} 让我继续使用，否则直接告诉我原因。`
  );
}

export function buildProtectedActionPromptForAgent(opts: {
  actionLabel: string;
  reason?: string;
}): string {
  const actionLabel = sanitizePromptField(opts.actionLabel);
  const reason = sanitizePromptField(opts.reason) || `需要执行「${actionLabel}」`;
  return (
    `我需要在 VIGIL 中执行受保护操作「${actionLabel}」，理由：${reason}。` +
    `该操作需要你签发一张短时效退出令（quit1）。请用 VIGIL 的 vigil_request 调用 {"action":"request_quit","reason":${JSON.stringify(reason)}}；` +
    `若内部劝阻并返回表现报告 report 与 canConfirm=true，请你核对后决定是否调用 {"action":"confirm","id":"返回的申请编号","reason":"家长确认"} 签发。请告诉我结果。`
  );
}
