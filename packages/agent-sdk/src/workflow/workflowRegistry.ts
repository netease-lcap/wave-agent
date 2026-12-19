import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginWorkflow } from "../types/plugins.js";
import type { WorkflowMeta } from "./types.js";
import { parseScript } from "./scriptRuntime.js";
import {
  BUILTIN_WORKFLOWS,
  type BuiltinWorkflowRequirement,
} from "../builtin/workflows/index.js";
import {
  isWebSearchAvailable,
  isWebSearchEnabledBySettings,
} from "../services/webSearchAvailability.js";
import { logger } from "../utils/globalLogger.js";

/** Where a named workflow script came from. */
export type WorkflowSource = "built-in" | "plugin" | "project" | "user";

/** Scope of the on-disk script library. */
export type WorkflowLibraryScope = "project" | "user";

/** Directory name used by both library scopes (`<…>/.wave/workflows`). */
export const WORKFLOW_LIBRARY_DIR_NAME = "workflows";

/** File extension accepted for library and plugin scripts (same as Claude Code). */
export const WORKFLOW_SCRIPT_EXTENSION = ".js";

/** A script reachable by name — a built-in, a plugin, or the on-disk library. */
export interface NamedWorkflow {
  /** Invocation name: `<plugin>:<name>` for plugins, the bare name otherwise. */
  name: string;
  description: string;
  source: WorkflowSource;
  /** Absolute path of the script file; absent for `source: "built-in"`. */
  path?: string;
  /** Inline script source; present only for `source: "built-in"`. */
  script?: string;
  meta?: WorkflowMeta;
  /** Owning plugin, present only when `source` is `"plugin"`. */
  pluginName?: string;
}

/**
 * Canonicalize a user-supplied workflow name into a file stem, verbatim from
 * Claude Code: lowercase, runs of non-alphanumerics collapse to `-`, trim, and
 * fall back to `workflow` when nothing survives.
 */
export function sanitizeWorkflowName(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "workflow"
  );
}

/**
 * Split an invocation name into its namespace and bare name. A name without `:`
 * resolves against the on-disk library; one with `:` resolves against plugins
 * (`<pluginName>:<name>`, the same convention skills/agents/commands use).
 */
export function parseWorkflowName(name: string): {
  pluginName?: string;
  bareName: string;
} {
  const separator = name.indexOf(":");
  if (separator === -1) {
    return { bareName: name };
  }
  return {
    pluginName: name.slice(0, separator),
    bareName: name.slice(separator + 1),
  };
}

/**
 * The single "name → script" resolution step shared by the three script entry
 * points. Plugins are the first source; the on-disk library (`project` then
 * `user`) is resolved lazily by checking the filesystem, so a script saved in
 * this session is usable immediately without any directory scan or watcher.
 * Built-in workflows are the last bare-name fallback, so a project/user script
 * with the same name wins and an unreadable override falls back to the built-in.
 *
 * Runs are not scoped by this registry — only script *sources* are, so
 * `resumeFromRunId` stays same-session only.
 */
export class WorkflowRegistry {
  private pluginWorkflows = new Map<string, NamedWorkflow>();

  constructor(private readonly workdir: string) {}

  /**
   * Register a plugin's workflows under `<pluginName>:<name>`. The file stem is
   * the invocation name; `meta.name` is display-only.
   */
  registerPluginWorkflows(
    pluginName: string,
    workflows: PluginWorkflow[],
  ): void {
    for (const workflow of workflows) {
      const name = `${pluginName}:${workflow.name}`;
      this.pluginWorkflows.set(name, {
        name,
        description: workflow.description,
        source: "plugin",
        path: workflow.path,
        meta: workflow.meta,
        pluginName,
      });
    }
  }

  /** Drop every workflow contributed by a plugin. */
  unregisterPluginWorkflows(pluginName: string): void {
    const prefix = `${pluginName}:`;
    for (const key of [...this.pluginWorkflows.keys()]) {
      if (key.startsWith(prefix)) {
        this.pluginWorkflows.delete(key);
      }
    }
  }

