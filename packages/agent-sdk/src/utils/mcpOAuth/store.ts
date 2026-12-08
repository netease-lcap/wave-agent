/**
 * On-disk store for one remote MCP server's OAuth credentials
 * (`~/.wave/mcp-oauth.json`).
 *
 * Why a file and not the keychain: the same store has to work on Linux (no
 * keychain guarantee), inside a container, and in `wave --daemon` with no user
 * session — and Claude Code's own macOS keychain path is a platform special
 * case, not the model. What matters is that the file is **user-only readable**
 * (`0600`) and lives outside every project, so a repository can never carry
 * somebody's refresh token.
 *
 * Boundaries:
 * - Tokens, client registrations and PKCE verifiers never enter a log line, a
 *   status object, a UI payload or telemetry (spec ecosystem/mcp.md 场景 25).
 *   Only `hasTokens`-style booleans leave this module.
 * - Entries are keyed by server name **+ a hash of the server URL**: renaming or
 *   pointing the same name at another endpoint must not silently reuse the old
 *   server's grant.
 * - A missing, unreadable or corrupted file means "no credentials" — it must
 *   never break a dial or a start-up. A *readable but wrong-shaped* file is
 *   moved aside rather than ignored, because the next write would otherwise
 *   overwrite bytes that may be the only copy of a refresh token.
 * - A **failed write is an error**, not a log line. Silently answering "saved"
 *   for a token that never reached the disk turns `wave mcp login` into a lie
 *   and a logout into a no-op users cannot see (spec ecosystem/mcp.md 场景 27).
 */

import { promises as fs } from "fs";
import { dirname } from "path";
import { homedir } from "os";
import { createHash } from "crypto";
import { join } from "path";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import { atomicWriteFile } from "../atomicWrite.js";
import type { Logger } from "../../types/index.js";

/** Everything one server accumulates across authorization flows. */
export interface McpOAuthCredentials {
  /**
   * The server name exactly as the config declares it. Kept in the entry, not
   * derived from the key: the key's name segment is sanitized and truncated, so
   * two different names can share it (`plane!` and `plane_`), and a logout must
   * never delete the other server's grant.
   */
  serverName?: string;
  /** The MCP endpoint these credentials belong to (pre-hash, for diagnosis). */
  serverUrl: string;
  /** DCR result or pre-registered client from the config. */
  clientInformation?: OAuthClientInformationMixed;
  /**
   * The `oauth.clientMetadataUrl` that was configured when `clientInformation`
   * was written (CIMD / SEP-991).
   *
   * A URL-based client id and the dynamic registration the SDK falls back to when
   * the authorization server does not support CIMD are both "client information".
   * This records which configuration produced the stored one, so a registration
   * that *predates* the configured document can be told apart from one made under
   * it (see `WaveOAuthProvider.clientInformation`).
   */
  clientMetadataUrl?: string;
  /**
   * The redirect URI this registration was made with.
   *
   * A loopback redirect is `http://127.0.0.1:<random port>/callback`, so the
   * registration only matches the flow that created it while that port is the
   * one we are listening on. Recording it here is what lets a later session tell
   * "this registration covers my redirect" from "this registration was frozen on
   * another session's port" — the latter must re-register, or the authorization
   * server answers "redirect_uri is not registered for this client" and the user
   * has no way forward (see `WaveOAuthProvider.clientInformation`).
   *
   * Recorded by us rather than read back from `clientInformation.redirect_uris`
   * because whether the server echoes that field is its choice (RFC 7591 makes it
   * part of the response, real servers vary), and a check that silently passes
   * when the field is missing would put us right back on a dead registration.
   */
  redirectUri?: string;
  tokens?: OAuthTokens;
  /**
   * Epoch ms after which `tokens.access_token` is presumed dead.
   *
   * Advisory only: the transport attaches whatever token it is given and the
   * server's 401 is the real arbiter, so this is used to decide when to *try a
   * refresh first* — never to refuse a request.
   */
  expiresAt?: number;
  /**
   * PKCE verifier for the flow currently in flight (single use).
   *
   * A fallback only: the provider that started a flow keeps its verifier in
   * memory, because this slot is shared by every session pointed at the same
   * server (see `WaveOAuthProvider.codeVerifier`).
   */
  codeVerifier?: string;
  /** RFC 9728 + RFC 8414 discovery results, cached to avoid re-probing. */
  discovery?: OAuthDiscoveryState;
  /** When `discovery` was captured; an old cache is re-fetched. */
  discoveryAt?: number;
  updatedAt: number;
}

