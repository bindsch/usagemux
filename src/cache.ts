import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

import { tryExclusiveFlock } from "./flock";
import { ENTRY_VERSION, isFailure, lastGood, ownedByMe, readEntry, withStorableMessage,
  type CacheEntry, type CacheHit, type StoredCache, type StoredRead } from "./cache-entry";
import type { UsageResult } from "./types";

export { cacheKey } from "./cache-key";
export { readEntry, type CacheEntry, type CacheHit, type StoredCache, type StoredRead } from "./cache-entry";

/** A shared, per-client reading cache across usagemux processes.
 *
 * Every caller that runs `usagemux snapshot` in its own process (codemux's
 * quota gate, cmx, scripts) used to start its own CodexBar fetch, and for
 * Claude each fetch starts a full `claude` process. Under an agent fan-out
 * that was about 25 fetches a minute (2026-12-01). The cache keeps one
 * reading per client and account for a short time, and a kernel lock (flock)
 * on a lock file lets one process fetch while the others wait for its
 * reading. The kernel releases that lock when its holder exits or dies, so
 * there is no stale lock to detect and no live holder to take over. */

export const DEFAULT_TTL_MS = 60_000;
/** An error or unavailable reading is reused only briefly: long enough to
 * spare a burst of callers, short enough that a fixed login shows soon. */
export const FAILURE_TTL_MS = 15_000;
const POLL_MS = 200;
/** A failed reading is reused by a caller whose timeout exceeds the fetch's
 * budget by at most this much: an identical retry still reuses it, while a
 * caller allowing really longer fetches again. */
export const FAILURE_REUSE_SLACK_MS = 250;
/** Cache files untouched this long are removed. */
export const PRUNE_AGE_MS = 86_400_000;
const MAX_LOCK_RETRIES = 3;
/** A stored read starts a refresh only when the last attempt is this old: a
 * refresh can start a full provider CLI, which may refresh the user's login.
 * The age doubles for each further failure in a row, up to the maximum. */
export const REFRESH_AGE_MS = 600_000;
export const MAX_RETRY_MS = 3_600_000;
/** A refresh that was claimed but has not taken the lock after this long is
 * taken to have died, and another reader may start one. */
export const CLAIM_MS = 30_000;
/** The file names this cache writes: `<client>-<32 hex>` plus `.json`,
 * `.lock`, or a temporary `.json.<pid>.<12 hex>.tmp`. */
const CACHE_FILE = /^([a-z0-9]+-[0-9a-f]{32})(\.json|\.lock|\.json\.\d+\.[0-9a-f]{12}\.tmp)$/;


export interface UsageCache {
  /** Returns a reading no older than its TTL, fetching it when needed with
   * the time left of `timeoutMs`. The returned date is when the reading was
   * taken. A caller whose timeout passes while another process fetches gets
   * `waitTimedOut()`, which is not cached. */
  getOrFetch(
    key: string,
    timeoutMs: number,
    fetch: (timeoutMs: number) => Promise<UsageResult>,
    waitTimedOut: () => UsageResult,
  ): Promise<CacheHit>;
}

export interface FileCacheOptions {
  directory: string;
  ttlMs: number;
  /** Skip readings whose fetch started before this call did; the new
   * reading is still written and shared. */
  fresh?: boolean;
  /** For `fresh`: readings whose fetch started before this time are
   * skipped. Defaults to the call's start. The CLI passes its process's
   * start, so a command that spent time on setup still shares a fetch that
   * began during it. */
  freshSince?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Takes the lock on an open descriptor; a test seam. */
  lock?: (descriptor: number) => boolean;
}

export function defaultCacheDirectory(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  // A relative path would put the cache inside whatever directory the
  // caller runs in, such as an untrusted checkout: only absolute paths count.
  const absolute = (path: string | undefined) => (path && isAbsolute(path) ? path : undefined);
  const configured = absolute(environment.USAGEMUX_CACHE_DIR);
  if (configured) {
    return configured;
  }
  // A relative HOME also makes homedir() relative; the user database's
  // home is absolute.
  const home = absolute(environment.HOME) ?? absolute(homedir()) ?? userInfo().homedir;
  if (platform === "darwin") {
    return join(home, "Library", "Caches", "usagemux");
  }
  return join(absolute(environment.XDG_CACHE_HOME) ?? join(home, ".cache"), "usagemux");
}

/** The longest TTL accepted: one day. */
export const MAX_TTL_SECONDS = 86_400;

