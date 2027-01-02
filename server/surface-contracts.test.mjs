import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as limits from './limits.js';
import {
  ASSISTANT_ACTIONS,
  ASSISTANT_PROMPT_FRAGMENTS,
  COMPANION_ACTIONS,
  RETIRED_ASSISTANT_TOKENS,
  aliases,
  operationCatalog,
} from './assistant-catalog.mjs';
import { LOCAL_ONLY_TOOLS, discover } from './assistant-discovery.mjs';
import { dispatchOperation } from './assistant-dispatch.mjs';
import { OFFLINE_WRITE_ACTIONS } from './assistant-requests.mjs';
import { ADAPTER_FILES } from './companion-upgrade.mjs';
import { createCompanions } from './companion.mjs';
import { VIGIL_PROTOCOL_VERSION } from './version.mjs';
import { buildAccessPromptForAgent, buildQuitPromptForAgent } from '../src/engine/agentPrompts.ts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = (rel) => fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');

/**
 * Closed-world classification table for every export in server/limits.js.
 * Categories:
 *   - 'prompt_and_schema': exposed to external assistants/users (prompts, MCP schemas, UI copy)
 *   - 'cross_layer': shared protocol/port/credential boundary across server, desktop, extension
 *   - 'internal': server/relay/queue DoS or lifecycle guardrail (not exposed in prompts)
 *
 * Adding or removing ANY export in server/limits.js without classifying it here fails CI immediately.
 */
const LIMIT_REGISTRY = {
  // Internal HTTP / relay / chat / device DoS & lifecycle guardrails
  MAX_HTTP_CONNECTIONS: 'internal',
  MAX_HTTP_BODY_POOL_BYTES: 'internal',
  MAX_RELAY_CHANNELS: 'internal',
  MAX_RELAY_INFLIGHT: 'internal',
  MAX_RELAY_INFLIGHT_BYTES: 'internal',
  MAX_RELAY_SEEN_IDS: 'internal',
  MAX_CHAT_TEXT_LENGTH: 'internal',
  PROPOSAL_TTL_MS: 'internal',
  MAX_MESSAGE_ID_LENGTH: 'internal',
  MAX_REPLY_CHUNK_LENGTH: 'internal',
  MAX_RELAY_QUEUE_BYTES: 'internal',
  MAX_WS_OUTBOUND_BYTES: 'internal',
  MAX_DEVICE_PROCESS_LENGTH: 'internal',
  MAX_DEVICE_URL_LENGTH: 'internal',
  MAX_TASK_NAME_LENGTH: 'internal',
  COMPANION_EVENT_PING_MS: 'internal',
  COMPANION_EVENT_IDLE_TIMEOUT_MS: 'internal',
  COMPANION_EVENT_MAX_STREAMS: 'internal',
  COMPANION_EMERGENCY_MAX_ACKS: 'internal',
  COMPANION_EMERGENCY_HOOK_TIMEOUT_MS: 'internal',
  COMPANION_LAST_SEEN_PERSIST_INTERVAL_MS: 'internal',
  GOAL_MAX_REMINDER_MINUTES: 'internal',
  GOAL_MAX_DEPTH: 'internal',
  GOAL_MAX_ITEMS_BYTES: 'internal',
  GOAL_VERSIONS_MAX_BYTES: 'internal',
  GOAL_ALLOWANCE_TOKEN_MAX_LENGTH: 'internal',
  GOAL_RECEIPT_LIMIT: 'internal',
  GOAL_ALLOWANCE_MAX_GRANTS: 'internal',
  GOAL_ALLOWANCE_MAX_TARGETS: 'internal',
  GOAL_COLLAB_NOTE_MAX_LENGTH: 'internal',
  GOAL_COLLAB_NOTES_MAX_PER_TASK: 'internal',
  GOAL_OFFLINE_QUEUE_MAX_PER_PEER: 'internal',
  GOAL_OFFLINE_QUEUE_MAX_GLOBAL: 'internal',
  GOAL_OFFLINE_QUEUE_MAX_BYTES: 'internal',
  GOAL_OFFLINE_QUEUE_TTL_MS: 'internal',
  GOAL_OFFLINE_RECEIPT_LIMIT: 'internal',
  GOAL_OFFLINE_SNAPSHOT_MAX_BYTES: 'internal',
  GOAL_ATTACHMENT_SUMMARY_MAX_ITEMS: 'internal',
  GOAL_PLAYBOOK_MAX_CUSTOM_LENGTH: 'internal',
  GOAL_CONFLICT_SNAPSHOT_MAX_BYTES: 'internal',
  TASK_TREE_MAX_BATCH_UNITS: 'internal',
  TASK_TREE_MAX_BATCHES_PER_TREE: 'internal',
  TASK_TREE_MAX_TARGET_UNITS: 'internal',
  TASK_TREE_NOTE_MAX_LENGTH: 'internal',
  FOCUS_EXPECTED_MAX_DOMAINS: 'internal',
  FOCUS_EXPECTED_MAX_PROCESSES: 'internal',
  FOCUS_MAX_GOAL_IDS: 'internal',

  // Prompt & schema exposed limits
  EMERGENCY_DEFAULT_MINUTES: 'prompt_and_schema',
  EMERGENCY_DURATION_MS: 'cross_layer',
  COMPANION_HEARTBEAT_INTERVAL_MS: 'prompt_and_schema',
  COMPANION_HEARTBEAT_TIMEOUT_MS: 'cross_layer',
  COMPANION_ONLINE_WINDOW_MS: 'prompt_and_schema',
  ASSISTANT_WAIT_MAX_MS: 'prompt_and_schema',
  GOAL_MAX_ITEMS: 'prompt_and_schema',
  GOAL_LIST_FIELDS: 'prompt_and_schema',
  ATTACHMENT_CHUNK_BYTES: 'cross_layer',
  GOAL_ID_MIN_LENGTH: 'prompt_and_schema',
  GOAL_ID_MAX_LENGTH: 'prompt_and_schema',
  GUARDIAN_TEMP_MIN_MINUTES: 'prompt_and_schema',
  GUARDIAN_TEMP_MAX_MINUTES: 'prompt_and_schema',
  GUARDIAN_DAILY_DEFAULT_MINUTES: 'cross_layer',
  GUARDIAN_DAILY_MAX_MINUTES: 'cross_layer',
  GUARDIAN_DAILY_UNLIMITED: 'cross_layer',
  RULE_SCOPES: 'prompt_and_schema',
  FOCUS_OFF_TARGET_GRACE_MS: 'prompt_and_schema',
  GOAL_EXPECTED_MAX_APPS: 'prompt_and_schema',
  GOAL_EXPECTED_MAX_DOMAINS: 'prompt_and_schema',
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH: 'prompt_and_schema',
  GOAL_ATTACHMENT_FETCH_MAX_BYTES: 'cross_layer',
  GOAL_PLAYBOOK_STYLES: 'cross_layer',

  // Shared default ports & URLs across server, bridge, extension, docs
  DEFAULT_SERVER_PORT: 'cross_layer',
  DEFAULT_SERVER_URL: 'cross_layer',
  DEFAULT_BROWSER_BRIDGE_PORT: 'cross_layer',
  DEFAULT_BRIDGE_PORT: 'cross_layer',
};

