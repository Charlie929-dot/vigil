export function serveOrigin(value) {
  if (typeof value !== 'string' || !/^https:\/\/(?:[a-z0-9-]+\.)+ts\.net(?::\d+)?\/?$/i.test(value.trim()))
    throw new Error('请输入 Tailscale Serve 的 HTTPS 地址（*.ts.net），不含路径、账号或参数');
  const url = new URL(value.trim());
  if (url.port === '0') throw new Error('Serve 端口无效');
  return url.origin;
}
