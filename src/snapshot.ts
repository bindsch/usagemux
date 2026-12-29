import {
  CLIENT_PROVIDERS,
  CLIENT_TIMEOUT_MS,
  getNotApplicableMessage,
  withErrorRemedy,
  type Client,
} from "./clients";
import {
  BackendProcessError,
  BackendTimeoutError,
  BackendUnavailableError,
  type UsageBackend,
} from "./backend";
import { cacheKey, type UsageCache } from "./cache";
import { normalizeCodexBarPayload } from "./normalize";
import type { UsageResult, UsageSnapshot } from "./types";

export { BackendUnavailableError } from "./backend";
export type { UsageBackend } from "./backend";

export interface SnapshotOptions {
  clients: Client[];
  timeoutMs?: number;
}

export interface SnapshotDependencies {
  backend: UsageBackend;
  now?: () => Date;
  /** Shares readings across processes; null or absent fetches every time. */
  cache?: UsageCache | null;
}

export async function createSnapshot(
  options: SnapshotOptions,
  dependencies: SnapshotDependencies,
): Promise<UsageSnapshot> {
  const now = dependencies.now ?? (() => new Date());
  const generatedAt = now().toISOString();
  const applicableClients = options.clients.filter(
    (client) => CLIENT_PROVIDERS[client] !== null,
  );

  if (applicableClients.length === 0) {
    return {
      schemaVersion: "1",
      generatedAt,
      results: options.clients.map(notApplicableResult),
    };
  }

  const executable = await dependencies.backend.findExecutable();
  if (executable === null) {
    return {
      schemaVersion: "1",
      generatedAt,
      results: options.clients.map((client) =>
        CLIENT_PROVIDERS[client] === null
          ? notApplicableResult(client)
          : unavailableResult(
              client,
              CLIENT_PROVIDERS[client],
              "CodexBar was not found on PATH.",
            ),
      ),
    };
  }

  // The executable and the rebuilt child PATH are resolved once per
  // snapshot; every provider call reuses them.
  const environment = await dependencies.backend.buildEnvironment();

  const cache = dependencies.cache ?? null;
  const readings = await Promise.all(
    options.clients.map(async (client) => {
      const timeoutMs = options.timeoutMs ?? CLIENT_TIMEOUT_MS[client];
      // The backend gets the time left; the timeout advice names what the
      // caller asked for, so a 300 s request is not told to raise it.
      const fetch = (budgetMs: number = timeoutMs) =>
        collectClientResult(client, executable, budgetMs, dependencies.backend, environment, timeoutMs);
      if (cache === null || CLIENT_PROVIDERS[client] === null) {
        return { fetchedAt: null, result: await fetch() };
      }
      return cache.getOrFetch(cacheKey(client, executable, environment), timeoutMs, fetch, () =>
        waitTimeoutResult(client, CLIENT_PROVIDERS[client]!, timeoutMs));
    }),
  );

  // A reused reading makes the snapshot as old as its oldest reading, so a
  // caller's age check still sees how old the numbers are.
  const oldest = readings.reduce<number>(
    (earliest, { fetchedAt }) =>
      fetchedAt === null ? earliest : Math.min(earliest, fetchedAt.getTime()),
    Date.parse(generatedAt),
  );
  return {
    schemaVersion: "1",
    generatedAt: new Date(oldest).toISOString(),
    results: readings.map(({ result }) => result),
  };
}

export function determineExitCode(snapshot: UsageSnapshot): 0 | 69 {
  const applicable = snapshot.results.filter(
    ({ status }) => status !== "not-applicable",
  );
  return applicable.length > 0 &&
    applicable.every(({ status }) => status === "unavailable")
    ? 69
    : 0;
}

async function collectClientResult(
  client: Client,
  executable: string,
  timeoutMs: number,
  backend: UsageBackend,
  environment: Record<string, string>,
  requestedTimeoutMs: number = timeoutMs,
): Promise<UsageResult> {
  const provider = CLIENT_PROVIDERS[client];
  if (provider === null) {
    return notApplicableResult(client);
  }

  try {
    const payload = await backend.fetch(executable, provider, timeoutMs, environment);
    const result = normalizeCodexBarPayload(payload, { client, provider });
    if (result.status === "error" && result.message !== null) {
      // CodexBar exits non-zero but still emits structured JSON for provider
      // errors; those messages flow through the normalizer, not this catch.
      return { ...result, message: withErrorRemedy(client, result.message, { origin: "codexbar" }) };
    }
    return result;
  } catch (error) {
    const message = errorMessage(error);
    if (error instanceof BackendUnavailableError) {
      return unavailableResult(client, provider, message);
    }
    if (error instanceof BackendProcessError) {
      return errorResult(client, provider,
        `CodexBar failed for provider ${error.provider}: ${withErrorRemedy(client, error.detail, { origin: "codexbar" })}`);
    }
    return errorResult(
      client,
      provider,
      withErrorRemedy(client, message, { origin: "usagemux", timeoutMs: requestedTimeoutMs, ownTimeout: error instanceof BackendTimeoutError }),
    );
  }
}

/** The result for a caller whose timeout passed while another usagemux
 * process was still fetching the same reading: the same status and retry
 * remedy as its own fetch timing out, with a message that names the wait. */
function waitTimeoutResult(client: Client, provider: string, timeoutMs: number): UsageResult {
  const message = `Timed out after ${timeoutMs}ms waiting for another usagemux process's reading.`;
  return errorResult(
    client,
    provider,
    withErrorRemedy(client, message, { origin: "usagemux", timeoutMs, ownTimeout: true }),
  );
}

export function notApplicableResult(client: Client): UsageResult {
  return {
    client,
    provider: null,
    status: "not-applicable",
    source: null,
    plan: null,
    account: null,
    windows: [],
    credits: null,
    subscriptionRenewsAt: null,
    subscriptionExpiresAt: null,
    message: getNotApplicableMessage(client),
  };
}

export function unavailableResult(
  client: Client,
  provider: string,
  message: string,
): UsageResult {
  return {
    client,
    provider,
    status: "unavailable",
    source: null,
    plan: null,
    account: null,
    windows: [],
    credits: null,
    subscriptionRenewsAt: null,
    subscriptionExpiresAt: null,
    message,
  };
}

function errorResult(
  client: Client,
  provider: string,
  message: string,
): UsageResult {
  return {
    client,
    provider,
    status: "error",
    source: "codexbar",
    plan: null,
    account: null,
    windows: [],
    credits: null,
    subscriptionRenewsAt: null,
    subscriptionExpiresAt: null,
    message,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
