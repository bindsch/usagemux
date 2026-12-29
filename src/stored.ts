import { fileURLToPath } from "node:url";

import { cacheKey, type StoredCache } from "./cache";
import { CLIENT_PROVIDERS, type Client } from "./clients";
import { notApplicableResult, unavailableResult, type UsageBackend } from "./snapshot";
import type { UsageResult, UsageSnapshot } from "./types";

/** The limit of a refresh that a stored read starts. Nobody waits for it, so
 * it is longer than the default of any client: on a loaded machine readings
 * that normally take 3 s were seen to take 110 s. */
export const REFRESH_TIMEOUT_MS = 120_000;

export interface StoredSnapshotDependencies {
  backend: Pick<UsageBackend, "findExecutable" | "buildEnvironment">;
  /** Null when the cache is turned off. */
  cache: StoredCache | null;
  now?: () => Date;
  startRefresh?: (clients: Client[], timeoutMs: number) => void;
}

/** Answers from the last stored readings. It runs no provider and never
 * waits for one. A client whose reading is due gets one refresh, in a
 * separate process that outlives this one and ends by itself. */
export async function createStoredSnapshot(
  options: { clients: Client[]; timeoutMs?: number },
  dependencies: StoredSnapshotDependencies,
): Promise<UsageSnapshot> {
  const { backend, cache } = dependencies;
  const now = (dependencies.now ?? (() => new Date()))();
  const executable = await backend.findExecutable();
  const environment = executable === null ? {} : await backend.buildEnvironment();
  const refresh: Client[] = [];
  const results = options.clients.map((client): UsageResult => {
    const provider = CLIENT_PROVIDERS[client];
    if (provider === null) return { ...notApplicableResult(client), fetchedAt: null };
    const missing = (message: string) => ({ ...unavailableResult(client, provider, message), fetchedAt: null });
    if (executable === null) return missing("CodexBar was not found on PATH.");
    if (cache === null) return missing("No stored readings: the cache is off (USAGEMUX_CACHE_TTL=0).");
    const key = cacheKey(client, executable, environment);
    const { hit, refreshDue, refusedDirectory } = cache.readStored(key);
    if (refusedDirectory !== undefined) {
      return missing(`The cache folder ${refusedDirectory} cannot be used. It must be a folder that you own and that no other user can write.`);
    }
    if (refreshDue && cache.claimRefresh(key)) refresh.push(client);
    if (hit === null) return missing(`No stored reading for ${client} yet.`);
    return { ...withoutPassedResets(hit.result, now), fetchedAt: hit.fetchedAt.toISOString() };
  });
  if (refresh.length > 0) {
    (dependencies.startRefresh ?? startRefresh)(refresh, options.timeoutMs ?? REFRESH_TIMEOUT_MS);
  }
  const dates = results.flatMap(({ fetchedAt }) => (fetchedAt ? [fetchedAt] : []));
  return { schemaVersion: "1", generatedAt: [now.toISOString(), ...dates].sort()[0]!, results };
}

/** A window that has reset since it was read says nothing about the quota
 * left now, so its level is unknown. */
function withoutPassedResets(result: UsageResult, now: Date): UsageResult {
  return {
    ...result,
    windows: result.windows.map((window) =>
      window.resetsAt !== null && Date.parse(window.resetsAt) <= now.getTime()
        ? { ...window, usedPercent: null, remainingPercent: null }
        : window),
  };
}

/** Starts an ordinary `usagemux snapshot` that writes to the shared cache.
 * It has its own session and none of the caller's output, so the caller
 * neither waits for it nor stops it. */
function startRefresh(clients: Client[], timeoutMs: number): void {
  try {
    Bun.spawn([
      fileURLToPath(new URL("../bin/usagemux", import.meta.url)),
      "snapshot",
      ...clients.flatMap((client) => ["--client", client]),
      "--timeout",
      String(timeoutMs / 1_000),
    ], { env: process.env, stdio: ["ignore", "ignore", "ignore"], detached: true }).unref();
  } catch {
    // The stored answer stands; a later read tries again.
  }
}
