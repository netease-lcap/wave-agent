import { DEEP_RESEARCH_WORKFLOW_SCRIPT } from "./deep-research.js";

/**
 * Declarative capability prerequisite a built-in workflow can depend on.
 *
 * Prerequisites describe the session environment the script needs, not a fixed
 * availability verdict: the registry evaluates them dynamically on every
 * resolve/list call, so a switch flipped (or a server 404 remembered) after the
 * module loads still takes effect.
 */
export type BuiltinWorkflowRequirement = "web-search";

/** One bundled workflow: its script plus the prerequisites a session must meet. */
export interface BuiltinWorkflowDescriptor {
  script: string;
  requires?: readonly BuiltinWorkflowRequirement[];
}

/**
 * Built-in workflow descriptors, keyed by their bare invocation name.
 *
 * Built-ins are the lowest-precedence bare-name source: project/user library
 * scripts with the same name resolve first and are not subject to a built-in's
 * prerequisites, and plugin workflows stay namespaced as `<plugin>:<name>`.
 * A built-in whose `requires` are unmet is unavailable (omitted from listings
 * and reported with its reason) rather than silently running without the
 * capability. See `workflowRegistry.ts`.
 */
export const BUILTIN_WORKFLOWS: Record<string, BuiltinWorkflowDescriptor> = {
  "deep-research": {
    script: DEEP_RESEARCH_WORKFLOW_SCRIPT,
    requires: ["web-search"],
  },
};