const FULL_PEER = {
  paired: true,
  scope: 'all',
  desktop: true,
  rules: true,
  ruleScope: 'collab',
  emergency: true,
  attachments: true,
};

function collectTransitiveLocalImports(entryRelPath) {
  const visited = new Set();
  const queue = [entryRelPath];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (visited.has(rel)) continue;
    visited.add(rel);
    const src = readRepo(rel);
    const dir = path.dirname(rel);
    for (const match of src.matchAll(/(?:from|import)\s+['"](\.[^'"]+)['"]/g)) {
      const target = path.posix.normalize(path.posix.join(dir.replaceAll('\\', '/'), match[1]));
      if (fs.existsSync(path.join(ROOT_DIR, target))) {
        queue.push(target);
      }
    }
  }
  return visited;
}

describe('closed-world server, prompt and doc surface contracts', () => {
  it('classifies every export in server/limits.js with zero unknown or stale entries', () => {
    const actualKeys = Object.keys(limits).sort();
    const registeredKeys = Object.keys(LIMIT_REGISTRY).sort();
    const unknown = actualKeys.filter((k) => !(k in LIMIT_REGISTRY));
    const stale = registeredKeys.filter((k) => !(k in limits));
    expect(unknown, `Unclassified server/limits.js export(s): ${unknown.join(', ')}`).toEqual([]);
    expect(stale, `Stale LIMIT_REGISTRY entry(ies) removed from server/limits.js: ${stale.join(', ')}`).toEqual([]);

    // Cross-layer port parity with browser extension manifest & background script
    const extManifest = readRepo('extension/manifest.json');
    const extBackground = readRepo('extension/background.js');
    expect(extManifest).toContain(`127.0.0.1:${limits.DEFAULT_BROWSER_BRIDGE_PORT}`);
    expect(extBackground).toContain(`127.0.0.1:${limits.DEFAULT_BROWSER_BRIDGE_PORT}`);
  });

  it('keeps ADAPTER_FILES synced across companion-mcp.mjs closure, bootstrap script, and docs/LOCAL_GUARDIAN.md', () => {
    const closure = collectTransitiveLocalImports('server/companion-mcp.mjs');
    const closureFiles = [...closure].map((p) => path.posix.basename(p)).sort();
    const expectedAdapter = ['package.json', ...closureFiles].sort();
    expect([...ADAPTER_FILES].sort()).toEqual(expectedAdapter);

    const bootstrap = readRepo('server/companion-bootstrap.sh');
    for (const file of ADAPTER_FILES) {
      expect(bootstrap, `server/companion-bootstrap.sh missing adapter file ${file}`).toContain(file);
    }

    const doc = readRepo('docs/LOCAL_GUARDIAN.md');
    const bootstrapStart = doc.indexOf('### 一键连接提示词');
    const stdioStart = doc.indexOf('### 通过 stdio MCP 配对');
    const httpStart = doc.indexOf('### HTTP 接入与通用请求');
    expect(bootstrapStart).toBeGreaterThanOrEqual(0);
    expect(stdioStart).toBeGreaterThan(bootstrapStart);
    expect(httpStart).toBeGreaterThan(stdioStart);
    const bootstrapSection = doc.slice(bootstrapStart, stdioStart);
    const stdioSection = doc.slice(stdioStart, httpStart);
    for (const file of ADAPTER_FILES) {
      expect(bootstrapSection, `docs/LOCAL_GUARDIAN.md bootstrap section missing ${file}`).toContain(file);
      expect(stdioSection, `docs/LOCAL_GUARDIAN.md stdio MCP section missing ${file}`).toContain(file);
    }
  });

  it('classifies every OFFLINE_WRITE_ACTIONS entry as active ASSISTANT_ACTIONS or explicit legacy compat', () => {
    const LEGACY_COMPAT_OFFLINE_ACTIONS = new Set(['vigil_add_goal_note']);
    const active = new Set(ASSISTANT_ACTIONS);
    for (const action of OFFLINE_WRITE_ACTIONS) {
      const classified = active.has(action) || LEGACY_COMPAT_OFFLINE_ACTIONS.has(action);
      expect(classified, `OFFLINE_WRITE_ACTIONS contains unclassified action: ${action}`).toBe(true);
    }
    for (const compat of LEGACY_COMPAT_OFFLINE_ACTIONS) {
      expect(OFFLINE_WRITE_ACTIONS.has(compat), `Stale legacy compat entry: ${compat}`).toBe(true);
    }
    const exposedNames = new Set([...operationCatalog, ...aliases].map((t) => t.name));
    for (const token of RETIRED_ASSISTANT_TOKENS) {
      expect(exposedNames.has(token), `Retired token still exposed in catalog: ${token}`).toBe(false);
    }
  });

  it('gates attachment instructions strictly on attachment tool availability', () => {
    const withoutAttachments = discover({ ...FULL_PEER, attachments: false }).instructions;
    for (const toolName of [
      'vigil_attachment_fetch',
      'vigil_attachment_put',
      'vigil_attachment_list',
      'vigil_attachment_read',
      'vigil_attachment_write',
      'vigil_attachment_commit',
    ]) {
      expect(withoutAttachments, `attachments=false instructions must not mention ${toolName}`).not.toContain(toolName);
    }
    const withAttachments = discover(FULL_PEER).instructions;
    expect(withAttachments).toContain(ASSISTANT_PROMPT_FRAGMENTS.attachmentGuidance);
  });

  it('validates prompt examples and semantic tool names against live catalog schemas', async () => {
    const store = { state: {}, save() {}, clearDisciplinePeer() {} };
    const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
    await service.start();
    let bootstrapPrompt = '';
    try {
      bootstrapPrompt = service.manage({ action: 'invite', name: '助手' }).prompt;
    } finally {
      service.stop();
    }

    // Two-step quit accuracy in bootstrapPrompt + executable validation against semantic alias schemas
    expect(bootstrapPrompt).not.toContain('没问题会直接签发 quit1 退出令');
    expect(bootstrapPrompt).toContain('approve_quit');
    const fullTools = discover(FULL_PEER).tools;
    const dispatched = [];
    const run = (name, args) => { dispatched.push({ name, args }); return { ok: true }; };
    expect(() => dispatchOperation(run, fullTools, 'vigil_request_quit', { reason: '收工退出' })).not.toThrow();
    expect(() => dispatchOperation(run, fullTools, 'vigil_approve_quit', { id: 'req1', minutes: 10 })).not.toThrow();
    expect(dispatched).toEqual([
      { name: 'vigil_request', args: { action: 'request_quit', reason: '收工退出' } },
      { name: 'vigil_request', args: { action: 'approve_quit', id: 'req1', minutes: 10 } },
    ]);

    // Every {"action":"..."} example in bootstrapPrompt must refer to a known companion/discover action
    const allowedInlineActions = new Set([...COMPANION_ACTIONS, 'discover']);
    for (const match of bootstrapPrompt.matchAll(/\{"action":"([a-z0-9_]+)"/g)) {
      expect(allowedInlineActions.has(match[1]), `bootstrapPrompt references unknown action: ${match[1]}`).toBe(true);
    }

    // Every vigil_* tool referenced in agentPrompts must exist in the live discovered toolset
    const discoveredNames = new Set([
      ...discover(FULL_PEER).tools.map((t) => t.name),
      ...LOCAL_ONLY_TOOLS,
    ]);
    const agentPromptTexts = [
      buildAccessPromptForAgent({ kind: 'app', target: 'steam', minutes: 15, reason: '放松' }),
      buildQuitPromptForAgent({ reason: '收工' }),
    ];
    for (const text of agentPromptTexts) {
      for (const match of text.matchAll(/\b(vigil_[a-z0-9_]+)\b/g)) {
        expect(discoveredNames.has(match[1]), `agentPrompts references unknown tool: ${match[1]}`).toBe(true);
      }
    }
  });

  it('keeps browser-shared catalog/discovery transitive closure free of node:* built-ins', () => {
    const closure = new Set([
      ...collectTransitiveLocalImports('server/assistant-catalog.mjs'),
      ...collectTransitiveLocalImports('server/assistant-discovery.mjs'),
    ]);
    for (const rel of closure) {
      const src = readRepo(rel);
      expect(src, `${rel} is in browser-shared closure and must not import node:*`).not.toMatch(
        /(?:from|import)\s+['"]node:|import\s*\(\s*['"]node:/,
      );
    }
  });

  it('preserves numeric VIGIL_PROTOCOL_VERSION when companion-mcp parses catalog SSE events', () => {
    expect(typeof VIGIL_PROTOCOL_VERSION).toBe('number');
    const mcpSrc = readRepo('server/companion-mcp.mjs');
    expect(mcpSrc).toMatch(/typeof data\.apiVersion === 'number'[\s\S]{0,80}String\(data\.apiVersion\)/);
  });

  it('validates every published inputSchema.examples entry across high-frequency tools', () => {
    const fullTools = discover(FULL_PEER).tools;
    const expectedExampleTools = [
      'vigil_list_goals', 'vigil_focus_history', 'vigil_create_goal', 'vigil_update_goal',
      'vigil_move_goal', 'vigil_delete_goal', 'vigil_restore_goal', 'vigil_goal_receipt',
      'vigil_status', 'vigil_submit', 'vigil_query', 'vigil_confirm', 'vigil_revoke_grant',
      'vigil_propose_rules', 'vigil_emergency_decide', 'vigil_request_quit', 'vigil_approve_quit',
    ];
    for (const toolName of expectedExampleTools) {
      const tool = fullTools.find((t) => t.name === toolName);
      expect(tool, `missing tool ${toolName}`).toBeTruthy();
      expect(Array.isArray(tool.inputSchema.examples) && tool.inputSchema.examples.length > 0, `${toolName} missing inputSchema.examples`).toBe(true);
    }
    for (const tool of fullTools) {
      if (!Array.isArray(tool.inputSchema?.examples)) continue;
      for (const example of tool.inputSchema.examples) {
        expect(
          () => dispatchOperation(() => ({ ok: true }), fullTools, tool.name, example),
          `invalid schema example for ${tool.name}: ${JSON.stringify(example)}`,
        ).not.toThrow();
      }
    }
  });
});
