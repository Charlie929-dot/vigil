// External assistant transport configuration for relay / MCP inbox agents.
export function getAgentBrainConfig(overrides = {}) {
  const explicitMode = String(overrides.agentMode ?? process.env.VIGIL_AGENT_MODE ?? '')
    .trim()
    .toLowerCase();
  const mode = explicitMode === 'relay' || explicitMode === 'mcp_inbox' ? explicitMode : 'unconfigured';
  const publicUrl = String(overrides.publicUrl ?? process.env.VIGIL_PUBLIC_URL ?? '')
    .trim()
    .replace(/\/$/, '');
  return {
    mode,
    explicitMode: mode === 'unconfigured' ? '' : mode,
    publicUrl,
  };
}
