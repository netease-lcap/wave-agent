import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { startCli } from "./cli.js";
import {
  Scope,
  generateRandomName,
  loadMergedWaveConfig,
  type PermissionMode,
  type SkillSource,
} from "wave-agent-sdk";
import { createWorktree, type WorktreeSession } from "./utils/worktree.js";
import path from "path";
import { pathToFileURL } from "url";
import { readNearestPackageJson } from "./utils/readPackageJson.js";
import { ensurePlainNodeArgv } from "./utils/argvCompat.js";

// Must run before `main()` builds its yargs instance (see argvCompat.ts):
// when a host runs this bundle directly under Electron RUN_AS_NODE, yargs would
// otherwise treat the script path as an unknown positional and exit 1.
ensurePlainNodeArgv();

const version = readNearestPackageJson().version;

/**
 * 解析 --skills-sources。口径照 Claude Code 的 parseSettingSourcesFlag：
 * 未给出 ⇒ undefined（不传，行为完全不变）；空串 ⇒ `[]`（用户级与项目级两档都关）；
 * 逗号分隔、逐项 trim。遇到不认识的值直接抛错，不静默忽略 —— 静默忽略会让
 * 「本次只加载指定技能」的评测隔离悄悄失效。空项不做特例（`"user,"` 的尾项
 * 按空串判非法，与未知值同一条报错）。
 */
export function parseSkillSourcesFlag(
  flag: string | undefined,
): SkillSource[] | undefined {
  if (flag === undefined) return undefined;
  if (flag === "") return [];

  return flag.split(",").map((raw) => {
    const name = raw.trim();
    if (name === "user" || name === "project") return name;
    throw new Error(
      `Invalid skill source: ${name}. Valid options are: user, project`,
    );
  });
}

/**
 * 解析 --max-turns。与 Claude Code 的差别是**有意收紧**：它用 `argParser(Number)`
 * 不校验，于是 `0` 与非数字因 falsy 被静默当成「无上限」；评测脚本最不该遇到的
 * 就是「设了上限其实没生效」，所以这里非法值直接抛错，启动即退出。
 */
export function parseMaxTurnsFlag(
  flag: string | undefined,
): number | undefined {
  if (flag === undefined) return undefined;
  const value = Number(flag);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(
      `Invalid --max-turns value: "${flag}". Expected a positive integer.`,
    );
  }
  return value;
}

/**
 * 解析 --skills。形状照 `parseSkillSourcesFlag`：未给出 ⇒ undefined（不传，
 * 行为完全不变）；空串 ⇒ `[]`（一个技能都不留）；逗号分隔、逐项 trim。与来源
 * 那条的区别是空项直接丢掉（`"a,,"` 就是 `["a"]`）：名单项没有值域，空项只可能
 * 是手误，不值得让整条命令失败。
 */
export function parseSkillsFlag(
  flag: string | undefined,
): string[] | undefined {
  if (flag === undefined) return undefined;
  if (flag === "") return [];
  return flag
    .split(",")
    .map((raw) => raw.trim())
    .filter((name) => name !== "");
}

