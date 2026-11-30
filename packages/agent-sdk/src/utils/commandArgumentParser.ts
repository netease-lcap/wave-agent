/**
 * Command Argument Parser
 *
 * Provides parameter substitution for custom slash commands similar to Claude's system:
 * - $ARGUMENTS: All arguments as a single string
 * - $1, $2, $3, etc.: Individual positional arguments
 * - $name: The i-th argument for the i-th name declared in frontmatter `arguments`
 * - \\$name: A literal `$name`, not a placeholder
 * - Supports quoted arguments with spaces
 * - Handles escaped quotes within arguments
 */

/**
 * Parse command arguments from a string, respecting quotes
 */
export function parseCommandArguments(argsString: string): string[] {
  if (!argsString.trim()) {
    return [];
  }

  const args: string[] = [];
  let current = "";
  let inQuotes = false;
  let quoteChar = "";
  let escaped = false;

  for (let i = 0; i < argsString.length; i++) {
    const char = argsString[i];
    const nextChar = argsString[i + 1];

    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }

    if (char === "\\") {
      // Handle escape sequences
      if (inQuotes && (nextChar === quoteChar || nextChar === "\\")) {
        escaped = true;
        continue;
      }
      current += char;
      continue;
    }

    if (!inQuotes && (char === '"' || char === "'")) {
      // Start quoted string
      inQuotes = true;
      quoteChar = char;
      continue;
    }

    if (inQuotes && char === quoteChar) {
      // End quoted string
      inQuotes = false;
      quoteChar = "";
      continue;
    }

    if (!inQuotes && /\s/.test(char)) {
      // Whitespace outside quotes - end current argument
      if (current) {
        args.push(current);
        current = "";
      }
      continue;
    }

    current += char;
  }

  // Add final argument if any
  if (current) {
    args.push(current);
  }

  return args;
}

/** A `$` the author escaped as `\\$`: parked while substituting, put back afterwards. */
const LITERAL_DOLLAR = "\uFFFF";

/** The ceiling Claude Code puts on declared names: 64 of them, each at most 64 characters. */
const MAX_ARGUMENT_NAMES = 64;
const MAX_ARGUMENT_NAME_LENGTH = 64;

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The names a body may use as `$name`, from frontmatter `arguments` — a YAML
 * list or a whitespace/comma separated string. Empty and purely numeric
 * entries are dropped (a numeric name would collide with `$1`), as are names
 * too long to be a sane placeholder; the first 64 survive, like Claude Code.
 */
export function normalizeCommandArgumentNames(value: unknown): string[] {
  const entries: unknown[] = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",").flatMap((part) => part.split(/\s+/))
      : [];
  const names: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const name = entry.trim();
    if (
      name === "" ||
      /^\d+$/.test(name) ||
      name.length > MAX_ARGUMENT_NAME_LENGTH ||
      names.includes(name)
    ) {
      continue;
    }
    names.push(name);
    if (names.length >= MAX_ARGUMENT_NAMES) break;
  }
  return names;
}

/**
 * Substitute command parameters in content.
 *
 * `argumentNames` is the frontmatter `arguments` list, in declaration order:
 * its i-th name reads the i-th argument. Names are matched longest first so a
 * name that is a prefix of another cannot cut it, and the lookahead keeps
 * `$system[0]` / `$systems` out of a `$system` substitution.
 */
export function substituteCommandParameters(
  content: string,
  argsString: string,
  argumentNames: unknown = [],
): string {
  const names = normalizeCommandArgumentNames(argumentNames);
  const isParked = content.includes("\\$");
  const parked = isParked
    ? content.replace(/\uFFFF/g, "\uFFFD").replace(/\\\$/g, LITERAL_DOLLAR)
    : content;

  if (!hasParameterPlaceholders(parked, names)) {
    if (!argsString.trim()) {
      return restoreLiteralDollars(parked, isParked);
    }
    const separator = parked && !/\s$/.test(parked) ? " " : "";
    return restoreLiteralDollars(
      `${parked}${separator}${argsString}`,
      isParked,
    );
  }

  const args = parseCommandArguments(argsString);

  let result = parked;

  // Every replacement goes through a function: a value holding `$&` or `$'` is
  // data to be pasted, not a pattern for the next `String.replace`.
  result = result.replace(/\$ARGUMENTS/g, () => argsString);

  const ordered = names
    .map((name, index) => ({ name, index }))
    .sort((a, b) => b.name.length - a.name.length);
  for (const { name, index } of ordered) {
    const pattern = new RegExp(`\\$${escapeRegExp(name)}(?![\\[\\w])`, "g");
    result = result.replace(pattern, () => args[index] ?? "");
  }

  // Replace positional parameters $1, $2, etc.
  // Sort by parameter number (descending) to avoid replacing $10 with $1 + "0"
  const positionalParams = [...result.matchAll(/\$(\d+)/g)]
    .map((match) => parseInt(match[1], 10))
    .filter((value, index, array) => array.indexOf(value) === index) // unique
    .sort((a, b) => b - a); // descending order

  for (const paramNum of positionalParams) {
    const paramValue = args[paramNum - 1] || ""; // Arrays are 0-indexed, params are 1-indexed
    const paramRegex = new RegExp(`\\$${paramNum}`, "g");
    result = result.replace(paramRegex, () => paramValue);
  }

  return restoreLiteralDollars(result, isParked);
}

/** Put a parked `\\$` back as the literal `$` the author wrote. */
function restoreLiteralDollars(content: string, isParked: boolean): string {
  return isParked ? content.replace(/\uFFFF/g, "$") : content;
}

/**
 * Extract command name and arguments from a slash command input
 * Example: "/fix-issue 123 high-priority" -> { command: "fix-issue", args: "123 high-priority" }
 */
export function parseSlashCommandInput(input: string): {
  command: string;
  args: string;
} {
  const trimmed = input.trim();

  if (!trimmed.startsWith("/")) {
    throw new Error("Input must start with /");
  }

  const withoutSlash = trimmed.substring(1);
  const firstSpaceIndex = withoutSlash.indexOf(" ");

  if (firstSpaceIndex === -1) {
    // No arguments
    return {
      command: withoutSlash,
      args: "",
    };
  }

  return {
    command: withoutSlash.substring(0, firstSpaceIndex),
    args: withoutSlash.substring(firstSpaceIndex + 1).trim(),
  };
}

/**
 * Check if content contains parameter placeholders — a numbered one, or one of
 * the names `arguments` declared. An undeclared `$deploy` is plain text, not a
 * placeholder, so a body is never rewritten on a name nobody declared.
 */
export function hasParameterPlaceholders(
  content: string,
  argumentNames: unknown = [],
): boolean {
  if (/\$(?:ARGUMENTS|\d+)/.test(content)) {
    return true;
  }
  return normalizeCommandArgumentNames(argumentNames).some((name) =>
    new RegExp(`\\$${escapeRegExp(name)}(?![\\[\\w])`).test(content),
  );
}

/**
 * Get all parameter placeholders used in content
 */
export function getUsedParameterPlaceholders(content: string): string[] {
  const matches = content.match(/\$(?:ARGUMENTS|\d+)/g);
  return matches ? [...new Set(matches)] : [];
}