/** Reads `USAGEMUX_CACHE_TTL` (seconds, at most one day); 0 turns the cache off. An invalid
 * value keeps the default rather than failing a usage reading. */
export function cacheTtlMs(environment: NodeJS.ProcessEnv): number {
  const raw = environment.USAGEMUX_CACHE_TTL;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_TTL_MS;
  }
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 && seconds <= MAX_TTL_SECONDS
    ? seconds * 1_000
    : DEFAULT_TTL_MS;
}

export function createDefaultCache(
  environment: NodeJS.ProcessEnv,
  fresh = false,
): FileUsageCache | null {
  const ttlMs = cacheTtlMs(environment);
  if (ttlMs === 0) {
    return null;
  }
  return new FileUsageCache({
    directory: defaultCacheDirectory(environment),
    ttlMs,
    fresh,
    // One snapshot per process: "fresh" means newer than this command.
    freshSince: performance.timeOrigin,
  });
}

interface Query {
  freshSince: number;
  fresh: boolean;
  timeoutMs: number;
}

export class FileUsageCache implements UsageCache, StoredCache {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: FileCacheOptions) {
    // Sub-millisecond wall time: a --fresh caller compares a fetch's start
    // with its own, and whole milliseconds tie.
    this.now = options.now ?? (() => performance.timeOrigin + performance.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  }

  async getOrFetch(
    key: string,
    timeoutMs: number,
    fetch: (timeoutMs: number) => Promise<UsageResult>,
    waitTimedOut: () => UsageResult,
  ): Promise<CacheHit> {
    const startedAt = this.now();
    const directory = this.usableDirectory();
    if (directory === null) {
      return { fetchedAt: new Date(this.now()), result: await fetch(timeoutMs) };
    }
    const entryPath = join(directory, `${key}.json`);
    const lockPath = join(directory, `${key}.lock`);
    const freshSince = this.options.freshSince ?? startedAt;
    const query: Query = { freshSince, fresh: this.options.fresh === true, timeoutMs };

    const cached = this.readFresh(entryPath, query);
    if (cached) return cached;

    const deadline = startedAt + timeoutMs;
    // Past the deadline a caller starts no fetch, but it still takes a
    // reading that another process completed by then, even one whose
    // writer has not yet released the lock.
    const timedOut = (): CacheHit =>
      this.readFresh(entryPath, query, deadline) ?? { fetchedAt: new Date(this.now()), result: waitTimedOut() };
    let waited = false;
    let retries = 0;
    while (true) {
      const lock = this.tryLock(lockPath);
      if (lock === "retry") {
        // The lock file was replaced under this caller. A few replacements
        // in a row are pruning races; endless ones mean a filesystem whose
        // inode numbers are not stable, where the lock cannot be trusted.
        retries += 1;
        if (retries <= MAX_LOCK_RETRIES) continue;
      }
      if (lock === "unusable" || lock === "retry") {
        // No lock can be held here (an unreadable lock file, something
        // other than a file at the lock path, no flock): fetch without
        // waiting or writing; a fresh reading was already looked for. A
        // caller that waited and is past its deadline starts no fetch.
        if (waited && deadline - this.now() <= 0) return timedOut();
        return { fetchedAt: new Date(this.now()), result: await fetch(Math.max(1, deadline - this.now())) };
      }
      if (lock !== null) {
        try {
          // Another process may have written while this one waited; past
          // the deadline, only a reading complete by then counts.
          const hit = this.readFresh(entryPath, query, deadline);
          if (hit) return hit;
          // The fetch gets only the time left, so no fetch outlasts the
          // caller's timeout. A caller that never waited always fetches:
          // there was no other process to time out on.
          const budget = deadline - this.now();
          if (budget <= 0 && waited) return timedOut();
          const given = Math.max(1, budget);
          const fetchedAtMs = this.now();
          const result = await fetch(given);
          // A failure from a fetch the wait cut short by more than the
          // reuse slack is not shared: its message carries timeout advice
          // written for this caller's full timeout, which matches neither
          // that short fetch nor others.
          const failed = isFailure(result);
          if (!failed || given + FAILURE_REUSE_SLACK_MS >= timeoutMs) {
            const previous = failed ? readEntry(entryPath) : null;
            this.write(entryPath, {
              fetchedAtMs,
              completedAtMs: this.now(),
              timeoutMs: given,
              result: withStorableMessage(result),
              failures: failed ? (previous?.failures ?? 0) + 1 : 0,
              good: previous && lastGood(previous),
            });
          }
          return { fetchedAt: new Date(fetchedAtMs), result };
        } finally {
          closeSync(lock);
        }
      }
      waited = true;
      const left = deadline - this.now();
      if (left <= 0) return timedOut();
      await this.sleep(Math.max(1, Math.min(POLL_MS, left)));
      // A timer that fires late takes no lock and starts no fetch, and it
      // returns only a reading that was complete by the deadline.
      if (this.now() >= deadline) {
        return timedOut();
      }
      const hit = this.readFresh(entryPath, query, deadline);
      if (hit) return hit;
    }
  }

