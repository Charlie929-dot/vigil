export const MAX_CHAT_TEXT_LENGTH = 4000;
export const PROPOSAL_TTL_MS = 15 * 60 * 1000;

// Companion liveness shared by adapters, server contact pulses, desktop enforcement and UI copy.
export const COMPANION_HEARTBEAT_INTERVAL_MS = 1000;
export const COMPANION_ONLINE_WINDOW_MS = 3000;

// Companion goal sync limits shared by validation, MCP schema, prompts, and UI copy.
export const GOAL_MAX_ITEMS = 300;
export const GOAL_MAX_DEPTH = 32;
export const GOAL_MAX_ITEMS_BYTES = 65536;
export const GOAL_ID_MIN_LENGTH = 4;
export const GOAL_ID_MAX_LENGTH = 80;
export const GOAL_VERSIONS_MAX_BYTES = 256 * 1024;

// Focus expectation limits shared by validation, resolver, UI, schema, and prompts.
export const FOCUS_OFF_TARGET_GRACE_MS = 15000;
export const GOAL_EXPECTED_MAX_DOMAINS = 16;
export const GOAL_EXPECTED_DOMAIN_MAX_LENGTH = 253;
export const GOAL_EXPECTED_APP_GROUP_MAX_LENGTH = 64;
export const FOCUS_EXPECTED_MAX_DOMAINS = 64;
export const FOCUS_EXPECTED_MAX_PROCESSES = 300;
