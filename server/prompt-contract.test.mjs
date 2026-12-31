import { readFileSync } from 'node:fs';
import {
  ASSISTANT_PROMPT_FRAGMENTS,
  LEGACY_GOAL_ACTIONS,
  RETIRED_ASSISTANT_TOKENS,
  operationCatalog,
} from './assistant-catalog.mjs';
import { discover, HIDDEN_ALIAS_TOOLS, LOCAL_ONLY_TOOLS } from './assistant-discovery.mjs';
import { describe, expect, it } from 'vitest';
import {
  COMPANION_HEARTBEAT_INTERVAL_MS,
  COMPANION_HEARTBEAT_TIMEOUT_MS,
  COMPANION_ONLINE_WINDOW_MS,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_APPS,
  GOAL_EXPECTED_MAX_DOMAINS,
  GOAL_ID_MAX_LENGTH,
  GOAL_ID_MIN_LENGTH,
  GOAL_MAX_ITEMS,
  GUARDIAN_TEMP_MAX_MINUTES,
  GUARDIAN_TEMP_MIN_MINUTES,
} from './limits.js';
import { createCompanions } from './companion.mjs';
import { adapterTools, companionTools, COMPANION_ACTIONS, dispatchLine, instructions } from './mcp-rpc.mjs';
import { ruleFieldSchema, ruleFields } from './rule-changes.js';
import { buildGoalSyncPrompt, companionSetupPrompt, featureIds, featureSummary, goalSyncPrompt, introductions, matchesFeature, ruleCollabPrompt } from '../src/engine/exploration.ts';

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
    expect(operationCatalog.find(t=>t.name==='vigil_create_goal').inputSchema.properties.batch.maxItems).toBe(GOAL_MAX_ITEMS);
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
    const create = operationCatalog.find(t=>t.name==='vigil_create_goal');
    const update = operationCatalog.find(t=>t.name==='vigil_update_goal');
    const fields=create.inputSchema.properties;
    expect(fields.expectedAppGroupId).toBeUndefined();
    expect(update.inputSchema.properties.patch.properties.expectedAppGroupId).toBeUndefined();
    expect(fields.expectedApps.maxItems).toBe(GOAL_EXPECTED_MAX_APPS);
    expect(fields.expectedDomains.maxItems).toBe(GOAL_EXPECTED_MAX_DOMAINS);
    expect(fields.expectedDomains.items.maxLength).toBe(GOAL_EXPECTED_DOMAIN_MAX_LENGTH);
    expect(fields.expectedApps.description).toContain('额外放行');
    expect(fields.expectedDomains.description).toContain('额外放行');
    expect(create.description).toContain('不再支持预期应用组');
    expect(update.description).toContain('不再支持预期应用组');
    expect(adapterTools[0].inputSchema.properties.action.enum).not.toContain('set_goal_expectation');
    for (const token of ['todayGoals','expectedApps','expectedDomains']) {
      expect(goalSyncPrompt).toContain(token);
    }
    expect(goalSyncPrompt).toContain(`${GOAL_EXPECTED_MAX_APPS}`);
    expect(goalSyncPrompt).toContain(`${GOAL_EXPECTED_MAX_DOMAINS}`);
    expect(goalSyncPrompt).toContain(`${GOAL_EXPECTED_DOMAIN_MAX_LENGTH}`);
    expect(goalSyncPrompt).toContain('允许范围');
    expect(goalSyncPrompt).toContain('额外放行');
    expect(goalSyncPrompt).toContain('宵禁');
    expect(goalSyncPrompt).not.toContain('expectedAppGroupId');
    expect(goalSyncPrompt).not.toContain('预期应用组');
    for (const id of featureIds) {
      expect(featureSummary(id).summary).not.toContain('预期应用组');
      expect(introductions[id]).not.toContain('预期应用组');
      expect(featureSummary(id).summary).not.toContain('仅按预期网站校验');
      expect(introductions[id]).not.toContain('仅按预期网站校验');
    }
  });

  it('renders expectation limits from shared constants into bootstrap and MCP instructions', async () => {
    const store = { state: {}, save() {}, clearDisciplinePeer() {} };
    const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
    await service.start();
    let bootstrap;
    try {
      const { prompt } = service.manage({ action: 'invite', name: '助手' });
      bootstrap = prompt;
      expect(prompt).toContain(`最多 ${GOAL_EXPECTED_MAX_APPS} 个`);
      expect(prompt).toContain(`最多 ${GOAL_EXPECTED_MAX_DOMAINS} 个`);
      expect(prompt).toContain(`每个最长 ${GOAL_EXPECTED_DOMAIN_MAX_LENGTH} 字符`);
      expect(prompt).not.toContain('expectedAppGroupId');
      expect(prompt).not.toContain('预期应用组');
    } finally {
      service.stop();
    }
    const reply = await dispatchLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      () => {},
      [{ name: 'vigil_list_goals' }, { name: 'vigil_status' }],
      instructions,
    );
    const mcpInstructions = reply.result.instructions;
    expect(mcpInstructions).toContain(`最多 ${GOAL_EXPECTED_MAX_APPS} 个`);
    expect(mcpInstructions).toContain(`最多 ${GOAL_EXPECTED_MAX_DOMAINS} 个`);
    expect(mcpInstructions).toContain(`每个最长 ${GOAL_EXPECTED_DOMAIN_MAX_LENGTH} 字符`);
    expect(mcpInstructions).not.toContain('expectedAppGroupId');
    expect(mcpInstructions).not.toContain('预期应用组');
    expect(bootstrap).toBeTruthy();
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
      expect(prompt).toContain('todayGoals');
      expect(prompt).not.toMatch(/\b(list_goals|add_goal|set_goal_expectation)\b/);
    } finally {
      service.stop();
    }
  });

  it('renders guardian duration limits, revoke_grant, and rule schema from shared constants', async () => {
    expect(schema.properties.minutes).toMatchObject({
      minimum: GUARDIAN_TEMP_MIN_MINUTES,
      maximum: GUARDIAN_TEMP_MAX_MINUTES,
    });
    expect(documentedText()).toContain(`${GUARDIAN_TEMP_MIN_MINUTES}–${GUARDIAN_TEMP_MAX_MINUTES}`);
    expect(documentedText()).toContain('rules');
    for (const token of ['schema', 'title', 'message', 'revoke_grant', 'ruleScope']) {
      expect(documentedText()).toContain(token);
    }
    expect(Object.keys(ruleFieldSchema).sort()).toEqual([...ruleFields].sort());
    for (const field of ruleFields) expect(ruleFieldSchema[field]).toBeTruthy();
    const store = { state: {}, save() {}, clearDisciplinePeer() {} };
    const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
    await service.start();
    try {
      const { prompt } = service.manage({ action: 'invite', name: '助手' });
      expect(prompt).toContain(`minutes 为 ${GUARDIAN_TEMP_MIN_MINUTES}–${GUARDIAN_TEMP_MAX_MINUTES} 的整数`);
      expect(prompt).toContain('schema');
      expect(prompt).toContain('title');
      expect(prompt).toContain('revoke_grant');
      expect(prompt).toContain('ruleScope');
    } finally {
      service.stop();
    }
    expect(ruleCollabPrompt).toContain('ruleScope');
    for (const id of featureIds) {
      expect(featureSummary(id).summary).not.toContain('每日额外额度');
      expect(introductions[id]).not.toContain('每日额外额度');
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

    expect(introductions.emergency.length).toBeLessThanOrEqual(48);
    expect(introductions.emergency).toContain('应急审批');
    expect(introductions.emergency).toContain('stdio MCP');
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
  it('keeps local scheduling guidance on creation, updates and the shared prompt',()=>{
    const create=operationCatalog.find(t=>t.name==='vigil_create_goal').inputSchema.properties;
    const patch=operationCatalog.find(t=>t.name==='vigil_update_goal').inputSchema.properties.patch.properties;
    for(const fields of [create,patch]){
      expect(fields.plannedDay.description).toContain('同日');
      expect(fields.start.description).toContain('YYYY-MM-DDTHH:mm');
      expect(fields.end.description).toContain('null');
    }
    expect(goalSyncPrompt).toContain('plannedDay');
  });

  it('dynamically enforces catalog/prompt/doc sync, retired tokens, hidden aliases, and browser-safe shared modules', async () => {
    const store = { state: {}, save() {}, clearDisciplinePeer() {} };
    const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
    await service.start();
    let bootstrapPrompt = '';
    try {
      bootstrapPrompt = service.manage({ action: 'invite', name: '助手' }).prompt;
    } finally {
      service.stop();
    }

    const fullDiscovery = discover({
      paired: true,
      scope: 'all',
      desktop: true,
      rules: true,
      ruleScope: 'collab',
      emergency: true,
      attachments: true,
    });
    const mcpInstructions = fullDiscovery.instructions;
    const goalPrompts = [
      buildGoalSyncPrompt({ style: 'balanced' }),
      buildGoalSyncPrompt({ style: 'proactive' }),
      buildGoalSyncPrompt({ style: 'minimal' }),
    ];
    const localGuardianDoc = readFileSync(new URL('../docs/LOCAL_GUARDIAN.md', import.meta.url), 'utf8');
    const docs = [
      { name: 'docs/LOCAL_GUARDIAN.md', text: localGuardianDoc },
      { name: 'docs/external-agent-today-goals.md', text: readFileSync(new URL('../docs/external-agent-today-goals.md', import.meta.url), 'utf8') },
      { name: 'docs/goal-workflow.md', text: readFileSync(new URL('../docs/goal-workflow.md', import.meta.url), 'utf8') },
    ];

    // 1. Dynamically verify all active public goal/attachment tools (operationCatalog non-hidden + LOCAL_ONLY_TOOLS)
    //    appear in instructionsFor, bootstrapPrompt, buildGoalSyncPrompt, and docs/LOCAL_GUARDIAN.md.
    const operationNames = new Set(operationCatalog.map((t) => t.name));
    const publicGoalAndAttachmentTools = [
      ...fullDiscovery.tools.map((t) => t.name).filter((name) => operationNames.has(name)),
      ...LOCAL_ONLY_TOOLS,
    ];
    expect(publicGoalAndAttachmentTools.length).toBeGreaterThanOrEqual(operationCatalog.length + LOCAL_ONLY_TOOLS.size);
    for (const toolName of publicGoalAndAttachmentTools) {
      expect(mcpInstructions, `instructionsFor missing ${toolName}`).toContain(toolName);
      expect(bootstrapPrompt, `bootstrapPrompt missing ${toolName}`).toContain(toolName);
      for (const prompt of goalPrompts) {
        expect(prompt, `buildGoalSyncPrompt missing ${toolName}`).toContain(toolName);
      }
      expect(localGuardianDoc, `docs/LOCAL_GUARDIAN.md missing ${toolName}`).toContain(toolName);
    }

    // Verify shared single-source-of-truth prompt fragments are actually reused across all three prompt surfaces.
    for (const [key, fragment] of Object.entries(ASSISTANT_PROMPT_FRAGMENTS)) {
      expect(mcpInstructions, `instructionsFor missing shared fragment ${key}`).toContain(fragment);
      expect(bootstrapPrompt, `bootstrapPrompt missing shared fragment ${key}`).toContain(fragment);
      for (const prompt of goalPrompts) {
        expect(prompt, `buildGoalSyncPrompt missing shared fragment ${key}`).toContain(fragment);
      }
    }

    // 2. Dynamically verify every retired token is absent from all prompts and core docs (word-boundary regex).
    const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wordRe = (token) => new RegExp(`\\b${escapeRegExp(token)}\\b`);
    const allPrompts = [
      { name: 'bootstrapPrompt', text: bootstrapPrompt },
      { name: 'instructions', text: instructions },
      { name: 'instructionsFor', text: mcpInstructions },
      ...goalPrompts.map((text, idx) => ({ name: `buildGoalSyncPrompt[${idx}]`, text })),
    ];
    const promptForbiddenTokens = [...new Set([...RETIRED_ASSISTANT_TOKENS, ...LEGACY_GOAL_ACTIONS])];
    for (const token of promptForbiddenTokens) {
      const re = wordRe(token);
      for (const target of allPrompts) {
        expect(target.text, `${target.name} contains retired token ${token}`).not.toMatch(re);
      }
    }
    // In core docs, retired tokens must not appear outside explicit deprecation/migration notices.
    const stripDeprecationNotice = (text) =>
      text.replace(/旧(?:的|版)\s*`?[A-Za-z0-9_]+`?\s*(?:已停用|返回\s*`?UNSUPPORTED_ACTION`?)/g, '');
    for (const token of promptForbiddenTokens) {
      const re = wordRe(token);
      for (const doc of docs) {
        expect(stripDeprecationNotice(doc.text), `${doc.name} contains retired token ${token}`).not.toMatch(re);
      }
    }

    // 3. Dynamically verify HIDDEN_ALIAS_TOOLS stay out of discover(fullPeer).tools while remaining in legacy enum.
    const discoveredToolNames = new Set(fullDiscovery.tools.map((t) => t.name));
    const legacyRequestEnum = fullDiscovery.tools.find((t) => t.name === 'vigil_request')?.inputSchema?.properties?.action?.enum ?? [];
    expect(HIDDEN_ALIAS_TOOLS.size).toBeGreaterThan(0);
    for (const hiddenTool of HIDDEN_ALIAS_TOOLS) {
      expect(discoveredToolNames.has(hiddenTool), `hidden alias ${hiddenTool} must not appear in discover().tools`).toBe(false);
      expect(legacyRequestEnum, `hidden alias ${hiddenTool} must stay in vigil_request enum`).toContain(hiddenTool.replace(/^vigil_/, ''));
    }

    // 4. Statically verify browser-shared catalog/discovery modules never import node:* built-ins.
    for (const relPath of ['./assistant-catalog.mjs', './assistant-discovery.mjs']) {
      const source = readFileSync(new URL(relPath, import.meta.url), 'utf8');
      expect(source, `${relPath} must not import node: built-ins`).not.toMatch(/from\s+['"]node:|import\s*\(\s*['"]node:/);
    }

    // 5. Verify all prompt surfaces explicitly instruct rootId/parentId tree lookup (never guess by name),
    //    slimmed todayGoals, lean write/batch receipts, and REVISION_CONFLICT latestSnapshot.
    for (const target of allPrompts) {
      expect(target.text, `${target.name} must mention rootId`).toContain('rootId');
      expect(target.text, `${target.name} must mention parentId`).toContain('parentId');
      expect(target.text, `${target.name} must warn against guessing by name`).toMatch(/不要?按名字猜/);
      expect(target.text, `${target.name} must mention latestSnapshot`).toContain('latestSnapshot');
    }
    const listTool = operationCatalog.find((t) => t.name === 'vigil_list_goals');
    expect(listTool.inputSchema.properties).toHaveProperty('rootId');
    expect(listTool.inputSchema.properties).toHaveProperty('summary');
    expect(listTool.inputSchema.properties).toHaveProperty('fields');
    expect(listTool.description).toContain('rootId');
    expect(listTool.description).toContain('parentId');
    expect(listTool.description).toContain('不要按名字猜');
  });
});
