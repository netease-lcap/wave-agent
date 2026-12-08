/**
 * `wave mcp login <name>` / `wave mcp logout <name>` — the out-of-session half
 * of remote-MCP OAuth (spec ecosystem/mcp.md「远程 MCP 服务器的 OAuth 授权」).
 *
 * Why a CLI command at all: the panel entry (「去授权」) needs a session with a
 * browser and a live loopback port. A daemon session, a remote session, or a
 * machine where `xdg-open` does nothing has neither — but it still has the
 * server config and it still needs a token on disk. These two commands write
 * exactly the same credential file the dial reads, so authorizing once here
 * makes every later session zero-config.
 *
 * Semantics follow Claude Code:
 * - `login` is idempotent — usable credentials mean nothing to do;
 * - the authorization URL goes to stdout on its own line (so a headless driver
 *   can grab it), instructions and prompts go to stderr;
 * - `--no-browser` does not open a browser, and the full redirect URL can be
 *   pasted back after the browser has been driven anywhere else;
 * - `logout` forgets this machine's credentials for that server, and does not
 *   touch the server config (that is `wave config` / the settings page).
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";
import chalk from "chalk";
import {
  execFileAsyncHidden,
  loadMergedWaveConfig,
  McpOAuthService,
  resolveMcpServerConfig,
  type McpConfig,
  type McpOAuthClearResult,
  type McpServerConfig,
} from "wave-agent-sdk";

export interface McpCommandOptions {
  /** Do not try to open a browser (headless / remote machine). */
  noBrowser?: boolean;
  /** Give up after this many seconds (default: the SDK's 10 minutes). */
  timeoutSeconds?: number;
  /** Directory whose `.mcp.json` is read; defaults to the working directory. */
  workdir?: string;
  /**
   * Authorize even though credentials are already on disk.
   *
   * The token left over from an earlier login can be one the server now
   * refuses (revoked elsewhere, key rotated, wrong audience). Until this flag
   * existed, `login` answered 「已有可用的授权，无需登录」 for that state and
   * there was no CLI way past it — the dial kept failing and the only advice was
   * to delete the credential file by hand.
   */
  force?: boolean;
}

interface ResolvedServer {
  name: string;
  config: McpServerConfig;
  scope: "user" | "project";
}

function userConfigPath(): string {
  return join(homedir(), ".wave", "mcp.json");
}

async function readConfigFile(path: string): Promise<McpConfig | null> {
  let content: string;
  try {
    content = await readFile(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return JSON.parse(content) as McpConfig;
  } catch {
    throw new Error(`配置文件不是合法 JSON：${path}`);
  }
}

/**
 * Find one server by name in the same two files the dial reads, project scope
 * winning over user scope — a name defined twice means the project copy is what
 * the session will actually use, so that is the one to authorize.
 *
 * TODO(mcp-oauth): this repeats the *shape* of `McpManager.loadConfig`'s merge,
 * not all of it. The dial's real order is plugin → `~/.wave/mcp.json` →
 * `<workdir>/.mcp.json` → `AgentOptions.mcpServers`, resolved against the
 * session's env snapshot; here plugin servers and constructor options do not
 * exist, so a server that only a plugin or the SDK caller declares cannot be
 * logged in from the CLI at all. Cost of the proper fix: pull the merge out of
 * `McpManager.loadConfig` into a pure `mergeMcpServers({ plugin, user, project,
 * options })` + a resolver that takes an env snapshot, then export it through
 * `wave-agent-sdk` (a new public surface, which `check:sdk-surface` polices) —
 * about 80 lines moved and a new export, plus re-verifying that a dial sees the
 * same config the CLI authorized.
 */
async function resolveServer(
  name: string,
  workdir: string,
): Promise<ResolvedServer | null> {
  const userConfig = await readConfigFile(userConfigPath());
  const projectConfig = await readConfigFile(join(workdir, ".mcp.json"));

  // `${VAR}` in url / headers / env resolves against the same env the session
  // would see: settings.json `env` first, then the process environment.
  const configEnv = loadMergedWaveConfig(workdir)?.env ?? {};
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...configEnv,
  };

  const projectServer = projectConfig?.mcpServers?.[name];
  const userServer = userConfig?.mcpServers?.[name];
  const server = projectServer ?? userServer;
  if (!server) return null;

  return {
    name,
    config: resolveMcpServerConfig(server, env),
    scope: projectServer ? "project" : "user",
  };
}

/**
 * Hand the URL to this machine's browser.
 *
 * Shaped after Claude Code's `utils/browser.ts openBrowser`: `$BROWSER` wins
 * everywhere, Windows goes through `rundll32 url,OpenURL`, everything else uses
 * `open` / `xdg-open`.
 *
 * The Windows branch is not cosmetic. `cmd /c start "" <url>` is a *shell*
 * command line, so an authorization URL is cut at its first `&`
 * (`…?client_id=x&state=y` arrives as `…?client_id=x` and the browser opens a
 * different page). `rundll32` is launched with `execFile` — no shell — and the
 * URL travels as one argv entry, `&` and `?` untouched.
 */
