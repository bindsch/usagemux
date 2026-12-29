import { readFileSync } from "node:fs";

import { CodexBarBackend, type UsageBackend } from "./backend";
import { createDefaultCache, type StoredCache, type UsageCache } from "./cache";
import {
  CLIENT_TIMEOUT_MS,
  MAX_TIMEOUT_SECONDS,
  SUPPORTED_CLIENTS,
  isSupportedClient,
  type Client,
} from "./clients";
import { formatSnapshotJson, formatSnapshotText, escapeForTerminal } from "./format";
import { createSnapshot, determineExitCode } from "./snapshot";
import { REFRESH_TIMEOUT_MS, createStoredSnapshot } from "./stored";

const USAGE_EXIT_CODE = 64;
const UNEXPECTED_EXIT_CODE = 1;
const PACKAGE_VERSION = readPackageVersion();

export const HELP_TEXT = `Usage:
  usagemux snapshot [--client <client> ... | --all] [--format json|text] [--timeout <seconds>] [--fresh | --cached]
  usagemux --help | -h
  usagemux snapshot --help | -h
  usagemux --version | -v

Options:
  --client <client>    Select clients in first-occurrence order; duplicates are ignored.
  --all               Select every supported client; mutually exclusive with --client.
  --format <format>    Output format: text (default) or json.
  --timeout <seconds>  Override every selected client's timeout: >0 to ${MAX_TIMEOUT_SECONDS} seconds; fractions allowed.
  --fresh             Take a new reading instead of reusing one from the shared cache.
  --cached            Answer at once from the last stored reading, whatever its age. When a new one
                      is due, one is taken in the background, limited to ${REFRESH_TIMEOUT_MS / 1000} seconds or --timeout.

With no selection, every supported client is selected, exactly as with --all.
Default timeouts: ${CLIENT_TIMEOUT_MS.codex / 1000} seconds generally, ${CLIENT_TIMEOUT_MS.claude / 1000} for claude, ${CLIENT_TIMEOUT_MS.agy / 1000} for agy.
Retry one client with --client <name> --timeout <seconds>.
Providers run in parallel; the snapshot waits for the slowest provider.
Readings are shared across processes for USAGEMUX_CACHE_TTL seconds (default 60, 0 turns it off).
Value options accept --option=value; the last format or timeout value wins.
Help and version accept only the standalone forms above, without other options.

Clients:
  ${SUPPORTED_CLIENTS.join(", ")}
`;

export interface ParsedSnapshotArgs {
  kind: "snapshot";
  clients: Client[];
  format: "json" | "text";
  timeoutMs?: number;
  fresh: boolean;
  cached: boolean;
}

export type ParsedCliArgs =
  | ParsedSnapshotArgs
  | { kind: "help" }
  | { kind: "version" };

export interface CliIo {
  stdout(value: string): void;
  stderr(value: string): void;
}

export interface CliDependencies {
  backend?: UsageBackend;
  now?: () => Date;
  io?: CliIo;
  /** Null turns the cache off. Absent: the shared file cache, unless a test
   * injected a backend, whose readings must not reach the real cache. */
  cache?: (UsageCache & StoredCache) | null;
  environment?: NodeJS.ProcessEnv;
}

