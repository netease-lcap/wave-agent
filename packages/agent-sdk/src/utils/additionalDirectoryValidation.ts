import os from "node:os";
import path from "node:path";

/**
 * Resolve an additional-directory config entry to an absolute path.
 * Supports `~` / `~/` prefixes (expanded against the user home directory,
 * aligned with Claude Code's expandPath) alongside absolute paths and paths
 * relative to the working directory.
 *
 * The list itself lives in `permissions.additionalDirectories` (settings.json,
 * local or managed): the Safe Zone check, the system prompt, the sandbox
 * writable set and skill discovery all resolve their entries through here so a
 * given entry always means the same directory everywhere.
 */
export function resolveAdditionalDirectory(
  dir: string,
  workdir: string | undefined,
): string {
  if (dir === "~" || dir.startsWith("~/")) {
    const expanded =
      dir === "~" ? os.homedir() : path.join(os.homedir(), dir.slice(2));
    return path.resolve(expanded);
  }
  if (workdir && !path.isAbsolute(dir)) {
    return path.resolve(workdir, dir);
  }
  return path.resolve(dir);
}