  /** Absolute directory of one library scope. */
  libraryDir(scope: WorkflowLibraryScope): string {
    return scope === "project"
      ? join(this.workdir, ".wave", WORKFLOW_LIBRARY_DIR_NAME)
      : join(homedir(), ".wave", WORKFLOW_LIBRARY_DIR_NAME);
  }

  /** Absolute file path a script saved under `name` + `scope` would occupy. */
  libraryPath(name: string, scope: WorkflowLibraryScope): string {
    return join(
      this.libraryDir(scope),
      `${sanitizeWorkflowName(name)}${WORKFLOW_SCRIPT_EXTENSION}`,
    );
  }

  /** Resolve a bare name through the on-disk library, project then user. */
  private findLibraryWorkflow(scriptName: string): NamedWorkflow | undefined {
    for (const scope of ["project", "user"] as const) {
      const path = this.libraryPath(scriptName, scope);
      if (!existsSync(path)) {
        continue;
      }
      const parsed = readLibraryScript(path);
      if (!parsed) {
        continue;
      }
      return {
        name: scriptName,
        description: parsed.meta.description,
        source: scope,
        path,
        meta: parsed.meta,
      };
    }
    return undefined;
  }

  /**
   * Resolve an invocation name to its script. `<plugin>:<name>` → plugin
   * registry; a bare name → `project` library, then `user` library, then a
   * built-in workflow whose declared prerequisites the session meets.
   */
  resolve(name: string): NamedWorkflow | undefined {
    const { pluginName, bareName } = parseWorkflowName(name);
    if (pluginName !== undefined) {
      return this.pluginWorkflows.get(`${pluginName}:${bareName}`);
    }

    const scriptName = sanitizeWorkflowName(bareName);
    const library = this.findLibraryWorkflow(scriptName);
    if (library) {
      return library;
    }

    const builtin = listBuiltinWorkflows().find(
      (entry) => entry.workflow.name === scriptName,
    );
    if (!builtin || builtinUnavailableReason(builtin, this.workdir)) {
      return undefined;
    }
    return builtin.workflow;
  }

  /**
   * Why a bare name that would otherwise resolve to a built-in is unavailable.
   *
   * Only built-ins are gated by prerequisites: a project/user script with the
   * same name shadows the built-in and resolves normally, and a name that does
   * not exist returns undefined so callers can tell "not found" apart from
   * "blocked".
   */
  unavailableReason(name: string): string | undefined {
    const { pluginName, bareName } = parseWorkflowName(name);
    if (pluginName !== undefined) {
      return undefined;
    }

    const scriptName = sanitizeWorkflowName(bareName);
    if (this.findLibraryWorkflow(scriptName)) {
      return undefined;
    }

    const builtin = listBuiltinWorkflows().find(
      (entry) => entry.workflow.name === scriptName,
    );
    if (!builtin) {
      return undefined;
    }
    return builtinUnavailableReason(builtin, this.workdir);
  }

  /** Every resolvable name: plugin entries, both library scopes, and built-ins. */
  list(): NamedWorkflow[] {
    const sourced = new Map<string, NamedWorkflow>(this.pluginWorkflows);

    for (const scope of ["project", "user"] as const) {
      for (const file of listLibraryFiles(this.libraryDir(scope))) {
        const name = file.slice(0, -WORKFLOW_SCRIPT_EXTENSION.length);
        // Project wins over user for the same bare name.
        if (sourced.has(name)) {
          continue;
        }
        const parsed = readLibraryScript(join(this.libraryDir(scope), file));
        if (!parsed) {
          continue;
        }
        sourced.set(name, {
          name,
          description: parsed.meta.description,
          source: scope,
          path: join(this.libraryDir(scope), file),
          meta: parsed.meta,
        });
      }
    }

    // Built-ins are listed last in precedence: a plugin or library entry with
    // the same name shadows the built-in instead of colliding with it.
    const entries = new Map<string, NamedWorkflow>();
    for (const builtin of listBuiltinWorkflows()) {
      const { workflow } = builtin;
      if (sourced.has(workflow.name)) {
        continue;
      }
      if (builtinUnavailableReason(builtin, this.workdir)) {
        continue;
      }
      entries.set(workflow.name, workflow);
    }
    for (const [name, entry] of sourced) {
      entries.set(name, entry);
    }

    return [...entries.values()];
  }

