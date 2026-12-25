import { describe, expect, it } from 'vitest';
import {
  COMPANION_HEARTBEAT_INTERVAL_MS,
  COMPANION_HEARTBEAT_TIMEOUT_MS,
  COMPANION_ONLINE_WINDOW_MS,
  GOAL_ID_MAX_LENGTH,
  GOAL_ID_MIN_LENGTH,
  GOAL_MAX_DEPTH,
  GOAL_MAX_ITEMS,
  GOAL_MAX_ITEMS_BYTES,
} from './limits.js';
import { createCompanions } from './companion.mjs';
import { adapterTools, companionTools, COMPANION_ACTIONS, instructions } from './mcp-rpc.mjs';
import { goalSyncPrompt, introductions } from '../src/engine/exploration.ts';

const tool = companionTools[0];
const schema = tool.inputSchema;

function documentedText() {
  const props = Object.entries(schema.properties)
    .filter(([name]) => name !== 'action')
    .map(([name, value]) => `${name}: ${value.description ?? ''}`)
    .join('\n');
  return `${tool.description}\n${instructions}\n${props}`;
}

describe('companion prompt and schema contract', () => {
  it('keeps the action enum and shared action list in sync', () => {
    expect(schema.properties.action.enum).toEqual(COMPANION_ACTIONS);
    expect(new Set(COMPANION_ACTIONS).size).toBe(COMPANION_ACTIONS.length);
  });

  it('documents every action in the tool description, instructions, or field descriptions', () => {
    const text = documentedText();
    const undocumented = COMPANION_ACTIONS.filter((action) => !text.includes(action));
    expect(undocumented).toEqual([]);
  });

  it('renders goal limits from shared constants into schema and prompts', () => {
    expect(schema.properties.items.maxItems).toBe(GOAL_MAX_ITEMS);
    expect(schema.properties.items.description).toContain(
      `${GOAL_MAX_ITEMS} 项、${GOAL_MAX_DEPTH} 层、${GOAL_MAX_ITEMS_BYTES / 1024} KiB`,
    );
    expect(goalSyncPrompt).toContain(
      `${GOAL_MAX_ITEMS} 项、${GOAL_MAX_DEPTH} 层、${GOAL_MAX_ITEMS_BYTES / 1024} KiB`,
    );
    expect(goalSyncPrompt).toContain(`${GOAL_ID_MIN_LENGTH}–${GOAL_ID_MAX_LENGTH} 位`);
    expect(schema.properties.id.pattern).toBe(`^[a-zA-Z0-9_-]{${GOAL_ID_MIN_LENGTH},${GOAL_ID_MAX_LENGTH}}$`);
  });

  it('keeps adapter tools additive and mentions key recovery actions in instructions', () => {
    const adapter = adapterTools[0];
    expect(adapter.inputSchema.properties.action.enum).toContain('pair');
    for (const action of COMPANION_ACTIONS) {
      expect(adapter.inputSchema.properties.action.enum).toContain(action);
    }
    for (const action of ['emergency_inbox', 'emergency_decide', 'approve_quit', 'dismiss_rules']) {
      expect(instructions).toContain(action);
    }
  });

  it('documents emergency push notifications for the stdio adapter', () => {
    expect(instructions).toContain('MCP 通知');
    expect(instructions).toContain('stdio 适配器');
    expect(tool.description).toContain('MCP 通知');
    expect(schema.properties.requestId.description).toContain('通知');
    expect(schema.properties.decision.description).toContain('receivedAt');
    expect(introductions.emergency).toContain('应急审批');
    expect(introductions.emergency).toContain('stdio MCP');
  });

  it('renders heartbeat cadence and online window from shared constants into the invite prompt', async () => {
    expect(COMPANION_HEARTBEAT_INTERVAL_MS).toBe(5_000);
    expect(COMPANION_HEARTBEAT_TIMEOUT_MS).toBe(4_000);
    expect(COMPANION_HEARTBEAT_TIMEOUT_MS).toBeLessThan(COMPANION_HEARTBEAT_INTERVAL_MS);
    expect(COMPANION_ONLINE_WINDOW_MS).toBe(30_000);
    expect(COMPANION_ONLINE_WINDOW_MS).toBeGreaterThanOrEqual(COMPANION_HEARTBEAT_INTERVAL_MS * 3);
    const store = { state: {}, save() {}, clearDisciplinePeer() {} };
    const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
    await service.start();
    try {
      const { prompt } = service.manage({ action: 'invite', name: '助手' });
      expect(prompt).toContain(`每 ${COMPANION_HEARTBEAT_INTERVAL_MS / 1000} 秒`);
      expect(prompt).toContain(`约 ${COMPANION_ONLINE_WINDOW_MS / 1000} 秒无认证通信`);
      expect(prompt).toContain('--heartbeat');
      expect(prompt).toContain('常驻任务');
      expect(prompt).toContain('定时任务');
      expect(prompt).toContain('恢复密钥');
      expect(prompt).toContain('VIGIL_PROXY_FILE');
      expect(instructions).toContain('--heartbeat');
      expect(instructions).toContain('恢复密钥');
      expect(instructions).toContain('VIGIL_PROXY_FILE');
    } finally {
      service.stop();
    }
  });
});
