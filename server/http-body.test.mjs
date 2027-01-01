import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { readCompanionBody } from './http-body.mjs';

const req = (text) => Readable.from([Buffer.from(text)]);

describe('readCompanionBody limits and contract', () => {
  it('rejects malformed JSON with 400 and Chinese message', async () => {
    await expect(readCompanionBody(req('{bad'))).rejects.toMatchObject({
      statusCode: 400,
      message: '请求 JSON 无法解析',
    });
  });

  it('rejects deprecated goal_versions and v1 goal actions over 8 KiB while allowing known v2 actions up to 72 KiB', async () => {
    const goalVersions = (size) => JSON.stringify({ action: 'goal_versions', rows: [], pad: 'x'.repeat(size) });
    await expect(readCompanionBody(req(goalVersions(9000)), 'http'))
      .rejects.toMatchObject({ statusCode: 413 });
    await expect(readCompanionBody(req(goalVersions(9000)), 'pair'))
      .rejects.toMatchObject({ statusCode: 413 });

    const mcpGoal = JSON.stringify({
      method: 'tools/call',
      params: { name: 'vigil_request', arguments: { action: 'goal_versions', rows: [], pad: 'x'.repeat(9000) } },
    });
    await expect(readCompanionBody(req(mcpGoal), 'mcp'))
      .rejects.toMatchObject({ statusCode: 413 });

    const smallOther = JSON.stringify({ action: 'rename_goal', pad: 'x'.repeat(9000) });
    await expect(readCompanionBody(req(smallOther), 'http'))
      .rejects.toMatchObject({ statusCode: 413 });
    await expect(readCompanionBody(req(JSON.stringify({ action: 'rename_goal', name: 'ok' })), 'http'))
      .resolves.toMatchObject({ action: 'rename_goal' });

    const add = JSON.stringify({ action: 'add_goal', id: 'big1', items: [{ name: 'a'.repeat(9000) }] });
    await expect(readCompanionBody(req(add), 'http')).rejects.toMatchObject({ statusCode: 413 });
    expect((await readCompanionBody(req(add.replace('add_goal', 'vigil_create_goal')), 'http')).action)
      .toBe('vigil_create_goal');

    const tooBigV2 = JSON.stringify({ action: 'vigil_create_goal', id: 'big2', items: [{ name: 'a'.repeat(73 * 1024) }] });
    await expect(readCompanionBody(req(tooBigV2), 'http')).rejects.toMatchObject({ statusCode: 413 });

    const mcpAdd = JSON.stringify({
      method: 'tools/call',
      params: { name: 'vigil_request', arguments: { action: 'add_goal', id: 'mcp1', items: [{ name: 'a'.repeat(9000) }] } },
    });
    await expect(readCompanionBody(req(mcpAdd), 'mcp')).rejects.toMatchObject({ statusCode: 413 });
    expect((await readCompanionBody(req(mcpAdd.replace('vigil_request', 'vigil_create_goal')), 'mcp')).params.name)
      .toBe('vigil_create_goal');

    const mcpNotToolCall = JSON.stringify({
      method: 'other',
      params: { name: 'vigil_create_goal', arguments: { items: [{ name: 'a'.repeat(9000) }] } },
    });
    await expect(readCompanionBody(req(mcpNotToolCall), 'mcp')).rejects.toMatchObject({ statusCode: 413 });
  });
});
