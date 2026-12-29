import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { basename } from "node:path";

import { KIMI_AGED_OUT_MESSAGE } from "./clients";
import { USAGE_STATUSES, type UsageResult } from "./types";

/** The on-disk format of one shared reading (src/cache.ts): reading and
 * validating it. Bump ENTRY_VERSION on any change to the format. */

export const ENTRY_VERSION = 5;
/** The largest magnitude a Date accepts, in milliseconds. */
const MAX_DATE_MS = 8.64e15;

export interface CacheEntry {
  /** When the fetch started: the reading is no newer than this. */
  fetchedAtMs: number;
  /** When the fetch ended: a failure ages from here. */
  completedAtMs: number;
  /** The time the fetch was given: a failed reading is not reused by a
   * caller that allows longer. */
  timeoutMs: number;
  result: UsageResult;
  /** Failed fetches in a row, this one included; 0 for a success. */
  failures: number;
  /** For a failure: the last successful reading, kept so that a stored read
   * still has an answer. */
  good: StoredReading | null;
}

export interface StoredReading {
  fetchedAtMs: number;
  result: UsageResult;
}

export interface CacheHit {
  fetchedAt: Date;
  result: UsageResult;
}

export interface StoredRead {
  /** The last successful reading, or the last failure when there is none. */
  hit: CacheHit | null;
  /** Whether a new reading should be taken now. */
  refreshDue: boolean;
  /** The cache folder, when it cannot be used. */
  refusedDirectory?: string;
}

/** What a stored read needs: no method waits, and none starts a fetch. */
export interface StoredCache {
  readStored(key: string): StoredRead;
  /** True for one caller at a time: that caller starts the refresh. */
  claimRefresh(key: string): boolean;
}

/** Returns an entry only when the file is ours, not writable by others,
 * and has the expected shape; anything else reads as a miss. */
export function readEntry(entryPath: string): CacheEntry | null {
  let descriptor: number;
  try {
    // Checked and read through one descriptor, opened without following a
    // link or blocking on a FIFO: the path is resolved once.
    descriptor = openSync(entryPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || !ownedByMe(info.uid) || (info.mode & 0o022) !== 0) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(descriptor, "utf8")) as {
      version?: unknown;
      key?: unknown;
      fetchedAtMs?: unknown;
      completedAtMs?: unknown;
      timeoutMs?: unknown;
      result?: unknown;
      failures?: unknown;
      good?: { fetchedAtMs?: unknown; result?: unknown } | null;
    };
    if (
      parsed.version !== ENTRY_VERSION ||
      parsed.key !== basename(entryPath, ".json") ||
      // Valid dates only: JSON's 1e400 parses as Infinity, which would
      // never expire, and -1e20 makes an invalid Date that throws when
      // formatted.
      !isDateMs(parsed.fetchedAtMs) ||
      !isDateMs(parsed.completedAtMs) ||
      !Number.isFinite(parsed.timeoutMs) ||
      !isUsageResult(parsed.result) ||
      !Number.isSafeInteger(parsed.failures) ||
      (parsed.failures as number) < 0 ||
      (parsed.good !== null &&
        (!isDateMs(parsed.good?.fetchedAtMs) || !isUsageResult(parsed.good?.result) || parsed.good.result.status !== "ok"))
    ) {
      return null;
    }
    return {
      fetchedAtMs: parsed.fetchedAtMs as number,
      completedAtMs: parsed.completedAtMs as number,
      timeoutMs: parsed.timeoutMs as number,
      result: parsed.result,
      failures: parsed.failures as number,
      good: parsed.good as StoredReading | null,
    };
  } catch {
    return null;
  } finally {
    closeSync(descriptor);
  }
}

/** The shape the formatters and the protocol rely on. A cached result
 * that fails it (a corrupted entry, a writer bug that kept the version) is
 * a miss, never an output or a crash. */
function isUsageResult(value: unknown): value is UsageResult {
  if (typeof value !== "object" || value === null) return false;
  const result = value as Record<string, unknown>;
  const text = (field: unknown) => field === null || typeof field === "string";
  const percent = (field: unknown) => field === null || (typeof field === "number" && Number.isFinite(field));
  return (
    typeof result.client === "string" &&
    (USAGE_STATUSES as readonly unknown[]).includes(result.status) &&
    [result.provider, result.source, result.plan, result.account, result.message,
      result.subscriptionRenewsAt, result.subscriptionExpiresAt].every(text) &&
    (result.credits === null || (typeof result.credits === "object" &&
      percent((result.credits as Record<string, unknown>).remaining) &&
      (result.credits as Record<string, unknown>).remaining !== null &&
      typeof (result.credits as Record<string, unknown>).unit === "string")) &&
    Array.isArray(result.windows) &&
    result.windows.every((entry: unknown) => {
      if (typeof entry !== "object" || entry === null) return false;
      const window = entry as Record<string, unknown>;
      return typeof window.kind === "string" && percent(window.usedPercent) &&
        percent(window.remainingPercent) && percent(window.windowMinutes) &&
        text(window.resetsAt) && typeof window.placeholder === "boolean";
    })
  );
}

function isDateMs(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS;
}

export function ownedByMe(uid: number): boolean {
  return typeof process.getuid !== "function" || uid === process.getuid();
}

export function isFailure(result: UsageResult): boolean {
  return result.status !== "ok" && result.status !== "not-applicable";
}

export function lastGood(entry: CacheEntry): StoredReading | null {
  return entry.result.status === "ok" ? { fetchedAtMs: entry.fetchedAtMs, result: entry.result } : entry.good;
}

/** A result as it goes to disk. An `error` can quote CodexBar's output, which
 * may hold anything, so only text that usagemux wrote itself is stored. */
export function withStorableMessage(result: UsageResult): UsageResult {
  if (result.status !== "error") return result;
  const message = result.message ?? "";
  if (/^CodexBar timed out after \d+(\.\d+)?ms\./.test(message)) return result;
  return {
    ...result,
    message: message.includes(KIMI_AGED_OUT_MESSAGE)
      ? KIMI_AGED_OUT_MESSAGE
      : `The last reading of ${result.client} failed. Its error text is not stored; see it with: usagemux snapshot --client ${result.client} --fresh`,
  };
}