  readStored(key: string): StoredRead {
    const directory = this.usableDirectory();
    if (directory === null) return { hit: null, refreshDue: false, refusedDirectory: this.options.directory };
    const entry = readEntry(join(directory, `${key}.json`));
    const now = this.now();
    // An entry stamped in the reader's future has no meaningful age.
    if (entry === null || entry.completedAtMs > now || entry.fetchedAtMs > now) return { hit: null, refreshDue: true };
    const good = lastGood(entry);
    const usable = good !== null && good.fetchedAtMs <= now && now - good.fetchedAtMs < PRUNE_AGE_MS ? good : entry;
    return {
      hit: { fetchedAt: new Date(usable.fetchedAtMs), result: usable.result },
      refreshDue: entry.failures === 0
        ? now - entry.fetchedAtMs >= Math.max(REFRESH_AGE_MS, this.options.ttlMs)
        : now - entry.completedAtMs >= Math.min(REFRESH_AGE_MS * 2 ** (entry.failures - 1), MAX_RETRY_MS),
    };
  }

  claimRefresh(key: string): boolean {
    const directory = this.usableDirectory();
    if (directory === null) return false;
    const lock = this.tryLock(join(directory, `${key}.lock`));
    // Held: a refresh runs, or another reader is claiming one. Not usable:
    // nothing could be kept to one refresh.
    if (typeof lock !== "number") return false;
    try {
      // The lock file holds the time of the last claim. The refresh takes
      // the lock itself once it has started.
      const age = this.now() - Number(readFileSync(lock, "utf8") || Number.NaN);
      if (age >= 0 && age < CLAIM_MS) return false;
      if (!this.readStored(key).refreshDue) return false;
      ftruncateSync(lock);
      writeSync(lock, String(this.now()), 0);
      return true;
    } catch {
      return false;
    } finally {
      closeSync(lock);
    }
  }

