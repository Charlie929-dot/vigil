export const MAX_HTTP_CONNECTIONS = 256;
export const MAX_HTTP_BODY_POOL_BYTES = 16 * 1024 * 1024;
export const MAX_RELAY_CHANNELS = 64;
export const MAX_RELAY_INFLIGHT = 256;
export const MAX_RELAY_INFLIGHT_BYTES = 16 * 1024 * 1024;
export const MAX_RELAY_SEEN_IDS = 1200;
export const EMERGENCY_DEFAULT_MINUTES = 30;
export const EMERGENCY_DURATION_MS = EMERGENCY_DEFAULT_MINUTES * 60_000;
export const MAX_CHAT_TEXT_LENGTH = 4000;
export const PROPOSAL_TTL_MS = 15 * 60 * 1000;
export const MAX_MESSAGE_ID_LENGTH = 128;
export const MAX_REPLY_CHUNK_LENGTH = 2000;
export const MAX_RELAY_QUEUE_BYTES = 2 * 1024 * 1024;
export const MAX_WS_OUTBOUND_BYTES = 4 * 1024 * 1024;
export const MAX_DEVICE_PROCESS_LENGTH = 120;
export const MAX_DEVICE_URL_LENGTH = 2048;
export const MAX_TASK_NAME_LENGTH = 80;

// Companion liveness shared by adapters, server contact pulses, desktop enforcement and UI copy.
export const COMPANION_HEARTBEAT_INTERVAL_MS = 5000;
export const COMPANION_HEARTBEAT_TIMEOUT_MS = 4000;
export const COMPANION_ONLINE_WINDOW_MS = 30000;
export const COMPANION_EVENT_PING_MS = 15000;
export const COMPANION_EVENT_IDLE_TIMEOUT_MS = 45000;
export const COMPANION_EVENT_MAX_STREAMS = 16;
export const COMPANION_EMERGENCY_MAX_ACKS = 16;
export const COMPANION_EMERGENCY_HOOK_TIMEOUT_MS = 10_000;
export const COMPANION_LAST_SEEN_PERSIST_INTERVAL_MS = 60_000;

// Companion goal sync limits shared by validation, MCP schema, prompts, and UI copy.
export const ASSISTANT_WAIT_MAX_MS = 10_000;
export const GOAL_MAX_ITEMS = 300;
export const GOAL_MAX_REMINDER_MINUTES = 365 * 1440;
export const GOAL_MAX_DEPTH = 32;
export const ATTACHMENT_CHUNK_BYTES = 32 * 1024;
export const GOAL_MAX_ITEMS_BYTES = 65536;
export const GOAL_ID_MIN_LENGTH = 4;
export const GOAL_ID_MAX_LENGTH = 80;
export const GOAL_VERSIONS_MAX_BYTES = 256 * 1024;

// Guardian temporary-allowance limits shared by validation, schema, prompts, UI, Electron and tests.
export const GUARDIAN_TEMP_MIN_MINUTES = 1;
export const GUARDIAN_TEMP_MAX_MINUTES = 1440;
export const GUARDIAN_DAILY_DEFAULT_MINUTES = 0;
export const GUARDIAN_DAILY_MAX_MINUTES = 1440;
export const GUARDIAN_DAILY_UNLIMITED = 0;
export const RULE_SCOPES = ['off', 'collab', 'auto'];

// Focus expectation limits shared by validation, resolver, UI, schema, and prompts.
export const FOCUS_OFF_TARGET_GRACE_MS = 15000;
export const GOAL_EXPECTED_MAX_APPS = 16;
export const GOAL_EXPECTED_MAX_DOMAINS = 16;
export const GOAL_EXPECTED_DOMAIN_MAX_LENGTH = 253;
export const FOCUS_EXPECTED_MAX_DOMAINS = 64;
export const FOCUS_EXPECTED_MAX_PROCESSES = 300;
export const FOCUS_MAX_GOAL_IDS = 64;

// Goal expectation allowance credentials: bounded token size, grant count and total targets.
export const GOAL_ALLOWANCE_TOKEN_MAX_LENGTH = 12288;
export const GOAL_RECEIPT_LIMIT = 2000;
export const GOAL_ALLOWANCE_MAX_GRANTS = 256;
export const GOAL_ALLOWANCE_MAX_TARGETS = 2048;

// Goal collaboration notes, offline queue, snapshot, attachment summary, and playbook limits.
export const GOAL_COLLAB_NOTE_MAX_LENGTH = 1000;
export const GOAL_COLLAB_NOTES_MAX_PER_TASK = 50;
export const GOAL_OFFLINE_QUEUE_MAX_PER_PEER = 64;
export const GOAL_OFFLINE_QUEUE_MAX_GLOBAL = 128;
export const GOAL_OFFLINE_QUEUE_MAX_BYTES = 2 * 1024 * 1024;
export const GOAL_OFFLINE_QUEUE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const GOAL_OFFLINE_RECEIPT_LIMIT = 256;
export const GOAL_OFFLINE_SNAPSHOT_MAX_BYTES = 256 * 1024;
export const GOAL_ATTACHMENT_SUMMARY_MAX_ITEMS = 32;
export const GOAL_ATTACHMENT_FETCH_MAX_BYTES = 16 * 1024 * 1024;
export const GOAL_PLAYBOOK_MAX_CUSTOM_LENGTH = 1000;
export const GOAL_PLAYBOOK_STYLES = ['balanced', 'proactive', 'minimal'];
export const GOAL_CONFLICT_SNAPSHOT_MAX_BYTES = 16 * 1024;

// Task tree progress limits: single source of truth for validation, UI, and tests.
export const TASK_TREE_MAX_BATCH_UNITS = 100;
export const TASK_TREE_MAX_BATCHES_PER_TREE = 3000;
export const TASK_TREE_MAX_TARGET_UNITS = 100000;
export const TASK_TREE_NOTE_MAX_LENGTH = 2000;
export const GOAL_LIST_FIELDS = [
  'goalId', 'parentId', 'rootId', 'revision', 'status',
  'name', 'done', 'plannedDay', 'start', 'end',
  'focusSeconds', 'notes', 'attachments',
  'ordered', 'repeat', 'repeatRule', 'repeatUntil', 'repeatLimit', 'remind',
  'expectedApps', 'expectedDomains',
  'deletedAt', 'childCount', 'doneChildCount', 'noteCount', 'attachmentCount',
];

export const DEFAULT_SERVER_PORT = 47820;
export const DEFAULT_SERVER_URL = `http://127.0.0.1:${DEFAULT_SERVER_PORT}`;
export const DEFAULT_BROWSER_BRIDGE_PORT = 47821;
export const DEFAULT_BRIDGE_PORT = 47826;
