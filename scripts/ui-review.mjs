import { createServer } from 'vite';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';

const server = await createServer();
try {
  await server.listen();
  server.printUrls();
  const { port } = server.httpServer.address();
  for (const name of ['exploration', 'guardian', 'goal-workflow']) {
    console.log('Running smoke:' + name);
    const { stdout } = await promisify(execFile)(process.execPath,
      [process.env.npm_execpath, 'run', 'smoke:' + name],
      { timeout: 300000, env: { ...process.env, VIGIL_DEV_PORT: String(port) } });
    console.log(stdout);
  }
} finally {
  await server.close();
}