  /** Creates the directory (mode 0700) and refuses one that another user
   * owns or that others may write: a planted reading must not steer a
   * caller's quota decisions. */
  private usableDirectory(): string | null {
    const { directory } = this.options;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const info = lstatSync(directory);
      if (!info.isDirectory() || !ownedByMe(info.uid) || (info.mode & 0o022) !== 0) {
        return null;
      }
      return directory;
    } catch {
      return null;
    }
  }

  private readFresh(entryPath: string, query: Query, completedBy = Infinity): CacheHit | null {
    const entry = readEntry(entryPath);
    if (entry === null || entry.completedAtMs > completedBy) return null;
    const succeeded = !isFailure(entry.result);
    const ttl = succeeded ? this.options.ttlMs : Math.min(this.options.ttlMs, FAILURE_TTL_MS);
    // A success ages from when its fetch started, the conservative end. A
    // failure ages from when it ended: a 60 s timeout written with a 15 s
    // window measured from its start would already be expired.
    const age = this.now() - (succeeded ? entry.fetchedAtMs : entry.completedAtMs);
    // An entry stamped in the reader's future (the clock moved back, or a
    // corrupt file) has no meaningful age; it is not reused.
    if (this.now() < Math.max(entry.fetchedAtMs, entry.completedAtMs) || age >= ttl) return null;
    // A fresh caller takes only a fetch that STARTED after it did: one that
    // began earlier (perhaps before an account switch) and merely ended
    // later is not new enough.
    if (query.fresh && entry.fetchedAtMs < query.freshSince) return null;
    // A failure is reused only by a caller whose timeout is within the
    // slack of the time its fetch had, either way: a longer timeout might
    // succeed, and the failure's message carries timeout advice written
    // for that timeout, which would be wrong for a shorter one.
    if (!succeeded && Math.abs(entry.timeoutMs - query.timeoutMs) > FAILURE_REUSE_SLACK_MS) return null;
    return { fetchedAt: new Date(entry.fetchedAtMs), result: entry.result };
  }

  /** Returns an open descriptor holding the key's lock (closing it
   * releases the lock); null when another process holds it; or "unusable"
   * when no lock can be taken at this path. The lock file stays in place:
   * only the kernel lock on it matters. */
  private tryLock(lockPath: string): number | null | "retry" | "unusable" {
    let descriptor: number;
    try {
      descriptor = openSync(
        lockPath,
        constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        0o600,
      );
    } catch {
      return "unusable";
    }
    try {
      const info = fstatSync(descriptor);
      if (!info.isFile() || !ownedByMe(info.uid)) {
        closeSync(descriptor);
        return "unusable";
      }
      if (!(this.options.lock ?? tryExclusiveFlock)(descriptor)) {
        closeSync(descriptor);
        return null;
      }
      // The lock counts only on the file still at the path: pruning may
      // have unlinked this one after it was opened, and a lock on a removed
      // file would let a second process lock the new one.
      const onDisk = statOrNull(lockPath);
      if (onDisk === null || onDisk.ino !== info.ino || onDisk.dev !== info.dev) {
        closeSync(descriptor);
        return "retry";
      }
      return descriptor;
    } catch {
      closeSync(descriptor);
      return "unusable";
    }
  }

  private write(entryPath: string, entry: CacheEntry): void {
    const temporary = `${entryPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      // The entry names its own key, so a file renamed to another key (by
      // anyone who can write the directory's parent) is not served for it.
      writeFileSync(temporary, JSON.stringify({ version: ENTRY_VERSION, key: basename(entryPath, ".json"), ...entry }), { mode: 0o600 });
      renameSync(temporary, entryPath);
    } catch {
      removeQuietly(temporary);
      return;
    }
    if (!prunedThisProcess) {
      prunedThisProcess = true;
      this.prune(dirname(entryPath));
    }
  }

  /** Removes what no caller will use again: entries, temporary files and
   * lock files untouched for a day. Every distinct account or credential
   * value gets its own key, so without this the directory only grows. A
   * lock file goes only while this process holds its lock, and a caller
   * that locked it just before checks that its file is still the one at
   * the path (tryLock), so no two processes can hold one key's lock. */
  private prune(directory: string): void {
    const cutoff = this.now() - PRUNE_AGE_MS;
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch {
      return;
    }
    const lock = this.options.lock ?? tryExclusiveFlock;
    const keys = new Set<string>();
    for (const name of names) {
      // Only names this cache generates: USAGEMUX_CACHE_DIR may point at a
      // directory other programs use too.
      const match = CACHE_FILE.exec(name);
      if (match === null) continue;
      const path = join(directory, name);
      const info = statOrNull(path);
      if (info === null || !info.isFile() || !ownedByMe(info.uid)) continue;
      if (info.mtimeMs >= cutoff) continue;
      // A temporary file a day old belongs to a writer that died: no
      // other process uses its unique name. Entries and locks are pruned
      // per key, under that key's lock.
      if (match[2] !== ".json" && match[2] !== ".lock") removeQuietly(path);
      else keys.add(match[1]!);
    }
    for (const key of keys) {
      const entryPath = join(directory, `${key}.json`);
      const lockPath = join(directory, `${key}.lock`);
      let descriptor: number;
      try {
        descriptor = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      } catch {
        continue; // not ours to lock: left alone
      }
      try {
        const locked = fstatSync(descriptor);
        // Holding the key's lock, no fetch can be replacing the entry; and
        // the lock counts only on the file still at the path (another
        // pruner may have replaced it).
        if (!locked.isFile() || !ownedByMe(locked.uid) || !lock(descriptor)) continue;
        const onDisk = statOrNull(lockPath);
        if (onDisk === null || onDisk.ino !== locked.ino || onDisk.dev !== locked.dev) continue;
        const entry = statOrNull(entryPath);
        if (entry !== null && entry.isFile() && entry.mtimeMs < cutoff) {
          removeQuietly(entryPath);
        }
        // The lock goes once its entry is gone and the file itself is old
        // (a lock just created above for an old entry is not).
        if (statOrNull(entryPath) === null && locked.mtimeMs < cutoff) removeQuietly(lockPath);
      } catch {
        // A lock that fails: left alone.
      } finally {
        closeSync(descriptor);
      }
    }
  }
}

let prunedThisProcess = false;

/** Test seam: lets one process prune again. */
export function resetPruneState(): void {
  prunedThisProcess = false;
}

function statOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}