// Export main function for external use
export async function main() {
  try {
    const originalCwd = process.cwd();
    const argv = await yargs(hideBin(process.argv))
      .option("restore", {
        alias: "r",
        description:
          "Restore session by ID (or list sessions if no ID provided)",
        type: "string",
        global: false,
      })
      .option("continue", {
        alias: "c",
        description: "Continue from last session",
        type: "boolean",
        global: false,
      })
      .option("worktree", {
        alias: "w",
        description: "Start session in a git worktree (optional name)",
        type: "string",
        global: false,
      })
      .option("print", {
        alias: "p",
        description:
          "Print response without interactive mode (piped stdin becomes prompt text)",
        type: "string",
        global: false,
      })
      .option("stdio", {
        description: "Start in stdio mode (JSON-RPC over stdin/stdout)",
        type: "boolean",
        default: false,
        global: false,
      })
      .option("daemon", {
        description:
          "Start as a background daemon (JSON-RPC over a unix socket at PATH)",
        type: "string",
        global: false,
      })

      .option("output-format", {
        description:
          'Print-mode output format: "text" (default), "json" (a single result object), or "stream-json" (one JSON event per line)',
        choices: ["text", "json", "stream-json"] as const,
        default: "text" as const,
        type: "string",
        global: false,
      })

      .option("dangerously-skip-permissions", {
        description: "Skip all permission checks (dangerous)",
        type: "boolean",
        default: false,
        global: false,
      })
      .option("permission-mode", {
        description: "Permission mode to use for the session",
        choices: [
          "acceptEdits",
          "bypassPermissions",
          "default",
          "dontAsk",
          "plan",
        ],
        type: "string",
        global: false,
      })
      .option("plugin-dir", {
        description: "Load a plugin from a specific directory",
        type: "array",
        string: true,
        global: false,
      })
      .option("skills-sources", {
        description:
          "Comma-separated skill sources to load (e.g. 'user,project'). Use \"\" to load neither. Builtin and plugin skills are always loaded.",
        type: "string",
        global: false,
      })
      .option("skills", {
        description:
          'Print mode only: keep only these skills (comma-separated; plugin skills as "plugin:name"). Use "" to keep none.',
        type: "string",
        global: false,
      })
      .option("max-turns", {
        description:
          "Print mode only: stop after N model requests (reported as error_max_turns)",
        type: "string",
        global: false,
      })
      .option("include-partial-messages", {
        description:
          "Print mode with --output-format stream-json only: emit tool begin / delta events while parameters stream",
        type: "boolean",
        global: false,
      })
      .option("session-persistence", {
        description:
          "Print mode only: --no-session-persistence keeps this run out of the transcript (no session file, no subagent transcript)",
        type: "boolean",
        global: false,
      })
      .option("verbose", {
        description:
          "Accepted for compatibility with Claude Code command lines; wave does not need it and it changes nothing",
        type: "boolean",
        global: false,
      })
      .option("tools", {
        description:
          'Specify a comma-separated list of tools to enable (e.g., \'Bash,Read,Write\'). Use "" to disable all, "default" for all.',
        type: "string",
        global: false,
      })
      .option("allowed-tools", {
        description:
          "Specify a comma-separated list of tools to always allow (e.g., 'Bash(ls),Read')",
        type: "string",
        global: false,
      })
      .option("disallowed-tools", {
        description:
          "Specify a comma-separated list of tools to always disallow (e.g., 'Bash(rm *),Write')",
        type: "string",
        global: false,
      })
      .option("model", {
        description: "Specify the AI model to use",
        type: "string",
        global: false,
      })
      .option("mcp-config", {
        description:
          "MCP server configuration as JSON string (same format as .mcp.json)",
        type: "string",
        global: false,
      })
      .command("plugin", "Manage plugins and marketplaces", (yargs) => {
        return yargs
          .help()
          .command(
            "marketplace",
            "Manage plugin marketplaces",
            (yargs) => {
              return yargs
                .help()
                .command(
                  "add <input>",
                  "Add a plugin marketplace (local path, owner/repo, or Git URL)",
                  (yargs) => {
                    return yargs.positional("input", {
                      describe:
                        "Path to local marketplace, GitHub owner/repo, or full Git URL (with optional #ref)",
                      type: "string",
                    });
                  },
                  async (argv) => {
                    const { addMarketplaceCommand } = await import(
                      "./commands/plugin/marketplace.js"
                    );
                    await addMarketplaceCommand(argv as { input: string });
                  },
                )
                .command(
                  "update [name]",
                  "Update registered marketplace(s)",
                  (yargs) => {
                    return yargs.positional("name", {
                      describe: "Name of the marketplace to update",
                      type: "string",
                    });
                  },
                  async (argv) => {
                    const { updateMarketplaceCommand } = await import(
                      "./commands/plugin/marketplace.js"
                    );
                    await updateMarketplaceCommand(argv as { name?: string });
                  },
                )
                .command(
                  "list",
                  "List registered marketplaces",
                  {},
                  async () => {
                    const { listMarketplacesCommand } = await import(
                      "./commands/plugin/marketplace.js"
                    );
                    await listMarketplacesCommand();
                  },
                )
                .demandCommand(1, "Please specify a marketplace subcommand");
            },
            () => {},
          )
          .command(
            "install <plugin>",
            "Install a plugin from a marketplace",
            (yargs) => {
              return yargs
                .positional("plugin", {
                  describe: "Plugin to install (format: name@marketplace)",
                  type: "string",
                })
                .option("scope", {
                  alias: "s",
                  describe: "Scope to enable the plugin in (default: user)",
                  choices: ["user", "project", "local"],
                  type: "string",
                });
            },
            async (argv) => {
              const { installPluginCommand } = await import(
                "./commands/plugin/install.js"
              );
              await installPluginCommand(
                argv as {
                  plugin: string;
                  scope?: Scope;
                },
              );
            },
          )
          .command(
            "list",
            "List all available plugins from marketplaces",
            {},
            async () => {
              const { listPluginsCommand } = await import(
                "./commands/plugin/list.js"
              );
              await listPluginsCommand();
            },
          )
          .command(
            "uninstall <plugin>",
            "Uninstall a plugin from one scope (default: the scope it is enabled in for the current directory)",
            (yargs) => {
              return yargs
                .positional("plugin", {
                  describe: "Plugin to uninstall (format: name@marketplace)",
                  type: "string",
                })
                .option("scope", {
                  alias: "s",
                  describe: "Scope to uninstall from",
                  choices: ["user", "project", "local"],
                  type: "string",
                });
            },
            async (argv) => {
              const { uninstallPluginCommand } = await import(
                "./commands/plugin/uninstall.js"
              );
              await uninstallPluginCommand(
                argv as {
                  plugin: string;
                  scope?: Scope;
                },
              );
            },
          )
          .command(
            "update <plugin>",
            "Update a plugin (uninstall followed by install)",
            (yargs) => {
              return yargs.positional("plugin", {
                describe: "Plugin to update (format: name@marketplace)",
                type: "string",
              });
            },
            async (argv) => {
              const { updatePluginCommand } = await import(
                "./commands/plugin/update.js"
              );
              await updatePluginCommand(argv as { plugin: string });
            },
          );
      })
      .command(
        "daemon",
        "Manage the wave daemon (client subcommands — daemons start on demand, or directly via `wave --daemon <socket>`)",
        (yargs) => {
          return yargs
            .help()
            .command(
              "create",
              "Create a new session hosted by the daemon and print its sessionId and name",
              (yargs) => {
                return yargs
                  .option("name", {
                    describe:
                      "Name for the new session — every subcommand accepts it in place of a sessionId (default: the worktree name, else <workdir basename>-<n>)",
                    type: "string",
                  })
                  .option("workdir", {
                    describe:
                      "Working directory for the new session (default: current directory)",
                    type: "string",
                  })
                  .option("permission-mode", {
                    describe:
                      "Permission mode for the new session (default: bypassPermissions; options: default, bypassPermissions, acceptEdits, plan, dontAsk)",
                    type: "string",
                  })
                  .option("model", {
                    describe:
                      "Model override for the new session (default: configured model)",
                    type: "string",
                  })
                  .option("worktree", {
                    describe:
                      "Create the session in a new git worktree (name optional — auto-generated when omitted)",
                    type: "string",
                  });
              },
              async (argv) => {
                const { daemonCreateCommand, DEFAULT_DAEMON_SOCKET } =
                  await import("./daemon/commands.js");
                await daemonCreateCommand(DEFAULT_DAEMON_SOCKET, {
                  workdir: argv.workdir as string | undefined,
                  permissionMode: argv.permissionMode as string | undefined,
                  model: argv.model as string | undefined,
                  worktree: argv.worktree as string | undefined,
                  name: argv.name as string | undefined,
                });
              },
            )
            .command(
              "list",
              "List sessions hosted by the daemon (in-memory registry)",
              {},
              async () => {
                const { daemonListCommand, DEFAULT_DAEMON_SOCKET } =
                  await import("./daemon/commands.js");
                await daemonListCommand(DEFAULT_DAEMON_SOCKET);
              },
            )
            .command(
              "status <sessionId>",
              "Show a session's progress and recent messages",
              (yargs) => {
                return yargs
                  .positional("sessionId", {
                    describe:
                      "Session hosted by the daemon — its sessionId, a unique id prefix, or its name",
                    type: "string",
                  })
                  .option("lines", {
                    describe:
                      "Number of recent messages to show (0 = status line only)",
                    default: 1,
                    type: "number",
                  });
              },
              async (argv) => {
                const { daemonStatusCommand, DEFAULT_DAEMON_SOCKET } =
                  await import("./daemon/commands.js");
                await daemonStatusCommand(
                  DEFAULT_DAEMON_SOCKET,
                  argv.sessionId as string,
                  argv.lines as number,
                );
              },
            )
            .command(
              "wait <sessionId>",
              "Block until a session goes idle (or waits for approval), then print its final snapshot (exit 0 = idle, 3 = waiting for approval, 1 = error/timeout). Idle = no turn running, no background task/subagent running, nothing queued (same as `wave -p`); a session holding a long-running background task never goes idle, so give it --timeout",
              (yargs) => {
                return yargs
                  .positional("sessionId", {
                    describe:
                      "Session hosted by the daemon — its sessionId, a unique id prefix, or its name",
                    type: "string",
                  })
                  .option("lines", {
                    describe:
                      "Number of recent messages to print on exit (0 = status line only)",
                    default: 1,
                    type: "number",
                  })
                  .option("from-busy", {
                    describe:
                      "Wait until the session has been observed busy at least once before accepting idle (removes the stale-snapshot race right after an async `send`; a running background task also counts as busy)",
                    default: false,
                    type: "boolean",
                  })
                  .option("timeout", {
                    describe:
                      "Seconds to wait before giving up (default: wait forever) — required for sessions with a long-running background task, which never go idle",
                    type: "number",
                  });
              },
              async (argv) => {
                const { daemonWaitCommand, DEFAULT_DAEMON_SOCKET } =
                  await import("./daemon/commands.js");
                await daemonWaitCommand(
                  DEFAULT_DAEMON_SOCKET,
                  argv.sessionId as string,
                  {
                    lines: argv.lines as number,
                    fromBusy: argv.fromBusy as boolean,
                    timeout: argv.timeout as number | undefined,
                  },
                );
              },
            )
            .command(
              "send <sessionId> <message>",
              "Inject a message into a session (async by default; --wait N to get the reply)",
              (yargs) => {
                return yargs
                  .positional("sessionId", {
                    describe:
                      "Session hosted by the daemon — its sessionId, a unique id prefix, or its name",
                    type: "string",
                  })
                  .positional("message", {
                    describe: "Message to send",
                    type: "string",
                  })
                  .option("wait", {
                    describe:
                      "Seconds to wait for the reply and print it (0 = fire-and-forget, the default)",
                    default: 0,
                    type: "number",
                  })
                  .option("now", {
                    describe:
                      "Send now: interrupt the running turn (its unfinished output is discarded), keep the rest of the queue, and start this message immediately — instead of queueing it behind the current turn. Unlike `abort` (which lets the queue resume), no other queued message can jump ahead",
                    default: false,
                    type: "boolean",
                  });
              },
              async (argv) => {
                const { daemonSendCommand, DEFAULT_DAEMON_SOCKET } =
                  await import("./daemon/commands.js");
                await daemonSendCommand(
                  DEFAULT_DAEMON_SOCKET,
                  argv.sessionId as string,
                  argv.message as string,
                  { wait: argv.wait as number, now: argv.now as boolean },
                );
              },
            )
            .command(
              "respond <sessionId> <requestId>",
              "Respond to a pending permission request",
              (yargs) => {
                return yargs
                  .positional("sessionId", {
                    describe:
                      "Session hosting the pending request — its sessionId, a unique id prefix, or its name",
                    type: "string",
                  })
                  .positional("requestId", {
                    describe: "Pending permission request ID",
                    type: "string",
                  })
                  .option("allow", {
                    describe: "Allow the operation",
                    type: "boolean",
                  })
                  .option("deny", {
                    describe: "Deny the operation",
                    type: "boolean",
                  })
                  .option("reason", {
                    describe: "Reason for the decision (deny)",
                    type: "string",
                  })
                  .option("answer", {
                    describe:
                      'AskUserQuestion answers: JSON object of {question: answer} or option numbers per question (e.g. "0" or "1,0")',
                    type: "string",
                  })
                  .option("rule", {
                    describe: "Persist an allowed rule (e.g. Bash(ls))",
                    type: "string",
                  })
                  .option("mode", {
                    describe: "Switch the session's permission mode",
                    type: "string",
                  });
              },
              async (argv) => {
                const { daemonRespondCommand, DEFAULT_DAEMON_SOCKET } =
                  await import("./daemon/commands.js");
                await daemonRespondCommand(
                  DEFAULT_DAEMON_SOCKET,
                  argv.sessionId as string,
                  argv.requestId as string,
                  {
                    allow: argv.allow as boolean | undefined,
                    deny: argv.deny as boolean | undefined,
                    reason: argv.reason as string | undefined,
                    answer: argv.answer as string | undefined,
                    rule: argv.rule as string | undefined,
                    mode: argv.mode as string | undefined,
                  },
                );
              },
            )
            .command(
              "abort <sessionId>",
              "Abort the session's in-flight message generation",
              (yargs) => {
                return yargs.positional("sessionId", {
                  describe:
                    "Session hosted by the daemon — its sessionId, a unique id prefix, or its name",
                  type: "string",
                });
              },
              async (argv) => {
                const { daemonAbortCommand, DEFAULT_DAEMON_SOCKET } =
                  await import("./daemon/commands.js");
                await daemonAbortCommand(
                  DEFAULT_DAEMON_SOCKET,
                  argv.sessionId as string,
                );
              },
            )
            .command(
              "destroy <sessionId>",
              "Destroy a daemon session (idempotent)",
              (yargs) => {
                return yargs
                  .positional("sessionId", {
                    describe:
                      "Session to destroy — its sessionId, a unique id prefix, or its name",
                    type: "string",
                  })
                  .option("remove-worktree", {
                    describe:
                      "Also remove the session's git worktree (resolved via git, removed via protocol removeWorktree) before destroying",
                    type: "boolean",
                  });
              },
              async (argv) => {
                const { daemonDestroyCommand, DEFAULT_DAEMON_SOCKET } =
                  await import("./daemon/commands.js");
                await daemonDestroyCommand(
                  DEFAULT_DAEMON_SOCKET,
                  argv.sessionId as string,
                  {
                    removeWorktree: argv.removeWorktree as boolean | undefined,
                  },
                );
              },
            )
            .command(
              "rename <sessionId> <name>",
              "Give a session a name (or rename it) — names are addressable in every other subcommand",
              (yargs) => {
                return yargs
                  .positional("sessionId", {
                    describe:
                      "Session to rename — its sessionId, a unique id prefix, or its current name",
                    type: "string",
                  })
                  .positional("name", {
                    describe:
                      "New name (single line, at most 64 characters; spaces are allowed)",
                    type: "string",
                  });
              },
              async (argv) => {
                const { daemonRenameCommand, DEFAULT_DAEMON_SOCKET } =
                  await import("./daemon/commands.js");
                await daemonRenameCommand(
                  DEFAULT_DAEMON_SOCKET,
                  argv.sessionId as string,
                  argv.name as string,
                );
              },
            )
            .command(
              "stop",
              "Gracefully stop the daemon (idempotent — no-op when it is not running)",
              {},
              async () => {
                const { daemonStopCommand, DEFAULT_DAEMON_SOCKET } =
                  await import("./daemon/commands.js");
                await daemonStopCommand(DEFAULT_DAEMON_SOCKET);
              },
            )
            .command(
              "restart",
              "Restart the daemon (graceful stop + relaunch; starts one when not running)",
              {},
              async () => {
                const { daemonRestartCommand, DEFAULT_DAEMON_SOCKET } =
                  await import("./daemon/commands.js");
                await daemonRestartCommand(DEFAULT_DAEMON_SOCKET);
              },
            )
            .demandCommand(1, "Please specify a daemon subcommand");
        },
      )
      .command(
        "remote-control [action] [name]",
        "Serve this machine's sessions to a paired phone (via the wave daemon)",
        (yargs) => {
          return yargs
            .positional("action", {
              describe: "on | off | status",
              type: "string",
              default: "status",
            })
            .positional("name", {
              describe: "Label for this machine, shown on the phone",
              type: "string",
            });
        },
        async (argv) => {
          const {
            remoteControlOnCommand,
            remoteControlOffCommand,
            remoteControlStatusCommand,
          } = await import("./remote/remoteControlCommands.js");
          const action = (argv.action as string | undefined) ?? "status";
          if (action === "on") {
            await remoteControlOnCommand(argv.name as string | undefined);
          } else if (action === "off") {
            await remoteControlOffCommand();
          } else if (action === "status") {
            await remoteControlStatusCommand();
          } else {
            console.error(`Unknown remote-control action: ${action}`);
            console.error("Usage: wave remote-control [on|off|status] [name]");
            process.exit(1);
          }
        },
      )
      .command(
        "mcp [action] [name]",
        "Authorize (or forget) a remote MCP server — OAuth outside a session",
        (yargs) => {
          return yargs
            .positional("action", {
              describe: "login | logout",
              type: "string",
            })
            .positional("name", {
              describe: "MCP server name, as declared in .mcp.json",
              type: "string",
            })
            .option("browser", {
              describe: "Open the authorization URL in a browser",
              type: "boolean",
              default: true,
            })
            .option("timeout", {
              describe: "Give up after this many seconds",
              type: "number",
            })
            .option("force", {
              describe:
                "login: authorize again even if credentials are already stored (for a token the server no longer accepts)",
              type: "boolean",
              default: false,
            })
            .help();
        },
        async (argv) => {
          const { mcpLoginCommand, mcpLogoutCommand } = await import(
            "./commands/mcp.js"
          );
          const action = argv.action as string | undefined;
          const name = argv.name as string | undefined;
          if (action !== "login" && action !== "logout") {
            console.error(
              "Usage: wave mcp login <name> | wave mcp logout <name>",
            );
            process.exit(1);
          }
          if (!name) {
            console.error(`Usage: wave mcp ${action} <name>`);
            process.exit(1);
          }
          if (action === "login") {
            // A negative or NaN `--timeout` reaches `setTimeout` as a negative
            // delay, which fires immediately: the login would fail at once with
            // "等待授权超时（-5 秒）" instead of saying the flag is wrong.
            const timeoutSeconds = argv.timeout as number | undefined;
            if (
              timeoutSeconds !== undefined &&
              (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0)
            ) {
              console.error("--timeout must be a number of seconds, 0 or more");
              process.exit(1);
            }
            await mcpLoginCommand(name, {
              noBrowser: argv.browser === false,
              timeoutSeconds,
              force: argv.force === true,
            });
          } else {
            await mcpLogoutCommand(name);
          }
        },
      )
      .command(
        "update",
        "Update WAVE Code to the latest version",
        {},
        async () => {
          const { updateCommand } = await import("./commands/update.js");
          await updateCommand();
        },
      )
      .version()
      .alias("v", "version")
      .example("$0", "Start CLI with default settings")
      .example("$0 --restore session_123", "Restore specific session")
      .example("$0 --continue", "Continue from last session")
      .example("$0 --print 'Hello'", "Send message in print mode")

      .help("h")
      .recommendCommands()
      .strict()
      .parseAsync();

    const parseTools = (tools: string | undefined): string[] | undefined => {
      if (tools === undefined || tools === "default") return undefined;
      if (tools === "") return [];

      // Improved parsing to handle commas inside parentheses
      const result: string[] = [];
      let current = "";
      let depth = 0;
      for (let i = 0; i < tools.length; i++) {
        const char = tools[i];
        if (char === "(") depth++;
        else if (char === ")") depth--;

        if (char === "," && depth === 0) {
          result.push(current.trim());
          current = "";
        } else {
          current += char;
        }
      }
      if (current.trim()) {
        result.push(current.trim());
      }
      return result;
    };

    const tools = parseTools(argv.tools as string | undefined);
    const allowedTools = parseTools(argv.allowedTools as string | undefined);
    const disallowedTools = parseTools(
      argv.disallowedTools as string | undefined,
    );

    // Parse MCP server configuration from --mcp-config JSON string
    let mcpServers:
      | Record<string, import("wave-agent-sdk").McpServerConfig>
      | undefined;
    if (argv.mcpConfig) {
      try {
        const parsed = JSON.parse(argv.mcpConfig as string);
        mcpServers = parsed.mcpServers || parsed;
      } catch {
        console.error("Failed to parse --mcp-config as JSON");
        process.exit(1);
      }
    }

    // Resolve plugin directories to absolute paths before any worktree logic
    const pluginDirs = (argv.pluginDir as string[] | undefined)?.map((dir) =>
      path.resolve(originalCwd, dir),
    );

    let skillsSources: SkillSource[] | undefined;
    try {
      skillsSources = parseSkillSourcesFlag(argv.skillsSources);
    } catch (error) {
      // 与 Claude Code 的 `Invalid setting source: … Valid options are: …` 同口径：
      // 不认识的来源直接报错退出，不静默降级成「全加载」。
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }

    // 两个解析都是「写错就启动即报错」，理由同上一段：评测脚本最怕的是开关看着
    // 生效、其实被静默吞掉。
    let maxTurns: number | undefined;
    let skillsAllowlist: string[] | undefined;
    try {
      maxTurns = parseMaxTurnsFlag(argv.maxTurns);
      skillsAllowlist = parseSkillsFlag(argv.skills);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }

    // 这几个开关只在 print 模式有意义：别处的 stdout 属于 Ink UI，静默接受等于
    // 让人以为它生效了。`--verbose` 是例外——它本来就是给从 Claude Code 抄来的
    // 命令行兜底的，任何模式都接受且什么都不做。
    if (argv.print === undefined) {
      const offending = [
        ["--max-turns", argv.maxTurns !== undefined],
        ["--include-partial-messages", argv.includePartialMessages === true],
        ["--skills", argv.skills !== undefined],
        ["--no-session-persistence", argv.sessionPersistence === false],
      ].find(([, given]) => given);
      if (offending) {
        console.error(`${offending[0]} requires print mode (-p).`);
        process.exit(1);
      }
    } else {
      // 同 Claude Code：部分消息就是「流式事件的出口」，不给流式格式就没有意义。
      if (
        argv.includePartialMessages === true &&
        argv.outputFormat !== "stream-json"
      ) {
        console.error(
          "--include-partial-messages requires print mode with --output-format stream-json.",
        );
        process.exit(1);
      }
      // 有意收紧（CC 允许这种组合）：恢复了却不落盘是半截语义，宁可启动即拒。
      if (
        argv.sessionPersistence === false &&
        (argv.restore !== undefined || argv.continue === true)
      ) {
        console.error(
          "--no-session-persistence cannot be combined with --restore or --continue.",
        );
        process.exit(1);
      }
    }

    let worktreeSession: WorktreeSession | undefined;
    if (
      argv.worktree !== undefined ||
      process.argv.includes("-w") ||
      process.argv.includes("--worktree")
    ) {
      let name = argv.worktree as string | undefined;
      if (!name || name === "") {
        name = generateRandomName();
      }
      const baseRef = loadMergedWaveConfig(originalCwd)?.worktree?.baseRef;
      worktreeSession = await createWorktree(name, originalCwd, { baseRef });

      // Note: the full worktree session (originalCwd etc.) is injected into the
      // agent's DI container after the agent is created in useChat.tsx. This keeps
      // worktree state per-session instead of process-global.
    }

    const workdir = worktreeSession?.path || originalCwd;

    if (worktreeSession) {
      process.chdir(workdir);
    }

    // Handle restore session command
    if (
      argv.restore === "" ||
      (process.argv.includes("-r") && argv.restore === undefined) ||
      (process.argv.includes("--restore") && argv.restore === undefined)
    ) {
      // Interactive session selection
      const { startSessionSelectorCli } = await import(
        "./session-selector-cli.js"
      );
      const { listWorktrees } = await import("./utils/worktree.js");
      const worktreePaths = await listWorktrees(process.cwd());
      const selection = await startSessionSelectorCli({
        workdir,
        worktreePaths,
      });
      if (!selection) {
        return;
      }

      // Resume a session from a sibling worktree of the same repo — chdir into
      // that worktree so the agent's workdir matches the session's origin
      // (mirrors Claude Code's worktree resume; projectRoot is not set, so
      // skills/history stay anchored to the original project).
      let resumeWorkdir = workdir;
      if (selection.resumeWorkdir) {
        resumeWorkdir = selection.resumeWorkdir;
        process.chdir(resumeWorkdir);
      }

      // Continue with the selected session
      return startCli({
        restoreSessionId: selection.sessionId,
        bypassPermissions: argv.dangerouslySkipPermissions as boolean,
        permissionMode: argv.permissionMode as PermissionMode | undefined,
        pluginDirs,
        skillsSources,
        tools,
        allowedTools,
        disallowedTools,
        worktreeSession,
        workdir: resumeWorkdir,
        originalCwd,
        version,
        model: argv.model as string | undefined,
        mcpServers,
      });
    }

    // --output-format only means anything for a print-mode run: anywhere else
    // stdout is the Ink UI, so a JSON request there would silently do nothing.
    // (`text` is the default, so an explicit `text` is not an error — and
    // subcommands may not carry the flag at all.)
    if (
      argv.print === undefined &&
      argv.outputFormat !== undefined &&
      argv.outputFormat !== "text"
    ) {
      console.error(
        `--output-format ${argv.outputFormat} requires print mode (-p).`,
      );
      process.exit(1);
    }

    // Validate an explicitly-specified restore ID before entering the CLI —
    // sessionExistsAnywhere scans every project dir as a fallback, so a miss
    // here means the session truly does not exist. Fail fast with a clear
    // error instead of silently starting a fresh session. It is a yes/no
    // question, so it does not read the transcript: the CLI loads the session
    // for real a moment later.
    if (
      typeof argv.restore === "string" &&
      argv.restore !== "" &&
      !argv.print
    ) {
      const { sessionExistsAnywhere } = await import("wave-agent-sdk");
      const exists = await sessionExistsAnywhere(argv.restore, workdir);
      if (!exists) {
        console.error(`Session ${argv.restore} not found on disk.`);
        process.exit(1);
      }
    }

    // Handle print mode directly
    if (argv.print !== undefined) {
      const { startPrintCli } = await import("./print-cli.js");
      return startPrintCli({
        restoreSessionId: argv.restore as string | undefined,
        continueLastSession: argv.continue as boolean | undefined,
        message: argv.print,
        outputFormat: argv.outputFormat as "text" | "json" | "stream-json",
        maxTurns,
        includePartialMessages: argv.includePartialMessages === true,
        skillsAllowlist,
        persistSession: argv.sessionPersistence !== false,
        bypassPermissions: argv.dangerouslySkipPermissions as
          | boolean
          | undefined,
        permissionMode: argv.permissionMode as PermissionMode | undefined,
        pluginDirs,
        skillsSources,
        tools,
        allowedTools,
        disallowedTools,
        worktreeSession,
        workdir,
        originalCwd,
        version,
        model: argv.model as string | undefined,
        mcpServers,
      });
    }

    // Handle stdio mode
    if (argv.stdio) {
      const { startStdioCli } = await import("./stdio-cli.js");
      return startStdioCli();
    }

    // Handle daemon mode (remote background sessions)
    if (typeof argv.daemon === "string") {
      const { startDaemonCli } = await import("./daemon-cli.js");
      return startDaemonCli(argv.daemon);
    }

    await startCli({
      restoreSessionId: argv.restore as string | undefined,
      continueLastSession: argv.continue as boolean | undefined,
      bypassPermissions: argv.dangerouslySkipPermissions as boolean | undefined,
      permissionMode: argv.permissionMode as PermissionMode | undefined,
      pluginDirs,
      skillsSources,
      tools,
      allowedTools,
      disallowedTools,
      worktreeSession,
      workdir,
      originalCwd,
      version,
      model: argv.model as string | undefined,
      mcpServers,
    });
  } catch (error) {
    console.error("Failed to start WAVE Code:", error);
    process.exit(1);
  }
}

// Export CLI function
export { startCli } from "./cli.js";

// Export logger
export { logger } from "./utils/logger.js";

// Export clipboard utilities
export {
  readClipboardImage,
  cleanupTempImage,
  hasClipboardImage,
  type ClipboardImageResult,
} from "./utils/clipboard.js";

// Execute main function if this file is run directly. Compare via
// pathToFileURL: on Windows process.argv[1] keeps backslashes while
// import.meta.url is a forward-slash file:// URL, so a naive string
// concatenation never matches and main() silently never runs.
const entryFile = process.argv[1];
if (
  entryFile &&
  pathToFileURL(path.resolve(entryFile)).href === import.meta.url
) {
  main().catch((error) => {
    console.error("Failed to start WAVE Code:", error);
    process.exit(1);
  });
}
