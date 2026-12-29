/**
 * Process contract Maestrly uses to start `codex app-server`. Shared by the subscription manager and the runtime
 * update validator so a candidate Codex release is exercised with exactly the production arguments.
 *
 * Feature gates resolved at process start:
 * - `multi_agent` / `multi_agent_v2` cover ONLY LEGACY multi-agent (v1): for 5.6+ models, remote catalog
 *   `multi_agent_version` registers `spawn_agent`/`wait_agent` regardless of these flags or per-thread
 *   `features.multi_agent*: false`. Do NOT rely on these as a gate; actual suppression comes from
 *   `model_catalog_json` in process argv (see model-catalog-override.ts).
 * - `apps`, `plugins`, and `tool_suggest` are disabled process-wide (in addition to per-thread
 *   `CODEX_NATIVE_INTEGRATIONS_OFF`) so the `codex_apps` remote MCP (`https://chatgpt.com/backend-api/ps/mcp`)
 *   and curated plugin git sync stay off at startup and on auth changes. Only a dedicated video upload
 *   thread may opt in to a single app, with a per-file approval.
 */
export const CODEX_SUBSCRIPTION_APP_SERVER_ARGS = [
  'app-server',
  '--disable',
  'multi_agent',
  '--disable',
  'multi_agent_v2',
  '--disable',
  'apps',
  '--disable',
  'plugins',
  '--disable',
  'tool_suggest',
] as const

/**
 * Keep native integrations off on conversation threads, including resumptions and subagents.
 * Video Understanding uses its own restricted, ephemeral uploader (video-upload.ts).
 */
export const CODEX_NATIVE_INTEGRATIONS_OFF = {
  'features.apps': false,
  'features.plugins': false,
  'features.tool_suggest': false,
} as const

export const CODEX_TURN_CONTROL_PROBE_TIMEOUT_MS = 5_000

/**
 * Thread overrides keep unknown features out of CLI startup. Use the same settings for the
 * compatibility probe and live turns. Only Maestrly may offer effort changes to the user.
 */
export const CODEX_LIVE_SETTINGS_CONFIG = {
  'features.step_model_switching': true,
  'features.config_tools': false,
} as const

/** This provider is exclusively first-party ChatGPT; host-injected credentials/endpoints are not accepted. */
export const CODEX_SUBSCRIPTION_UNSET_ENV = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'AZURE_OPENAI_API_KEY',
  'CODEX_API_KEY',
  'CODEX_ACCESS_TOKEN',
  'CODEX_AUTHAPI_BASE_URL',
  'CODEX_REFRESH_TOKEN_URL_OVERRIDE',
  'CODEX_REVOKE_TOKEN_URL_OVERRIDE',
  'CODEX_APP_SERVER_LOGIN_CLIENT_ID',
  'CODEX_APP_SERVER_LOGIN_ISSUER',
  // The provider database must live alongside isolated CODEX_HOME so logout/wipe are complete.
  'CODEX_SQLITE_HOME',
] as const

/** First-party provider: no inherited key, base URL, or development config may redirect the runtime. */
export const CODEX_SUBSCRIPTION_UNSET_ENV_PREFIXES = ['CODEX_', 'OPENAI_', 'AZURE_OPENAI_'] as const

export function redactCodexSecrets(message: string): string {
  return message
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')
    .replace(/([?&](?:access_token|refresh_token|id_token|token|code)=)[^&\s]+/gi, '$1[REDACTED]')
}
