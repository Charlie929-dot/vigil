import { describe, expect, it } from 'vitest';
import {
  COMPANION_HEARTBEAT_INTERVAL_MS,
  COMPANION_HEARTBEAT_TIMEOUT_MS,
  COMPANION_ONLINE_WINDOW_MS,
  GOAL_EXPECTED_APP_GROUP_MAX_LENGTH,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_DOMAINS,
  GOAL_ID_MAX_LENGTH,
  GOAL_ID_MIN_LENGTH,
  GOAL_MAX_DEPTH,
  GOAL_MAX_ITEMS,
  GOAL_MAX_ITEMS_BYTES,
} from './limits.js';
import { createCompanions } from './companion.mjs';
import { adapterTools, companionTools, COMPANION_ACTIONS, instructions } from './mcp-rpc.mjs';
import { companionSetupPrompt, goalSyncPrompt, introductions, matchesFeature } from '../src/engine/exploration.ts';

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

  it('documents goal expectation actions, fields and limits from shared constants', () => {
    for (const token of ['set_goal_expectation', 'expectedAppGroupId', 'expectedDomains']) {
      expect(documentedText()).toContain(token);
    }
    expect(schema.properties.expectedAppGroupId.maxLength).toBe(GOAL_EXPECTED_APP_GROUP_MAX_LENGTH);
    expect(schema.properties.expectedDomains.maxItems).toBe(GOAL_EXPECTED_MAX_DOMAINS);
    expect(schema.properties.expectedDomains.items.maxLength).toBe(GOAL_EXPECTED_DOMAIN_MAX_LENGTH);
    expect(schema.properties.items.description).toContain('expectedAppGroupId');
    expect(schema.properties.items.description).toContain('expectedDomains');
    expect(schema.properties.items.description).toContain(`${GOAL_EXPECTED_MAX_DOMAINS}`);
    expect(schema.properties.items.description).toContain(`${GOAL_EXPECTED_DOMAIN_MAX_LENGTH}`);
    expect(companionTools[0].description).toContain('set_goal_expectation');
    expect(instructions).toContain('set_goal_expectation');
    expect(adapterTools[0].inputSchema.properties.action.enum).toContain('set_goal_expectation');
    expect(adapterTools[0].inputSchema.properties.expectedAppGroupId).toEqual(schema.properties.expectedAppGroupId);
    expect(adapterTools[0].inputSchema.properties.expectedDomains).toEqual(schema.properties.expectedDomains);
    for (const token of ['set_goal_expectation', 'expectedAppGroupId', 'expectedDomains', 'expectedAppGroups', 'expectationsComplete']) {
      expect(goalSyncPrompt).toContain(token);
    }
    expect(goalSyncPrompt).toContain(`${GOAL_EXPECTED_MAX_DOMAINS}`);
    expect(goalSyncPrompt).toContain(`${GOAL_EXPECTED_APP_GROUP_MAX_LENGTH}`);
    expect(goalSyncPrompt).toContain(`${GOAL_EXPECTED_DOMAIN_MAX_LENGTH}`);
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
      expect(prompt).toContain('set_goal_expectation');
      expect(prompt).toContain('expectedAppGroupId');
      expect(prompt).toContain('expectedDomains');
      expect(prompt).toContain(`${GOAL_EXPECTED_APP_GROUP_MAX_LENGTH}`);
      expect(prompt).toContain(`${GOAL_EXPECTED_MAX_DOMAINS}`);
      expect(prompt).toContain(`${GOAL_EXPECTED_DOMAIN_MAX_LENGTH}`);
    } finally {
      service.stop();
    }
  });

  it('keeps emergency_ack out of MCP/LLM tool enums and documents watchdog, doctor, and two-stage ack vs receive', async () => {
    expect(COMPANION_ACTIONS).not.toContain('emergency_ack');
    expect(schema.properties.action.enum).not.toContain('emergency_ack');
    expect(adapterTools[0].inputSchema.properties.action.enum).not.toContain('emergency_ack');

    expect(schema.properties.decision.description).toContain('ack');
    expect(schema.properties.decision.description).toContain('助手机器已收到');
    expect(schema.properties.decision.description).toContain('不启动');
    expect(schema.properties.decision.description).toContain('receive');
    expect(schema.properties.decision.description).toContain('60 秒');

    expect(instructions).toContain('--heartbeat');
    expect(instructions).toContain('emergency-state.json');
    expect(instructions).toContain('ack');
    expect(instructions).toContain('助手机器已收到');
    expect(instructions).toContain('receive');
    expect(instructions).toContain('60 秒');

    expect(companionSetupPrompt).toContain('vigil-doctor');
    expect(companionSetupPrompt).toContain('watchdog.sh');
    expect(companionSetupPrompt).toContain('emergency-state.json');
    expect(companionSetupPrompt).toContain('VIGIL_EMERGENCY_HOOK');
    expect(companionSetupPrompt).toContain('ack');
    expect(companionSetupPrompt).toContain('receive');

    expect(introductions.emergency).toContain('vigil-doctor');
    expect(introductions.emergency).toContain('watchdog.sh');
    expect(introductions.emergency).toContain('emergency-state.json');
    expect(introductions.emergency).toContain('VIGIL_EMERGENCY_HOOK');
    expect(introductions.emergency).toContain('ack');
    expect(introductions.emergency).toContain('receive');

    for (const kw of ['看门狗', '换代', 'doctor', '自检', '心跳', '离线', 'ack']) {
      expect(matchesFeature('companion', kw) || matchesFeature('emergency', kw), `missing search keyword: ${kw}`).toBe(true);
    }

    const store = { state: {}, save() {}, clearDisciplinePeer() {} };
    const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
    await service.start();
    try {
      const { prompt } = service.manage({ action: 'invite', name: '助手' });
      expect(prompt).toContain('vigil-doctor');
      expect(prompt).toContain('watchdog.sh');
      expect(prompt).toContain('emergency-state.json');
      expect(prompt).toContain('VIGIL_EMERGENCY_HOOK');
      expect(prompt).toContain('exit 0');
      expect(prompt).toContain('ack');
      expect(prompt).toContain('助手机器已收到');
      expect(prompt).toContain('receive');
      expect(prompt).toContain('60 秒');
    } finally {
      service.stop();
    }
  });
});
