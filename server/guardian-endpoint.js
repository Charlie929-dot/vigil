// Shared by the desktop configuration writer and the separate approval service.
export function cloudEndpoint(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[?#\\\s]/.test(value))
    throw new Error('云端审批需填写完整 HTTPS 接口地址，不含查询参数或锚点');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname === '/')
    throw new Error('请填写不含账号与密码的完整云端审批接口地址');
  return url.href;
}

export function validCloudKey(value) {
  return typeof value === 'string' && /^[\x21-\x7e]{1,4096}$/.test(value);
}

export function serveOrigin(value) {
  if (typeof value !== 'string' || !/^https:\/\/(?:[a-z0-9-]+\.)+ts\.net(?::\d+)?\/?$/i.test(value.trim()))
    throw new Error('请输入 Tailscale Serve 的 HTTPS 地址（*.ts.net），不含路径、账号或参数');
  const url = new URL(value.trim());
  if (url.port === '0') throw new Error('Serve 端口无效');
  return url.origin;
}