interface McpOAuthFile {
  version: 1;
  servers: Record<string, McpOAuthCredentials>;
}

/** `~/.wave/mcp-oauth.json` — user level, never inside a project. */
export function mcpOAuthStorePath(): string {
  return join(homedir(), ".wave", "mcp-oauth.json");
}

/**
 * Strip what must not identify the server: a query string can carry a token, and
 * the hash/fragment is never sent. Path stays — two MCP endpoints on one host
 * are different resources.
 */
function canonicalServerUrl(serverUrl: string): string {
  try {
    const url = new URL(serverUrl);
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return serverUrl;
  }
}

/** The name segment of a storage key (sanitized, truncated — not injective). */
function safeNameSegment(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
}

/**
 * Storage key for one server: readable name + a digest of its endpoint, so the
 * file can be inspected by a human without the digest being guessable enough to
 * let one endpoint read another's credentials.
 */
export function mcpOAuthKey(name: string, serverUrl: string): string {
  const digest = createHash("sha256")
    .update(canonicalServerUrl(serverUrl))
    .digest("hex")
    .slice(0, 16);
  return `${safeNameSegment(name)}|${digest}`;
}

/**
 * What a usable `servers` map looks like: a plain object of plain objects.
 *
 * Anything else (`[]`, `"oops"`, `null`, an entry that is a number) is a shape
 * `update()` cannot read-modify-write: indexing it either throws a `TypeError`
 * halfway through an authorization, or "works" by silently losing the stored
 * grant. `undefined` means "the file is not a credential file at all".
 */
function readServers(
  value: unknown,
): Record<string, McpOAuthCredentials> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const servers: Record<string, McpOAuthCredentials> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return undefined;
    }
    servers[key] = entry as McpOAuthCredentials;
  }
  return servers;
}

/**
 * One queue per credential file, shared by **every** store instance in this
 * process.
 *
 * An instance field would only serialize the writes of one `McpManager`, and a
 * daemon (or `wave --stdio`) hosts several agents: each has its own store, so
 * two sessions writing `~/.wave/mcp-oauth.json` at the same moment each did
 * their own read-modify-write and the later one dropped the other's entry. The
 * key is the absolute path, so a test that points two stores at one file sees
 * the same guarantee.
 */
const writeQueues = new Map<string, Promise<unknown>>();

/**
 * Read-modify-write `filePath` behind that queue.
 *
 * `mutate` returning `false` means "nothing changed, do not write".
 */
function enqueue<T>(filePath: string, mutate: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(filePath) ?? Promise.resolve();
  const queued = previous.then(mutate, mutate);
  // The queue keeps going after a failure; the failure still reaches the
  // caller through `queued`.
  writeQueues.set(
    filePath,
    queued.catch(() => {}),
  );
  return queued;
}

export class McpOAuthStore {
  constructor(
    private readonly filePath: string = mcpOAuthStorePath(),
    private readonly logger?: Logger,
  ) {}

  get path(): string {
    return this.filePath;
  }

