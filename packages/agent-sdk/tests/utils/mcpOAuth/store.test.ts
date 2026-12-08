import { describe, it, expect, vi, beforeEach } from "vitest";
import { promises as fs } from "fs";
import { dirname, join, resolve } from "path";
import { mcpOAuthKey, McpOAuthStore } from "@/utils/mcpOAuth/store.js";
import type { McpOAuthCredentials } from "@/utils/mcpOAuth/store.js";

// A fake disk: the store only ever appends through a temp file + rename, so the
// map below is enough to prove *which* path became visible *when*.
const h = vi.hoisted(() => {
  const enoent = () => {
    const error = new Error("ENOENT") as NodeJS.ErrnoException;
    error.code = "ENOENT";
    return error;
  };
  return {
    state: {
      disk: null as string | null,
      pending: new Map<string, string>(),
      /** Files moved aside by the quarantine path, keyed by backup name. */
      backups: new Map<string, string>(),
    },
    enoent,
  };
});

vi.mock("fs", () => ({
  promises: {
    readFile: vi.fn(async () => {
      if (h.state.disk === null) throw h.enoent();
      return h.state.disk;
    }),
    writeFile: vi.fn(async (path: string, data: string) => {
      h.state.pending.set(path, data);
    }),
    rename: vi.fn(async (from: string, to: string) => {
      const data = h.state.pending.get(from);
      if (data !== undefined) {
        h.state.pending.delete(from);
        h.state.disk = data;
        return;
      }
      // Renaming the store file itself is the quarantine path: the bytes are
      // kept under the backup name and no file is left in place.
      if (h.state.disk === null) throw h.enoent();
      h.state.backups.set(to, h.state.disk);
      h.state.disk = null;
    }),
    unlink: vi.fn(async () => {}),
    chmod: vi.fn(async () => {}),
    mkdir: vi.fn(async () => {}),
  },
}));

const ROOT = resolve("/fake/wave");
const STORE_PATH = join(ROOT, "mcp-oauth.json");
const SERVER_URL = "https://mcp.plane.so/http/mcp";
/** The owner an entry belongs to, as `update` records it. */
const META = { serverName: "plane", serverUrl: SERVER_URL };

const createLogger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

const credentials = (
  overrides: Partial<McpOAuthCredentials> = {},
): McpOAuthCredentials => ({
  serverUrl: SERVER_URL,
  updatedAt: 1,
  tokens: {
    access_token: "access-1",
    token_type: "Bearer",
    refresh_token: "refresh-1",
  },
  ...overrides,
});

const writeFile = (servers: Record<string, McpOAuthCredentials>): void => {
  h.state.disk = JSON.stringify({ version: 1, servers });
};

