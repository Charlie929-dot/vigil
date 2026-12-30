import { DEFAULT_BRIDGE_PORT } from './limits.js';
import { it, expect } from 'vitest';
import { evaluateComponentVersion } from './version.mjs';

it('describes an aligned server with an outdated bridge without calling it latest', () => {
  const check = evaluateComponentVersion({
    serverUrl: 'http://127.0.0.1:47820',
    serverVersion: '2.13.0',
    serverProtocolVersion: 3,
    bridgeVersion: '2.1.0',
    bridgeProtocolVersion: 1,
    expectedProtocolVersion: 3,
  });
  expect(check.agentInstruction).toContain(`127.0.0.1:${DEFAULT_BRIDGE_PORT}/status`);
  expect(check.agentInstruction).toContain('VIGIL_BRIDGE_PORT');
  expect(check.status).toBe('bridge_outdated');
  expect(check.summary).not.toContain('最新');
  expect(check.summary).toContain('协议已满足要求');
  expect(check.agentInstruction).not.toMatch(/已是最新|服务端期望/);
});
