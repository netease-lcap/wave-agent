import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isPathInside } from "./pathSafety.js";
import { toWindowsPath } from "./path.js";

/**
 * Resolve an additional-directory config entry to an absolute path.
 * Supports `~` / `~/` prefixes (expanded against the user home directory,
 * aligned with Claude Code's expandPath) alongside absolute paths and paths
 * relative to the working directory.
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

/**
 * Outcome of asking whether a directory can be added to the Safe Zone.
 *
 * Mirrors Claude Code's `validateDirectoryForWorkspace` (commands/add-dir/
 * validation.ts) case for case: the CLI only needs the verdict and the paths
 * that go into the message, so the shape carries no wording.
 */
export type AddDirectoryResult =
  | { resultType: "success"; absolutePath: string }
  | { resultType: "emptyPath" }
  | {
      resultType: "pathNotFound";
      directoryPath: string;
      absolutePath: string;
    }
  | {
      resultType: "notADirectory";
      directoryPath: string;
      absolutePath: string;
    }
  | {
      resultType: "alreadyInWorkingDirectory";
      directoryPath: string;
      workingDir: string;
    };

/**
 * A directory that cannot be stat'ed for one of these reasons is reported as
 * "not found" instead of throwing — an inaccessible entry must not break the
 * command, and the user's fix is the same in every case.
 */
const NOT_FOUND_ERRNOS = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);

/**
 * Check whether `directoryPath` can be added to the Safe Zone.
 *
 * Order matters and follows Claude Code: an empty argument, then a stat (so a
 * missing path is reported as such), then "already reachable" against the
 * session's working directories. `workingDirectories` is the additional
 * directories already in force — the caller passes the effective set, this
 * module does not read configuration.
 */
export async function validateAdditionalDirectory(
  directoryPath: string,
  options: {
    workdir: string;
    workingDirectories?: string[];
  },
): Promise<AddDirectoryResult> {
  const trimmed = directoryPath.trim();
  if (!trimmed) {
    return { resultType: "emptyPath" };
  }

  const absolutePath = resolveAdditionalDirectory(trimmed, options.workdir);

  let stats: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stats = await fs.stat(absolutePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code && NOT_FOUND_ERRNOS.has(code)) {
      return { resultType: "pathNotFound", directoryPath, absolutePath };
    }
    throw error;
  }

  if (!stats.isDirectory()) {
    return { resultType: "notADirectory", directoryPath, absolutePath };
  }

  // Already reachable means "adding it changes nothing": the working
  // directory itself, or something below an existing additional directory.
  const seen = new Set<string>();
  for (const workingDir of [
    options.workdir,
    ...(options.workingDirectories ?? []),
  ]) {
    const comparable = path.resolve(toWindowsPath(workingDir));
    if (seen.has(comparable)) continue;
    seen.add(comparable);
    if (isPathInside(toWindowsPath(absolutePath), comparable)) {
      return {
        resultType: "alreadyInWorkingDirectory",
        directoryPath,
        workingDir: comparable,
      };
    }
  }

  return { resultType: "success", absolutePath };
}