  private async readFile(): Promise<McpOAuthFile> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf-8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        // Unreadable (permissions, EIO): behave as "no credentials" and say so
        // locally. A broken credential file must not fail a dial.
        this.logger?.warn(
          `Could not read MCP OAuth credentials (${this.filePath}); treating as signed out: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return { version: 1, servers: {} };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await this.quarantine("its content is not JSON");
      return { version: 1, servers: {} };
    }

    const servers = readServers(
      (parsed as { servers?: unknown } | null)?.servers,
    );
    if (!servers) {
      await this.quarantine('its "servers" field is not an object of objects');
      return { version: 1, servers: {} };
    }
    return { version: 1, servers };
  }

  /**
   * Move an unusable credential file aside instead of treating it as "signed
   * out" and letting the next write replace it.
   *
   * Treating the bytes as empty is right (they cannot be used), but overwriting
   * them is not: a file that parses but has the wrong shape is still the only
   * copy of whatever refresh tokens were in it, and a human can repair it. The
   * rename also stops every later read from tripping over the same bytes.
   */
  private async quarantine(reason: string): Promise<void> {
    const backup = `${this.filePath}.corrupt-${Date.now()}`;
    try {
      await fs.rename(this.filePath, backup);
      this.logger?.warn(
        `MCP OAuth credentials at ${this.filePath} are unusable (${reason}); kept them at ${backup} and starting from empty`,
      );
    } catch (error) {
      this.logger?.warn(
        `MCP OAuth credentials at ${this.filePath} are unusable (${reason}) and could not be moved aside: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async get(key: string): Promise<McpOAuthCredentials | undefined> {
    const file = await this.readFile();
    return file.servers[key];
  }

  /**
   * Read-modify-write one entry. `updater` sees the current value (or
   * `undefined`) and answers the new one; returning `undefined` leaves the
   * entry deleted.
   *
   * Throws when the file cannot be written. Callers are authorization flows: a
   * token that did not reach the disk has to be reported as a failed
   * authorization, not as a stored one.
   */
  async update(
    key: string,
    meta: { serverName: string; serverUrl: string },
    updater: (
      current: McpOAuthCredentials | undefined,
    ) => McpOAuthCredentials | undefined,
  ): Promise<McpOAuthCredentials | undefined> {
    return enqueue(this.filePath, async () => {
      const file = await this.readFile();
      const next = updater(file.servers[key]);
      if (next) {
        file.servers[key] = {
          ...next,
          serverName: meta.serverName,
          serverUrl: meta.serverUrl,
          updatedAt: Date.now(),
        };
      } else {
        delete file.servers[key];
      }
      await this.write(file);
      return file.servers[key];
    });
  }

  /**
   * Drop every entry belonging to one server name, whatever endpoint it points
   * at. Used by `logout`, which must work even when the server's URL is no longer
   * readable (a broken config should still be sign-outable).
   *
   * Entries that recorded their owner are matched on the **exact** name. Entries
   * written before that field existed have only the key, whose name segment is
   * sanitized and truncated (`plane!` and `plane?` both become `plane_`), so a
   * segment match may be another server's grant: with `serverUrl` the match is
   * exact, without one the segment is all there is and it *is* used — refusing to
   * guess there would leave the token behind for good.
   *
   * Answers how many entries were kept because they could not be attributed: a
   * caller that promises the user "this grant is gone" has to be able to say
   * otherwise.
   */
  async removeByServer(name: string, serverUrl?: string): Promise<number> {
    const segment = `${safeNameSegment(name)}|`;
    return await enqueue(this.filePath, async () => {
      const file = await this.readFile();
      let changed = false;
      let kept = 0;
      for (const [key, entry] of Object.entries(file.servers)) {
        // Entries written before `serverName` existed record no owner, and the
        // key's name segment is sanitized and truncated (`plane!` and `plane?` both
        // become `plane_`), so matching that segment alone can drop another
        // server's grant. When the caller knows this server's endpoint the answer
        // is exact; without one the segment is all there is — refusing to guess
        // there would leave the token behind for good, which is what "forget this
        // machine's credentials" promises not to happen.
        let owner = entry.serverName;
        if (owner === undefined) {
          const segmentMatches = key.startsWith(segment);
          const exact =
            serverUrl !== undefined && key === mcpOAuthKey(name, serverUrl);
          owner =
            exact || (serverUrl === undefined && segmentMatches)
              ? name
              : undefined;
          if (owner === undefined && segmentMatches) {
            // Kept, not silently dropped: a pre-upgrade entry whose endpoint is
            // not the one this server has now cannot be attributed either way.
            kept += 1;
            this.logger?.warn(
              `Kept the MCP OAuth credentials at ${key} in ${this.filePath}: they were written before entries recorded their server name, and this logout could not confirm they belong to "${name}"`,
            );
          }
        }
        if (owner !== name) continue;
        delete file.servers[key];
        changed = true;
      }
      if (!changed) return kept;
      await this.write(file);
      return kept;
    });
  }

  /**
   * Replace the file with `file`, user-read-only.
   *
   * A failure is re-thrown as one actionable line: it names the path (the user
   * can fix a permission or a full disk) and keeps the system's own reason.
   */
  private async write(file: McpOAuthFile): Promise<void> {
    try {
      await fs.mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      await atomicWriteFile(this.filePath, JSON.stringify(file, null, 2), {
        mode: 0o600,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger?.warn(
        `Could not persist MCP OAuth credentials to ${this.filePath}: ${reason}`,
      );
      throw new Error(
        `无法保存 MCP 授权凭据：${this.filePath} 写入失败（${reason}）`,
      );
    }
  }
}
