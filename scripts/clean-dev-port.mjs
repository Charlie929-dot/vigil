import { cleanupDevPort, preferredDevPort } from './dev-port.mjs';

const port = preferredDevPort();
const { skipped } = await cleanupDevPort({ port });
for (const { pid, command } of skipped) {
  console.warn(
    `[dev] 端口 ${port} 被非 Vite 进程占用 (PID ${pid}${command ? `: ${command}` : ''})，` +
      '将自动探测下一个空闲端口。',
  );
}
