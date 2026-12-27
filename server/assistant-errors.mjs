export function defaultErrorCode(statusCode) {
  switch (statusCode) {
    case 400: return 'INVALID_ARGUMENT';
    case 401: return 'UNAUTHORIZED';
    case 403: return 'FORBIDDEN';
    case 404: return 'NOT_FOUND';
    case 409: return 'CONFLICT';
    case 413: return 'PAYLOAD_TOO_LARGE';
    case 429: return 'RATE_LIMITED';
    case 503: return 'SERVICE_UNAVAILABLE';
    default: return 'REQUEST_FAILED';
  }
}

export function assistantError(statusCode, code, message, extra = {}) {
  const details = {
    code: code || defaultErrorCode(statusCode),
    message,
    retryable: typeof extra.retryable === 'boolean' ? extra.retryable : (statusCode === 429 || statusCode === 503),
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && k !== 'retryable') details[k] = v;
  }
  return Object.assign(new Error(message), { statusCode, details });
}

export function formatAssistantError(err) {
  if (!err || typeof err !== 'object') {
    return { error: String(err || '请求失败') };
  }
  const message = err instanceof Error ? err.message : String(err.message || '请求失败');
  if (err.details && typeof err.details === 'object') {
    return { error: message, details: err.details };
  }
  return { error: message };
}
