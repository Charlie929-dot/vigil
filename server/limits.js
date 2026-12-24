export const MAX_CHAT_TEXT_LENGTH = 4000;
export const PROPOSAL_TTL_MS = 15 * 60 * 1000;

// Companion liveness shared by adapters, server contact pulses, desktop enforcement and UI copy.
export const COMPANION_HEARTBEAT_INTERVAL_MS = 5000;
export const COMPANION_HEARTBEAT_TIMEOUT_MS = 4000;
export const COMPANION_ONLINE_WINDOW_MS = 30000;
export const COMPANION_EVENT_PING_MS = 15000;
export const COMPANION_EVENT_IDLE_TIMEOUT_MS = 45000;
export const COMPANION_EVENT_MAX_STREAMS = 16;

// Companion goal sync limits shared by validation, MCP schema, prompts, and UI copy.
export const GOAL_MAX_ITEMS = 300;
export const GOAL_MAX_DEPTH = 32;
export const GOAL_MAX_ITEMS_BYTES = 65536;
export const GOAL_ID_MIN_LENGTH = 4;
export const GOAL_ID_MAX_LENGTH = 80;