export class CliUsageError extends Error {
  override name = "CliUsageError";
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0]!)) {
    return { kind: "help" };
  }
  if (argv.length === 1 && ["--version", "-v"].includes(argv[0]!)) {
    return { kind: "version" };
  }
  if (argv[0] !== "snapshot") {
    throw new CliUsageError(
      argv.length === 0
        ? "Missing command; expected snapshot."
        : `Unknown command "${argv[0]}".`,
    );
  }
  if (argv.length === 2 && ["--help", "-h"].includes(argv[1]!)) {
    return { kind: "help" };
  }

  const clients: Client[] = [];
  let all = false;
  let fresh = false;
  let cached = false;
  let format: "json" | "text" = "text";
  let timeoutSeconds: number | undefined;

  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index]!;

    if (argument === "--all") {
      all = true;
      continue;
    }
    if (argument === "--fresh") {
      fresh = true;
      continue;
    }
    if (argument === "--cached") {
      cached = true;
      continue;
    }
    if (argument === "--client" || argument.startsWith("--client=")) {
      const value = readOptionValue(argv, index, "--client");
      if (argument === "--client") {
        index += 1;
      }
      if (!isSupportedClient(value)) {
        throw new CliUsageError(`Unsupported client "${value}".`);
      }
      if (!clients.includes(value)) {
        clients.push(value);
      }
      continue;
    }
    if (argument === "--format" || argument.startsWith("--format=")) {
      const value = readOptionValue(argv, index, "--format");
      if (argument === "--format") {
        index += 1;
      }
      if (value !== "json" && value !== "text") {
        throw new CliUsageError(`Unsupported format "${value}".`);
      }
      format = value;
      continue;
    }
    if (argument === "--timeout" || argument.startsWith("--timeout=")) {
      const value = readOptionValue(argv, index, "--timeout");
      if (argument === "--timeout") {
        index += 1;
      }
      timeoutSeconds = Number(value);
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
        throw new CliUsageError("--timeout must be a number greater than 0.");
      }
      if (timeoutSeconds > MAX_TIMEOUT_SECONDS) {
        throw new CliUsageError(
          `--timeout cannot exceed ${MAX_TIMEOUT_SECONDS} seconds.`,
        );
      }
      continue;
    }
    throw new CliUsageError(`Unknown option "${argument}".`);
  }

  if (all && clients.length > 0) {
    throw new CliUsageError("--all cannot be combined with --client.");
  }
  if (fresh && cached) {
    throw new CliUsageError("--fresh cannot be combined with --cached.");
  }

  return {
    kind: "snapshot",
    clients: clients.length > 0 ? clients : [...SUPPORTED_CLIENTS],
    format,
    timeoutMs: timeoutSeconds === undefined ? undefined : timeoutSeconds * 1_000,
    fresh,
    cached,
  };
}

export async function main(
  argv: string[],
  dependencies: CliDependencies = {},
): Promise<number> {
  const io = dependencies.io ?? defaultIo();

  try {
    const parsed = parseCliArgs(argv);
    if (parsed.kind === "help") {
      io.stdout(HELP_TEXT);
      return 0;
    }
    if (parsed.kind === "version") {
      io.stdout(`usagemux ${PACKAGE_VERSION}\n`);
      return 0;
    }

    const cache = dependencies.cache !== undefined
      ? dependencies.cache
      : dependencies.backend !== undefined
        ? null
        : createDefaultCache(dependencies.environment ?? process.env, parsed.fresh);
    const backend = dependencies.backend ?? new CodexBarBackend();
    const snapshot = parsed.cached
      ? await createStoredSnapshot(parsed, { backend, now: dependencies.now, cache })
      : await createSnapshot(parsed, { backend, now: dependencies.now, cache });
    io.stdout(
      parsed.format === "json"
        ? formatSnapshotJson(snapshot)
        : formatSnapshotText(snapshot),
    );
    const exitCode = determineExitCode(snapshot);
    if (exitCode === 69) {
      // A caller that keeps only stderr must still see why the snapshot is
      // unavailable, so each unavailable client's message is repeated there,
      // one line per client, in addition to the output on stdout.
      for (const result of snapshot.results) {
        if (result.status === "unavailable" && result.message !== null) {
          io.stderr(
            `${result.client}: unavailable: ${escapeForTerminal(result.message)}\n`,
          );
        }
      }
    }
    return exitCode;
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr(`${error.message}\nRun "usagemux --help" for usage.\n`);
      return USAGE_EXIT_CODE;
    }
    io.stderr(`Unexpected error: ${errorMessage(error)}\n`);
    return UNEXPECTED_EXIT_CODE;
  }
}

function readOptionValue(
  argv: string[],
  index: number,
  option: string,
): string {
  const argument = argv[index]!;
  const equalsIndex = argument.indexOf("=");
  const value = equalsIndex >= 0 ? argument.slice(equalsIndex + 1) : argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new CliUsageError(`${option} requires a value.`);
  }
  return value;
}

function defaultIo(): CliIo {
  return {
    stdout: (value) => {
      process.stdout.write(value);
    },
    stderr: (value) => {
      process.stderr.write(value);
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads the version printed by `--version`. The URL parameter exists so
 * tests can exercise the malformed-manifest path. */
export function readPackageVersion(
  packageUrl: URL = new URL("../package.json", import.meta.url),
): string {
  const parsed = JSON.parse(readFileSync(packageUrl, "utf8")) as {
    version?: unknown;
  };
  if (typeof parsed.version !== "string") {
    throw new Error("package.json is missing a string version.");
  }
  return parsed.version;
}