describe("McpOAuthStore", () => {
  beforeEach(() => {
    h.state.disk = null;
    h.state.pending.clear();
    h.state.backups.clear();
    vi.clearAllMocks();
  });

  describe("key", () => {
    it("identifies a server by name plus endpoint, not by the raw string", () => {
      const key = mcpOAuthKey("plane", SERVER_URL);
      // A trailing slash and a query string are not part of the resource
      // identity: the same endpoint written differently must reuse one grant.
      expect(mcpOAuthKey("plane", SERVER_URL + "/")).toBe(key);
      expect(mcpOAuthKey("plane", SERVER_URL + "?token=leak")).toBe(key);
      expect(mcpOAuthKey("plane", "https://mcp.plane.so/http/other")).not.toBe(
        key,
      );
      // Another endpoint that happens to be another path on the same host is a
      // different resource, and so is the same host under another name.
      expect(mcpOAuthKey("other", SERVER_URL)).not.toBe(key);
    });

    it("keeps the readable half of the key filesystem-safe", () => {
      const key = mcpOAuthKey("my server/../etc", SERVER_URL);
      expect(key.startsWith("my_server_.._etc|")).toBe(true);
      expect(key).not.toContain("/");
    });
  });

  describe("update", () => {
    it("writes through a temp file, then renames, and leaves 0600 behind", async () => {
      const logger = createLogger();
      const store = new McpOAuthStore(STORE_PATH, logger);
      const key = mcpOAuthKey("plane", SERVER_URL);

      await store.update(key, META, () => credentials());

      expect(vi.mocked(fs.mkdir)).toHaveBeenCalledWith(dirname(STORE_PATH), {
        recursive: true,
        mode: 0o700,
      });
      const [tempFile, data, options] = vi.mocked(fs.writeFile).mock.calls[0];
      // The first argument is a path *or* a file handle; here it is a string,
      // which is exactly what the assertion below checks.
      const tempPath = String(tempFile);
      expect(tempPath).not.toBe(STORE_PATH);
      expect(tempPath.startsWith(STORE_PATH + ".tmp.")).toBe(true);
      expect(options).toEqual({ encoding: "utf-8", mode: 0o600 });
      // rename is what makes the content visible: a partial write can never be
      // read as a valid store.
      expect(vi.mocked(fs.rename)).toHaveBeenCalledWith(tempPath, STORE_PATH);
      // 0600 is applied to the file that becomes the store: `writeFile` sets it
      // on creation and the explicit chmod covers a temp file that somehow
      // already existed. Whichever name it is, the bytes are never world-readable.
      expect(vi.mocked(fs.chmod)).toHaveBeenCalledWith(tempPath, 0o600);

      const written = JSON.parse(data as string);
      expect(written.servers[key].tokens.access_token).toBe("access-1");
    });

    it("keeps concurrent updates from different callers", async () => {
      const store = new McpOAuthStore(STORE_PATH);
      const key = mcpOAuthKey("plane", SERVER_URL);

      await Promise.all([
        store.update(key, META, (current) => ({
          ...(current ?? credentials()),
          clientInformation: { client_id: "client-1" },
        })),
        store.update(key, META, (current) => ({
          ...(current ?? credentials()),
          codeVerifier: "verifier-1",
        })),
      ]);

      const stored = await store.get(key);
      expect(stored?.clientInformation?.client_id).toBe("client-1");
      expect(stored?.codeVerifier).toBe("verifier-1");
    });

    it("tells the caller when the file could not be written", async () => {
      // A full disk, a read-only home, a hostile umask: the token did not reach
      // the disk. Answering "saved" here makes `wave mcp login` claim success
      // for a grant that will be gone on the next start (spec ecosystem/mcp.md
      // 场景 27), and makes a logout a no-op nobody notices.
      writeFile({});
      vi.mocked(fs.rename).mockRejectedValueOnce(
        new Error("EACCES: permission denied"),
      );
      const logger = createLogger();
      const store = new McpOAuthStore(STORE_PATH, logger);

      await expect(
        store.update(mcpOAuthKey("plane", SERVER_URL), META, () =>
          credentials(),
        ),
      ).rejects.toThrow(/无法保存 MCP 授权凭据/);
      // The failure names the path, so the user can act on it, and says so in the
      // log too.
      expect(String(logger.warn.mock.calls[0][0])).toContain(STORE_PATH);
    });

    it("serializes two stores on the same file (one process, several sessions)", async () => {
      // A daemon hosts several agents, each with its own store but all pointed at
      // `~/.wave/mcp-oauth.json`. With a per-instance chain both read the same
      // empty file and the later write drops the other session's grant.
      writeFile({});
      const first = new McpOAuthStore(STORE_PATH);
      const second = new McpOAuthStore(STORE_PATH);
      const planeKey = mcpOAuthKey("plane", SERVER_URL);
      const githubKey = mcpOAuthKey("github", "https://mcp.github.example/mcp");

      await Promise.all([
        first.update(planeKey, META, () => credentials()),
        second.update(
          githubKey,
          { serverName: "github", serverUrl: "https://mcp.github.example/mcp" },
          () => credentials({ serverUrl: "https://mcp.github.example/mcp" }),
        ),
      ]);

      expect(
        Object.keys(JSON.parse(h.state.disk as string).servers).sort(),
      ).toEqual([githubKey, planeKey].sort());
    });

    it("deletes the entry when the updater answers undefined", async () => {
      const key = mcpOAuthKey("plane", SERVER_URL);
      writeFile({ [key]: credentials() });
      const store = new McpOAuthStore(STORE_PATH);

      await store.update(key, META, () => undefined);

      expect(JSON.parse(h.state.disk as string).servers).toEqual({});
      await expect(store.get(key)).resolves.toBeUndefined();
    });
  });

  describe("read", () => {
    it("treats a corrupt file as signed out and says so locally", async () => {
      h.state.disk = "{ this is not json";
      const logger = createLogger();
      const store = new McpOAuthStore(STORE_PATH, logger);

      await expect(store.get("any|key")).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(String(vi.mocked(logger.warn).mock.calls[0][0])).toContain(
        "unusable",
      );
      // Those bytes may be the only copy of a refresh token: moved aside, never
      // overwritten in place by the next write.
      expect(Array.from(h.state.backups.values())).toEqual([
        "{ this is not json",
      ]);
    });

    it("is silent when the file does not exist yet", async () => {
      const logger = createLogger();
      const store = new McpOAuthStore(STORE_PATH, logger);

      await expect(store.get("any|key")).resolves.toBeUndefined();
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  // Three files that parse as JSON but are not a credential store. Each used to
  // reach an authorization flow, throw a `TypeError` on the read-modify-write,
  // and kill the login with the browser already showing "授权完成".
  describe("wrong-shaped servers", () => {
    for (const [label, raw] of [
      ["an array", JSON.stringify({ version: 1, servers: [] })],
      ["a string", JSON.stringify({ version: 1, servers: "oops" })],
      ["null", JSON.stringify({ version: 1, servers: null })],
    ] as const) {
      it(`reads ${label} as empty instead of throwing, and keeps the bytes`, async () => {
        h.state.disk = raw;
        const logger = createLogger();
        const store = new McpOAuthStore(STORE_PATH, logger);
        const key = mcpOAuthKey("plane", SERVER_URL);

        await expect(store.get(key)).resolves.toBeUndefined();
        await expect(
          store.update(key, META, () => credentials()),
        ).resolves.toBeDefined();

        // Whatever was there is preserved under a backup name, and the next
        // write starts from a real (empty) store instead of failing on it.
        expect(Array.from(h.state.backups.values())).toEqual([raw]);
        expect(JSON.parse(h.state.disk as string).servers[key]).toBeDefined();
        expect(logger.warn).toHaveBeenCalledTimes(1);
      });
    }
  });

  describe("removeByServer", () => {
    it("drops every endpoint of one server and nothing else", async () => {
      const planeOld = mcpOAuthKey("plane", "https://old.plane.so/mcp");
      const planeNew = mcpOAuthKey("plane", SERVER_URL);
      const other = mcpOAuthKey("other", SERVER_URL);
      writeFile({
        [planeOld]: credentials({ serverUrl: "https://old.plane.so/mcp" }),
        [planeNew]: credentials(),
        [other]: credentials(),
      });
      const store = new McpOAuthStore(STORE_PATH);

      await store.removeByServer("plane");

      expect(Object.keys(JSON.parse(h.state.disk as string).servers)).toEqual([
        other,
      ]);
    });

    it("never drops a differently-named server that shares the same key segment", async () => {
      // `safeNameSegment` is not injective: `plane!` and `plane_` both become
      // `plane_`. A logout of one must not delete the other's grant.
      const bang = mcpOAuthKey("plane!", SERVER_URL);
      const underscore = mcpOAuthKey(
        "plane_",
        "https://other.plane.so/http/mcp",
      );
      writeFile({
        [bang]: { ...credentials(), serverName: "plane!" },
        [underscore]: {
          ...credentials({ serverUrl: "https://other.plane.so/http/mcp" }),
          serverName: "plane_",
        },
      });
      const store = new McpOAuthStore(STORE_PATH);

      await store.removeByServer("plane!");

      expect(Object.keys(JSON.parse(h.state.disk as string).servers)).toEqual([
        underscore,
      ]);
    });

    it("does not confuse a legacy entry (no owner recorded) with a colliding name", async () => {
      // Entries written before `serverName` existed carry none, and `plane!` and
      // `plane?` both sanitize to `plane_` — so a match on the key's name segment
      // alone drops the other server's grant (data loss, silently). The endpoint the
      // caller knows is what makes the answer exact.
      const bang = mcpOAuthKey("plane!", SERVER_URL);
      const question = mcpOAuthKey("plane?", "https://other.plane.so/http/mcp");
      writeFile({
        [bang]: credentials(),
        [question]: credentials({
          serverUrl: "https://other.plane.so/http/mcp",
        }),
      });
      const store = new McpOAuthStore(STORE_PATH);

      // Counted as kept: from the store's side that row is indistinguishable from
      // this server's own leftover, which is exactly what the caller has to relay
      // to the user ("partial") instead of claiming a full clear.
      await expect(store.removeByServer("plane!", SERVER_URL)).resolves.toBe(1);

      expect(Object.keys(JSON.parse(h.state.disk as string).servers)).toEqual([
        question,
      ]);
    });

    it("keeps a legacy entry it cannot attribute, and says so", async () => {
      // The entry records an endpoint this server no longer has, so it cannot be
      // attributed either way: it stays (a token left behind is recoverable, a
      // deleted one costs somebody another login) and the reason is logged instead
      // of the entry disappearing silently.
      const warn = vi.fn();
      const bang = mcpOAuthKey("plane!", SERVER_URL);
      const question = mcpOAuthKey("plane?", "https://other.plane.so/http/mcp");
      writeFile({
        [bang]: credentials(),
        [question]: credentials({
          serverUrl: "https://other.plane.so/http/mcp",
        }),
      });
      const store = new McpOAuthStore(STORE_PATH, { warn } as never);

      // The count is what lets the caller say "partial" instead of "cleared".
      await expect(
        store.removeByServer("plane!", "https://moved.example.com/mcp"),
      ).resolves.toBe(2);

      expect(Object.keys(JSON.parse(h.state.disk as string).servers)).toEqual([
        bang,
        question,
      ]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("Kept the MCP OAuth credentials"),
      );
    });

    it("still forgets every endpoint of one name when no endpoint is known", async () => {
      // A config that cannot be read must not make logout a no-op: without an
      // endpoint the key's name segment is the only attribution there is.
      const plane = mcpOAuthKey("plane", SERVER_URL);
      const other = mcpOAuthKey("other", SERVER_URL);
      writeFile({ [plane]: credentials(), [other]: credentials() });
      const store = new McpOAuthStore(STORE_PATH);

      await store.removeByServer("plane");

      expect(Object.keys(JSON.parse(h.state.disk as string).servers)).toEqual([
        other,
      ]);
    });

    it("does not write when there is nothing to drop", async () => {
      writeFile({});
      const store = new McpOAuthStore(STORE_PATH);

      await store.removeByServer("plane");

      expect(vi.mocked(fs.writeFile)).not.toHaveBeenCalled();
    });
  });
});
