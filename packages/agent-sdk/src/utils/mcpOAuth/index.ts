/**
 * MCP OAuth — the pieces, in the order a reader needs them:
 *
 * - `store.ts`      where credentials live (`~/.wave/mcp-oauth.json`, mode 0600)
 * - `provider.ts`   the `OAuthClientProvider` the MCP SDK drives
 * - `callbackServer.ts`  the loopback redirect listener
 * - `service.ts`    one per `McpManager`: pending flows, exchange, login/logout
 * - `errors.ts`     the two error shapes + the one-line sanitizer
 */

export {
  McpOAuthService,
  MCP_OAUTH_FLOW_TIMEOUT_MS,
  MCP_OAUTH_AUTH_REQUIRED_TEXT,
  MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT,
} from "./service.js";
export type {
  McpOAuthAuthState,
  McpOAuthClearResult,
  McpOAuthLoginOptions,
  McpOAuthLoginResult,
} from "./service.js";
export { revokeOAuthTokens } from "./revocation.js";
export type { McpOAuthRevocationOutcome } from "./revocation.js";
export { WaveOAuthProvider } from "./provider.js";
export type { PendingAuthorization } from "./provider.js";
export { McpOAuthStore, mcpOAuthKey, mcpOAuthStorePath } from "./store.js";
export type { McpOAuthCredentials } from "./store.js";
export { LoopbackCallbackServer } from "./callbackServer.js";
export type {
  OAuthCallbackOutcome,
  OAuthCallbackParams,
} from "./callbackServer.js";
export { McpOAuthRejectedError, mcpOAuthErrorReason } from "./errors.js";