export function openBrowser(url: string): void {
  const browser = process.env.BROWSER;
  if (browser) {
    execFileAsyncHidden(browser, [url]).catch(() => {});
    return;
  }
  if (process.platform === "win32") {
    execFileAsyncHidden("rundll32", ["url,OpenURL", url]).catch(() => {});
    return;
  }
  execFileAsyncHidden(process.platform === "darwin" ? "open" : "xdg-open", [
    url,
  ]).catch(() => {});
}

function warn(message: string): void {
  process.stderr.write(`${message}\n`);
}

/** Best-effort guess: will a browser opened here share this machine's loopback? */
function looksHeadless(): boolean {
  if (process.platform !== "linux") return false;
  return !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

export async function mcpLoginCommand(
  name: string,
  options: McpCommandOptions = {},
): Promise<void> {
  const workdir = options.workdir ?? process.cwd();
  let server: ResolvedServer | null;
  try {
    server = await resolveServer(name, workdir);
  } catch (error) {
    warn(chalk.red(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
  if (!server) {
    warn(
      chalk.red(
        `找不到 MCP 服务器 "${name}"（已查 ${userConfigPath()} 与 ${join(workdir, ".mcp.json")}）`,
      ),
    );
    process.exit(1);
  }

  const url = server.config.url;
  if (!url) {
    // stdio servers carry their credentials in `env`; there is no browser in
    // that model and this command has nothing to write.
    warn(
      chalk.red(
        `"${name}" 是 stdio 类型的 MCP 服务器（用 command 启动），不走 OAuth；凭据请配置在它的 env 里`,
      ),
    );
    process.exit(1);
  }

  const service = new McpOAuthService();
  const interactive = process.stdin.isTTY === true;
  const reader = readline.createInterface({
    input: process.stdin,
    output: interactive ? process.stdout : undefined,
    terminal: interactive,
  });
  let closed = false;
  const stopReader = (): void => {
    if (closed) return;
    closed = true;
    reader.close();
  };

  // A pasted line is the last resort when the browser cannot reach this
  // machine's loopback port: the callback never arrives, the code does.
  //
  // Lines can arrive **before** there is a flow to complete them: a driver that
  // pipes the callback URL in writes on start-up, long before the flow exists,
  // and answering "这台服务器当前没有等待完成的授权" there made the documented
  // pipe path unusable. They are held instead, and handed over the moment the
  // authorization URL has been issued.
  const held: string[] = [];
  let flowReady = false;
  const submitPasted = (text: string): void => {
    void service.completeWithPastedValue(name, text).then((outcome) => {
      if (!outcome.ok && outcome.error) {
        // Say what went wrong and keep waiting: the user can paste again, and a
        // wrong paste must not end a login that is still running.
        warn(chalk.red(`授权未完成：${outcome.error}`));
      }
    });
  };
  reader.on("line", (line) => {
    const text = line.trim();
    if (!text) return;
    if (!flowReady) {
      held.push(text);
      return;
    }
    submitPasted(text);
  });
  reader.on("SIGINT", () => {
    warn("");
    warn("已取消授权");
    stopReader();
    void service.close();
    process.exit(1);
  });

  // This process is waiting for a human, so it has to keep the event loop alive
  // on its own: the callback listener and the login timer are both unref'ed
  // (they must never hold a *session* open), and with stdin at EOF — /dev/null,
  // a CI driver, a closed pipe — nothing else did. The process then exited 0
  // while still authorizing, which reads as success to every script that ran it.
  const keepAlive = setInterval(() => {}, 60_000);

  const openAutomatically = !options.noBrowser && !looksHeadless();
  const result = await service.login({
    serverName: name,
    serverUrl: url,
    client: server.config.oauth,
    // `--force` drops the stored token before the flow, so a credential the
    // server has stopped honoring cannot short-circuit the login into
    // 「已有可用的授权，无需登录」.
    force: options.force,
    // `0` is a legitimate "--timeout 0" (give up at once); a truthiness check
    // would silently turn it back into the 10-minute default.
    timeoutMs:
      options.timeoutSeconds !== undefined
        ? options.timeoutSeconds * 1000
        : undefined,
    onAuthorizationUrl: (authorizationUrl) => {
      flowReady = true;
      warn(`服务器 ${name} 需要授权，请在浏览器里打开下面的地址完成登录：`);
      // The URL alone on stdout: a headless driver (an agent, a script, a
      // remote session) needs to read it without parsing prose.
      process.stdout.write(`${authorizationUrl}\n`);
      if (openAutomatically) {
        warn(chalk.dim("（已尝试用默认浏览器打开）"));
        openBrowser(authorizationUrl);
      } else {
        warn(
          chalk.dim("（本机无法自动打开浏览器：把地址复制到任意浏览器打开）"),
        );
      }
      warn(
        chalk.dim(
          interactive
            ? "如果浏览器不在本机，完成后把地址栏里那条以 http://127.0.0.1 开头的完整地址粘贴回来再回车。"
            : "如果浏览器不在本机，完成后把地址栏里那条完整回调地址通过管道传进来即可完成授权。",
        ),
      );
      // Whatever arrived before the flow existed is applied now that it does.
      for (const text of held.splice(0)) submitPasted(text);
    },
  });
  clearInterval(keepAlive);
  stopReader();
  // A pasted callback URL is held while no flow exists yet, for the flow to
  // complete. When the login never issued one — the token on disk was already
  // usable, or this machine cannot authorize at all — those lines are dropped
  // here, and the driver that piped them in would otherwise believe they were
  // applied.
  if (held.length > 0 && !flowReady) {
    warn(
      chalk.dim(
        `这次登录没有发起授权，你提供的回调地址（${held.length} 行）没有被使用。`,
      ),
    );
  }
  await service.close();

  // stdout carries the authorization URL and nothing else, so
  // `wave mcp login x > url.txt` is usable as-is; the outcome is prose and
  // goes where the rest of the guidance already went.
  if (result.ok) {
    warn(
      chalk.dim(
        // `note` is the caveat the service attaches when "already authorized" is
        // not the whole story (a token whose expiry nobody recorded): it says
        // what is on disk and which step forces a fresh login.
        result.note ??
          (result.alreadyAuthorized
            ? // Not a dead end any more: a token can be on disk and still be
              // refused by the server (revoked elsewhere, key rotated, wrong
              // audience), and "already authorized" alone left the user with
              // nothing to try. The flag is named here because it is the only
              // way past that state.
              `服务器 ${name} 已有可用的授权，无需登录；如果服务器仍然拒绝它（凭据可能已被撤销），执行 wave mcp login ${name} --force 重新授权`
            : `服务器 ${name} 授权完成，凭据已保存`),
      ),
    );
    process.exit(0);
  }
  warn(chalk.red(`授权失败：${result.error ?? "未知错误"}`));
  process.exit(1);
}

export async function mcpLogoutCommand(
  name: string,
  options: McpCommandOptions = {},
): Promise<void> {
  const workdir = options.workdir ?? process.cwd();
  let server: ResolvedServer | null = null;
  try {
    server = await resolveServer(name, workdir);
  } catch {
    // A broken config file must not stop a logout: the credentials still have
    // to be forgettable, and the store keys on the server *name* as well.
  }

  const service = new McpOAuthService();
  let failure: string | undefined;
  // What the clear actually achieved. `revoked` is the authorization server's
  // confirmation (RFC 7009), not our intention — the two halves are kept apart
  // so the sentence below can say which one happened instead of implying both.
  let cleared: McpOAuthClearResult | undefined;
  try {
    // The endpoint (when the config still has one) is what lets the store
    // attribute a credential entry written before entries recorded their name.
    // `clear` revokes first and deletes second: revocation needs the very tokens
    // the deletion is about to remove, and a server that publishes no
    // `revocation_endpoint` leaves the local clear as the only real outcome.
    cleared = await service.clear(
      name,
      server?.config.url,
      server?.config.oauth,
    );
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  await service.close();

  if (failure || !cleared || !cleared.ok) {
    // Saying "cleared" for a file we could not write is the one thing this
    // command must never do: the token is still on disk, and the user would walk
    // away believing it is gone. The two outcomes are therefore exclusive
    // branches, not a catch followed by the success line — `process.exit` is
    // stubbed by tests and by any host that calls this in-process, and a stubbed
    // exit returns.
    warn(
      chalk.red(
        `清除服务器 ${name} 的授权凭据失败：${failure ?? cleared?.error ?? "未知错误"}`,
      ),
    );
    process.exit(1);
    return;
  }

  // Entries the store could not attribute to this server and kept: they are
  // upgrade-era rows (written before entries recorded their name) whose endpoint
  // is not the one the config has now, so a "cleared" line would be a lie.
  if (cleared.kept > 0) {
    // Partial, and said so: the token is still on disk, so this is neither a
    // success line nor exit 0. The user is the only one who can tell whether that
    // row is this server's.
    warn(
      chalk.red(
        `部分清除：服务器 ${name} 的授权凭据没有全部删除 —— 还有 ${cleared.kept} 条升级前写入、无法确认归属的旧条目留在 ~/.wave/mcp-oauth.json（它们记录的端点和当前配置不一致）。确认归属后请手工删除，或把配置里的 url 改回原地址再执行一次 wave mcp logout ${name}。`,
      ),
    );
    process.exit(1);
    return;
  }

  // 撤销 only when the authorization server confirmed it. Otherwise the service
  // attaches a note that says the local copy is gone and the grant may still be
  // live — the one wording this command is allowed to use without evidence.
  process.stdout.write(
    cleared.revoked
      ? `已清除服务器 ${name} 的授权凭据，并已在授权服务器上撤销\n`
      : `${
          cleared.note ??
          `已清除服务器 ${name} 在本机的授权凭据；服务端授权可能仍然有效`
        }\n`,
  );
  process.exit(0);
}