  /** Sorted names of everything resolvable, for "did you mean" error text. */
  availableNames(): string[] {
    return this.list()
      .map((entry) => entry.name)
      .sort();
  }
}

interface CachedBuiltinWorkflow {
  workflow: NamedWorkflow;
  requires?: readonly BuiltinWorkflowRequirement[];
}

let builtinCache: CachedBuiltinWorkflow[] | undefined;

type RequirementVerdict =
  | { available: true }
  | { available: false; reason: string };

/**
 * Evaluate one declarative prerequisite against the live session state. This
 * deliberately runs per resolve/list call instead of inside the parse cache:
 * `enableWebSearch` can change through settings or remote push, and a server
 * 404 is remembered at runtime, so both are dynamic facts.
 */
function checkBuiltinRequirement(
  requirement: BuiltinWorkflowRequirement,
  workdir: string,
): RequirementVerdict {
  switch (requirement) {
    case "web-search":
      if (!isWebSearchEnabledBySettings(workdir)) {
        return {
          available: false,
          reason:
            "WebSearch is off in this workspace (set enableWebSearch: true to enable it).",
        };
      }
      if (!isWebSearchAvailable()) {
        return {
          available: false,
          reason: "WebSearch is not available on this server.",
        };
      }
      return { available: true };
    default: {
      const unknown: never = requirement;
      throw new Error(
        `Unknown built-in workflow requirement: ${String(unknown)}`,
      );
    }
  }
}

/** First unmet prerequisite's explanation, or undefined when all are met. */
function builtinUnavailableReason(
  builtin: CachedBuiltinWorkflow,
  workdir: string,
): string | undefined {
  for (const requirement of builtin.requires ?? []) {
    const verdict = checkBuiltinRequirement(requirement, workdir);
    if (!verdict.available) {
      return verdict.reason;
    }
  }
  return undefined;
}

/**
 * Parse the bundled workflow scripts once per process. The script ships as a
 * TypeScript string in the SDK, so no filesystem materialization is needed to
 * resolve or run it. This caches only static script/meta/requires data —
 * prerequisite availability is evaluated per call at merge time.
 */
function listBuiltinWorkflows(): CachedBuiltinWorkflow[] {
  if (builtinCache) {
    return builtinCache;
  }
  const entries = new Map<string, CachedBuiltinWorkflow>();
  for (const [rawName, descriptor] of Object.entries(BUILTIN_WORKFLOWS)) {
    const name = sanitizeWorkflowName(rawName);
    try {
      const { meta } = parseScript(descriptor.script);
      if (name !== rawName) {
        logger?.warn(
          `Built-in workflow key "${rawName}" is not canonical; registered as "${name}"`,
        );
      }
      entries.set(name, {
        workflow: {
          name,
          description: meta.description,
          source: "built-in",
          script: descriptor.script,
          meta,
        },
        requires: descriptor.requires,
      });
    } catch (error) {
      logger?.warn(
        `Skipping built-in workflow ${rawName}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  builtinCache = [...entries.values()];
  return builtinCache;
}

/** Read and parse one library script; an unusable file is skipped, not thrown. */
function readLibraryScript(
  scriptPath: string,
): { meta: WorkflowMeta } | undefined {
  try {
    const script = readFileSync(scriptPath, "utf-8");
    return { meta: parseScript(script).meta };
  } catch (error) {
    logger?.warn(
      `Skipping workflow script ${scriptPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

/** `*.js` files directly inside a library directory. */
function listLibraryFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() && entry.name.endsWith(WORKFLOW_SCRIPT_EXTENSION),
      )
      .map((entry) => entry.name)
      .sort();
  } catch {
    // A missing library directory is the normal state, not an error.
    return [];
  }
}
