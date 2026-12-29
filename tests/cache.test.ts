import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  openSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  fstatSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";

const fastSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, Math.min(ms, 20)));
import { join, resolve } from "node:path";

import {
  DEFAULT_TTL_MS,
  FAILURE_TTL_MS,
  FileUsageCache,
  PRUNE_AGE_MS,
  resetPruneState,
  cacheKey,
  cacheTtlMs,
  createDefaultCache,
  defaultCacheDirectory,
  readEntry,
} from "../src/cache";
import { LINUX_LIBC_NAMES, firstLoadable, tryExclusiveFlock } from "../src/flock";
import { createSnapshot } from "../src/snapshot";
import type { UsageResult } from "../src/types";

function result(status: UsageResult["status"] = "ok"): UsageResult {
  return {
    client: "codex",
    provider: "codex",
    status,
    source: "codexbar",
    plan: null,
    account: null,
    windows: [],
    credits: null,
    subscriptionRenewsAt: null,
    subscriptionExpiresAt: null,
    message: null,
  };
}

const timedOut = (): UsageResult => ({ ...result("error"), message: "waited too long" });

/** Holds the kernel lock on a key's lock file, as another usagemux process
 * would; a second open file conflicts even within this process. */
function holdLock(key: string): () => void {
  const descriptor = openSync(join(directory, `${key}.lock`), "a+", 0o600);
  if (!tryExclusiveFlock(descriptor)) throw new Error("lock already held");
  let held = true;
  return () => { if (held) { held = false; closeSync(descriptor); } };
}

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "usagemux-cache-"));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe("shared reading cache", () => {
  test("twenty concurrent callers share one fetch", async () => {
    // Regression: each codemux run is its own process, so a per-process
    // cache never hit and every agent call started a CodexBar fetch (and,
    // for Claude, a claude process): about 25 a minute on 2026-12-01.
    let fetches = 0;
    const fetch = async () => {
      fetches += 1;
      await new Promise((done) => setTimeout(done, 300));
      return result();
    };
    const callers = Array.from({ length: 20 }, () =>
      new FileUsageCache({ directory, ttlMs: DEFAULT_TTL_MS, sleep: (ms) => new Promise((d) => setTimeout(d, Math.min(ms, 20))) })
        .getOrFetch("codex-k", 10_000, fetch, timedOut),
    );
    const hits = await Promise.all(callers);
    expect(fetches).toBe(1);
    expect(hits.every((hit) => hit.result.status === "ok")).toBe(true);
    // The lock file stays; only the kernel lock on it is released.
    expect(() => holdLock("codex-k")()).not.toThrow();
  });

  test("separate usagemux processes share one CodexBar launch", async () => {
    if (process.platform === "win32") return;
    const outside = mkdtempSync(join(tmpdir(), "usagemux-shared-"));
    const counter = join(outside, "launches");
    const launcher = resolve(import.meta.dir, "..", "bin", "usagemux");
    try {
      const children = Array.from({ length: 8 }, () =>
        Bun.spawn([launcher, "snapshot", "--client", "codex", "--format", "json"], {
          cwd: outside,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            PATH: resolve(import.meta.dir, "fixtures", "counting"),
            USAGEMUX_CACHE_DIR: join(outside, "cache"),
            USAGEMUX_TEST_COUNTER: counter,
          },
        }),
      );
      const outputs = await Promise.all(
        children.map(async (child) => {
          const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
          return { stdout, code };
        }),
      );
      for (const { stdout, code } of outputs) {
        expect(code).toBe(0);
        expect(JSON.parse(stdout).results[0].status).toBe("ok");
      }
      expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  }, 20_000); // eight processes; a loaded machine needs the headroom

  test("a reading is reused within its TTL and refetched after it", async () => {
    let now = 1_000_000;
    let fetches = 0;
    const cache = () => new FileUsageCache({ directory, ttlMs: 60_000, now: () => now });
    const fetch = async () => {
      fetches += 1;
      return result();
    };
    const first = await cache().getOrFetch("k", 1_000, fetch, timedOut);
    now += 59_999;
    const second = await cache().getOrFetch("k", 1_000, fetch, timedOut);
    expect(fetches).toBe(1);
    expect(second.fetchedAt.getTime()).toBe(first.fetchedAt.getTime());
    now += 1;
    await cache().getOrFetch("k", 1_000, fetch, timedOut);
    expect(fetches).toBe(2);
  });

  test("an error reading is reused only for the failure TTL", async () => {
    let now = 5_000_000;
    let fetches = 0;
    const cache = () => new FileUsageCache({ directory, ttlMs: 60_000, now: () => now });
    const fetch = async () => {
      fetches += 1;
      return result("error");
    };
    await cache().getOrFetch("k", 1_000, fetch, timedOut);
    now += FAILURE_TTL_MS - 1;
    await cache().getOrFetch("k", 1_000, fetch, timedOut);
    expect(fetches).toBe(1);
    now += 1;
    await cache().getOrFetch("k", 1_000, fetch, timedOut);
    expect(fetches).toBe(2);
  });

  test("fresh skips a cached reading but still writes its own", async () => {
    let fetches = 0;
    const fetch = async () => {
      fetches += 1;
      return result();
    };
    await new FileUsageCache({ directory, ttlMs: 60_000 }).getOrFetch("k", 1_000, fetch, timedOut);
    await new FileUsageCache({ directory, ttlMs: 60_000, fresh: true }).getOrFetch("k", 1_000, fetch, timedOut);
    expect(fetches).toBe(2);
    await new FileUsageCache({ directory, ttlMs: 60_000 }).getOrFetch("k", 1_000, fetch, timedOut);
    expect(fetches).toBe(2);
  });

  test("a lock file left behind blocks nobody", async () => {
    // The kernel lock dies with its holder; the file itself means nothing.
    writeFileSync(join(directory, "k.lock"), "left by a process that crashed", { mode: 0o600 });
    let fetches = 0;
    const hit = await new FileUsageCache({ directory, ttlMs: 60_000, sleep: async () => { throw new Error("waited"); } })
      .getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
    expect(fetches).toBe(1);
    expect(hit.result.status).toBe("ok");
  });

  test("a holder that is killed releases the lock", async () => {
    const lockPath = join(directory, "k.lock");
    const flockModule = resolve(import.meta.dir, "../src/flock.ts");
    const child = Bun.spawn([process.execPath, "-e", `
      const { openSync } = require("node:fs");
      const { tryExclusiveFlock } = require(${JSON.stringify(flockModule)});
      const fd = openSync(${JSON.stringify(lockPath)}, "a+", 0o600);
      if (!tryExclusiveFlock(fd)) process.exit(3);
      console.log("held");
      setInterval(() => {}, 1000);
    `], { stdout: "pipe" });
    let fetches = 0;
    // Regression (review round 12): a failed assertion left the holder
    // running forever.
    try {
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("held");
      const blocked = await new FileUsageCache({ directory, ttlMs: 60_000 })
        .getOrFetch("k", 300, async () => { fetches += 1; return result(); }, timedOut);
      expect(blocked.result.message).toBe("waited too long");
    } finally {
      child.kill(9);
      await child.exited;
    }
    const hit = await new FileUsageCache({ directory, ttlMs: 60_000 })
      .getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
    expect(fetches).toBe(1);
    expect(hit.result.status).toBe("ok");
  });

  test("a waiter whose own timeout passes ends as a timeout without fetching", async () => {
    // Regression (review 2026-12-16): the waiter used to fetch at its
    // deadline with a full new timeout, so a call could take twice its
    // timeout and start one more CodexBar process.
    let now = 20_000_000;
    const release = holdLock("k");
    let fetches = 0;
    const cache = new FileUsageCache({ directory, ttlMs: 60_000, now: () => now, sleep: async (ms) => { now += ms; } });
    const hit = await cache.getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
    release();
    expect(fetches).toBe(0);
    expect(now - 20_000_000).toBe(1_000);
    expect(hit.result.message).toBe("waited too long");
    expect(existsSync(join(directory, "k.json"))).toBe(false);
  });

  test("a live holder's lock is never taken over, however long it runs", async () => {
    // Regression (review rounds 1 and 4): lock files judged stale by age
    // were taken over while their holder lived, which let two fetches
    // overlap and an expired holder overwrite a newer reading.
    let now = 50_000_000;
    const release = holdLock("k");
    const cache = new FileUsageCache({ directory, ttlMs: 60_000, now: () => now, sleep: async (ms) => { now += ms * 1_000; } });
    let fetches = 0;
    const hit = await cache.getOrFetch("k", 300_000, async () => { fetches += 1; return result(); }, timedOut);
    expect(fetches).toBe(0);
    expect(hit.result.message).toBe("waited too long");
    expect(() => holdLock("k")).toThrow("lock already held");
    release();
  });

  test("a failure is reused only by a caller with about the same timeout", async () => {
    // Regression (review 2026-12-16): after a 10 s timeout, the suggested
    // retry with --timeout 30 got the cached error and fetched nothing.
    let fetches = 0;
    const fetch = async () => { fetches += 1; return result("error"); };
    const cache = new FileUsageCache({ directory, ttlMs: 60_000 });
    await cache.getOrFetch("k", 10_000, fetch, timedOut);
    await cache.getOrFetch("k", 10_000, fetch, timedOut);
    expect(fetches).toBe(1);
    await cache.getOrFetch("k", 30_000, fetch, timedOut);
    expect(fetches).toBe(2);
    // Regression (review round 9): a shorter caller reused the failure and
    // got timeout advice written for the longer timeout.
    await cache.getOrFetch("k", 5_000, fetch, timedOut);
    expect(fetches).toBe(3);
  });

  test("concurrent --fresh callers share one fetch", async () => {
    // Regression (review 2026-12-16): a fresh waiter rejected the reading a
    // fetch started before it had finished after it, and fetched again.
    let fetches = 0;
    const fetch = async () => {
      fetches += 1;
      await new Promise((done) => setTimeout(done, 100));
      return result();
    };
    // Five processes started before the fetch began (their own start
    // times), arriving at the cache over 40 ms.
    const freshSince = performance.timeOrigin + performance.now();
    const callers = Array.from({ length: 5 }, (_, index) =>
      new Promise((done) => setTimeout(done, index * 10)).then(() =>
        new FileUsageCache({ directory, ttlMs: 60_000, fresh: true, freshSince, sleep: fastSleep })
          .getOrFetch("k", 5_000, fetch, timedOut)),
    );
    await Promise.all(callers);
    expect(fetches).toBe(1);
  });

  test("a waiter that gets the lock fetches only with the time it has left", async () => {
    // Regression (review round 2): a waiter that took the lock late fetched
    // with its full timeout, so a call could run twice its timeout.
    let now = 60_000_000;
    const release = holdLock("k");
    const budgets: number[] = [];
    const cache = new FileUsageCache({
      directory, ttlMs: 60_000, now: () => now,
      sleep: async (ms) => { now += ms; if (now - 60_000_000 >= 600) release(); },
    });
    await cache.getOrFetch("k", 1_000, async (budget) => { budgets.push(budget); return result(); }, timedOut);
    release();
    expect(budgets).toHaveLength(1);
    expect(budgets[0]).toBeLessThanOrEqual(400);
    expect(budgets[0]).toBeGreaterThan(0);
  });

  test("a lock freed only at the deadline starts no fetch", async () => {
    let now = 70_000_000;
    const release = holdLock("k");
    let fetches = 0;
    const cache = new FileUsageCache({
      directory, ttlMs: 60_000, now: () => now,
      sleep: async (ms) => { now += ms; if (now - 70_000_000 >= 1_000) release(); },
    });
    const hit = await cache.getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
    release();
    expect(fetches).toBe(0);
    expect(hit.result.message).toBe("waited too long");
  });

  test("a waiter past its deadline takes a reading completed in time whose writer still holds the lock", async () => {
    // Regression (review round 13): with the lock still held and no time
    // left, the waiter returned a timeout without looking at the cache,
    // although the writer had renamed a reading into place 50 ms before
    // the deadline and was only pruning before releasing the lock.
    const start = 80_000_000;
    let now = start;
    const release = holdLock("k");
    const cache = new FileUsageCache({ directory, ttlMs: 60_000, now: () => now, sleep: async (ms) => { now += ms; } });
    const internals = cache as unknown as { tryLock: (path: string) => unknown };
    const realTryLock = internals.tryLock.bind(cache);
    let attempts = 0;
    internals.tryLock = (path: string) => {
      const lock = realTryLock(path);
      attempts += 1;
      if (attempts === 2) {
        writeFileSync(join(directory, "k.json"), JSON.stringify({ version: 5, key: "k", fetchedAtMs: start + 100, completedAtMs: start + 950, timeoutMs: 5_000, failures: 0, good: null, result: result() }), { mode: 0o600 });
        now = start + 1_000;
      }
      return lock;
    };
    let fetches = 0;
    const hit = await cache.getOrFetch("k", 1_000, async () => { fetches += 1; return result("error"); }, timedOut);
    release();
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(fetches).toBe(0);
    expect(hit.result.status).toBe("ok");
    expect(hit.fetchedAt.getTime()).toBe(start + 100);
  });

  test("an entry stamped in the reader's future is not reused", async () => {
    // Regression (review round 13): a failure whose completion time was
    // ahead of the reader's clock had a negative age, so after the clock
    // moved back it was reused past its 15 s window and blocked retries.
    const now = 90_000_000;
    const cache = new FileUsageCache({ directory, ttlMs: 60_000, now: () => now });
    for (const status of ["error", "ok"] as const) {
      writeFileSync(join(directory, "k.json"), JSON.stringify({ version: 5, key: "k", fetchedAtMs: now - 1_000, completedAtMs: now + 1_000, timeoutMs: 5_000, failures: 0, good: null, result: result(status) }), { mode: 0o600 });
      let fetches = 0;
      await cache.getOrFetch("k", 5_000, async () => { fetches += 1; return result(); }, timedOut);
      expect(fetches).toBe(1);
    }
  });

  test("a timer that fires late still returns a reading completed before the deadline", async () => {
    // Regression (review round 6): a 100 ms waiter whose poll woke at the
    // deadline reported a timeout although a reading had landed at 40 ms.
    let now = 74_000_000;
    const release = holdLock("k");
    const cache = new FileUsageCache({
      directory, ttlMs: 60_000, now: () => now,
      sleep: async () => {
        writeFileSync(join(directory, "k.json"), JSON.stringify({ version: 5, key: "k", fetchedAtMs: now + 10, completedAtMs: now + 40, timeoutMs: 5_000, failures: 0, good: null, result: result() }), { mode: 0o600 });
        now += 100;
      },
    });
    const hit = await cache.getOrFetch("k", 100, async () => result("error"), timedOut);
    release();
    expect(hit.result.status).toBe("ok");
  });

  test("a waiter that takes the lock after its deadline ignores a reading completed after it", async () => {
    // Regression (review round 7): the read after taking the lock had no
    // deadline, so a reading completed at 101 ms reached a 100 ms caller.
    let now = 76_000_000;
    const release = holdLock("k");
    let fetches = 0;
    const cache = new FileUsageCache({
      directory, ttlMs: 60_000, now: () => now,
      sleep: async () => {
        now += 50;
        if (now - 76_000_000 >= 100) {
          writeFileSync(join(directory, "k.json"), JSON.stringify({ version: 5, key: "k", fetchedAtMs: now, completedAtMs: now + 1, timeoutMs: 5_000, failures: 0, good: null, result: result() }), { mode: 0o600 });
          release();
          now += 1;
        }
      },
    });
    const hit = await cache.getOrFetch("k", 100, async () => { fetches += 1; return result(); }, timedOut);
    release();
    expect(fetches).toBe(0);
    expect(hit.result.message).toBe("waited too long");
  });

  test("CodexBar's children do not inherit the lock", async () => {
    // A descendant that outlives usagemux must not keep the key locked.
    await new FileUsageCache({ directory, ttlMs: 60_000 }).getOrFetch("k", 5_000, async () => {
      const child = Bun.spawn(["/bin/sh", "-c", "/bin/sleep 3 >/dev/null 2>&1 &"], { stdout: "ignore", stderr: "ignore" });
      await child.exited;
      return result();
    }, timedOut);
    expect(() => holdLock("k")()).not.toThrow();
  });

  test("files untouched for a day are pruned, and a pruned lock file is never shared", async () => {
    // Regression (review round 7): every rotated credential left an entry
    // and a lock file behind for good.
    resetPruneState();
    const old = (Date.now() - PRUNE_AGE_MS - 60_000) / 1_000;
    const key = (n: string) => `codex-${n.repeat(32)}`;
    const stale = [`${key("a")}.json`, `${key("a")}.lock`, `${key("b")}.lock`, `${key("c")}.json.123.abcdef012345.tmp`];
    // Regression (review round 8): any old .json or .tmp went, including
    // other programs' files in a shared USAGEMUX_CACHE_DIR.
    const foreign = ["another-app-settings.json", "notes.tmp", "stale.lock"];
    for (const name of [...stale, ...foreign]) {
      writeFileSync(join(directory, name), "{}", { mode: 0o600 });
      utimesSync(join(directory, name), old, old);
    }
    writeFileSync(join(directory, `${key("d")}.lock`), "", { mode: 0o600 });
    const release = holdLock(key("e"));
    utimesSync(join(directory, `${key("e")}.lock`), old, old);
    await new FileUsageCache({ directory, ttlMs: 60_000 }).getOrFetch("k", 1_000, async () => result(), timedOut);
    const left = readdirSync(directory).sort();
    expect(left).toEqual([...foreign, `${key("d")}.lock`, `${key("e")}.lock`, "k.json", "k.lock"].sort());
    release();
    // A caller whose lock file is unlinked after it opened it locks the
    // new file instead of the removed one.
    let removed = false;
    const hit = await new FileUsageCache({ directory, ttlMs: 60_000, lock: (fd) => {
      if (!removed) { removed = true; rmSync(join(directory, "j.lock")); }
      return tryExclusiveFlock(fd);
    } }).getOrFetch("j", 1_000, async () => result(), timedOut);
    expect(hit.result.status).toBe("ok");
    expect(existsSync(join(directory, "j.lock"))).toBe(true);
  });

  test("a pruner never deletes a lock file that replaced the one it locked", async () => {
    // Regression (review round 8): a pruner locked an already-removed
    // file and then deleted its live replacement.
    resetPruneState();
    const old = (Date.now() - PRUNE_AGE_MS - 60_000) / 1_000;
    const orphan = join(directory, `codex-${"f".repeat(32)}.lock`);
    writeFileSync(orphan, "", { mode: 0o600 });
    utimesSync(orphan, old, old);
    const orphanInode = statSync(orphan).ino;
    await new FileUsageCache({ directory, ttlMs: 60_000, lock: (fd) => {
      if (fstatSync(fd).ino === orphanInode) {
        rmSync(orphan);
        writeFileSync(orphan, "replacement", { mode: 0o600 });
      }
      return tryExclusiveFlock(fd);
    } }).getOrFetch("k", 1_000, async () => result(), timedOut);
    expect(readFileSync(orphan, "utf8")).toBe("replacement");
  });

  test("pruning leaves a key alone while its lock is held, so a refresh in progress survives", async () => {
    // Regression (review round 9): pruning unlinked an old entry without
    // the key's lock, and could delete a reading a fetch had just written.
    resetPruneState();
    const old = (Date.now() - PRUNE_AGE_MS - 60_000) / 1_000;
    const key = `codex-${"9".repeat(32)}`;
    writeFileSync(join(directory, `${key}.json`), "{}", { mode: 0o600 });
    utimesSync(join(directory, `${key}.json`), old, old);
    const release = holdLock(key);
    await new FileUsageCache({ directory, ttlMs: 60_000 }).getOrFetch("k", 1_000, async () => result(), timedOut);
    release();
    expect(existsSync(join(directory, `${key}.json`))).toBe(true);
  });

  test("a failure is remembered past its 15 s, so its retry interval can grow", async () => {
    // Regression (2026-12-29): the next prune deleted a failure after 15 s,
    // and with it the count of failures and the last good reading.
    resetPruneState();
    const past = (Date.now() - FAILURE_TTL_MS - 5_000) / 1_000;
    const failed = `codex-${"7".repeat(32)}`;
    const path = join(directory, `${failed}.json`);
    writeFileSync(path, JSON.stringify({ version: 5, key: failed, fetchedAtMs: 1, completedAtMs: 1, timeoutMs: 1, failures: 3, good: null, result: result("error") }), { mode: 0o600 });
    utimesSync(path, past, past);
    await new FileUsageCache({ directory, ttlMs: 60_000 }).getOrFetch("k", 1_000, async () => result(), timedOut);
    expect(readEntry(path)?.failures).toBe(3);
  });

  test("an entry that is a FIFO reads as a miss without blocking", () => {
    // Regression (review round 12): the entry was checked by path, then
    // read by path, so a swapped-in FIFO could hang the read.
    const path = join(directory, "e.json");
    Bun.spawnSync(["mkfifo", path]);
    expect(readEntry(path)).toBeNull();
  });

  test("an old entry and its old lock both go in one pass, whatever the listing order", async () => {
    // Regression (review round 9): a lock listed before its entry was kept
    // because the entry still existed at that moment.
    resetPruneState();
    const old = (Date.now() - PRUNE_AGE_MS - 60_000) / 1_000;
    const key = `codex-${"8".repeat(32)}`;
    for (const suffix of [".lock", ".json"]) {
      writeFileSync(join(directory, `${key}${suffix}`), "{}", { mode: 0o600 });
      utimesSync(join(directory, `${key}${suffix}`), old, old);
    }
    await new FileUsageCache({ directory, ttlMs: 60_000 }).getOrFetch("k", 1_000, async () => result(), timedOut);
    expect(readdirSync(directory).filter((name) => name.startsWith(key))).toEqual([]);
  });

  test("a failure from a fetch cut short by a wait is not shared", async () => {
    // Regression (review round 10): a 300 s caller that fetched with 1 s
    // left cached a failure whose advice named the 300 s cap, and a 1 s
    // caller reused it.
    let now = 78_000_000;
    const release = holdLock("k");
    const cache = new FileUsageCache({ directory, ttlMs: 60_000, now: () => now,
      sleep: async (ms) => { now += ms; if (now - 78_000_000 >= 9_000) release(); } });
    await cache.getOrFetch("k", 10_000, async () => result("error"), timedOut);
    release();
    expect(existsSync(join(directory, "k.json"))).toBe(false);
  });

  test("a lock file whose inode keeps changing falls back to fetching, never spins", async () => {
    // Regression (review round 10): "retry" looped with no bound on a
    // filesystem whose inode numbers are not stable.
    let attempts = 0;
    let fetches = 0;
    const hit = await new FileUsageCache({ directory, ttlMs: 60_000, lock: (fd) => {
      attempts += 1;
      rmSync(join(directory, "k.lock"));
      writeFileSync(join(directory, "k.lock"), "", { mode: 0o600 });
      return tryExclusiveFlock(fd);
    } }).getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
    expect(hit.result.status).toBe("ok");
    expect(fetches).toBe(1);
    expect(attempts).toBe(4);
  });

  test("a timer that fires late returns a timeout, not a reading written after the deadline", async () => {
    // Regression (review round 4): the waiter returned a reading it found
    // after its timeout had passed.
    let now = 72_000_000;
    const release = holdLock("k");
    const cache = new FileUsageCache({
      directory, ttlMs: 60_000, now: () => now,
      sleep: async () => {
        now += 1_500;
        writeFileSync(join(directory, "k.json"), JSON.stringify({ version: 5, key: "k", fetchedAtMs: now, completedAtMs: now, timeoutMs: 5_000, failures: 0, good: null, result: result() }), { mode: 0o600 });
      },
    });
    const hit = await cache.getOrFetch("k", 1_000, async () => result(), timedOut);
    release();
    expect(hit.result.message).toBe("waited too long");
  });

  test("something other than a file at the lock path means reading without the cache", async () => {
    // Regression (review round 2): an unusable lock path made every call
    // wait out its timeout and report a false timeout.
    mkdirSync(join(directory, "k.lock"));
    let fetches = 0;
    const hit = await new FileUsageCache({ directory, ttlMs: 60_000 })
      .getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
    expect(fetches).toBe(1);
    expect(hit.result.status).toBe("ok");
  });

  test("a lock that cannot be created means reading without the cache", async () => {
    if (process.getuid?.() === 0) return; // root ignores the mode
    chmodSync(directory, 0o500);
    try {
      let fetches = 0;
      const hit = await new FileUsageCache({ directory, ttlMs: 60_000 })
        .getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
      expect(fetches).toBe(1);
      expect(hit.result.status).toBe("ok");
    } finally {
      chmodSync(directory, 0o700);
    }
  });

  test("an unreadable lock file means reading without the cache", async () => {
    if (process.getuid?.() === 0) return;
    writeFileSync(join(directory, "k.lock"), "", { mode: 0o000 });
    let fetches = 0;
    const hit = await new FileUsageCache({ directory, ttlMs: 60_000 })
      .getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
    expect(fetches).toBe(1);
    expect(hit.result.status).toBe("ok");
  });

  test("a lock call that fails means reading without the cache", async () => {
    let fetches = 0;
    const hit = await new FileUsageCache({ directory, ttlMs: 60_000, lock: () => { throw new Error("flock failed (errno 9)"); } })
      .getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
    expect(fetches).toBe(1);
    expect(hit.result.status).toBe("ok");
  });

  test("a waiter whose lock fails after its deadline starts no fetch", async () => {
    // Regression (review round 11): the "unusable" path fetched with 1 ms
    // even for a caller that had waited past its deadline.
    let now = 81_000_000;
    let calls = 0;
    let fetches = 0;
    const hit = await new FileUsageCache({ directory, ttlMs: 60_000, now: () => now,
      sleep: async (ms) => { now += ms; },
      lock: () => {
        calls += 1;
        if (calls === 1) return false; // contended: wait
        now += 2_000; // the next attempt fails past the deadline
        throw new Error("flock failed (errno 5)");
      } }).getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
    expect(fetches).toBe(0);
    expect(hit.result.message).toBe("waited too long");
  });

  test("a failure's 15 s window starts when its fetch ended", async () => {
    // Regression (review round 2): a 60 s timeout aged from its start was
    // already expired when written, so the burst it should spare refetched.
    let now = 80_000_000;
    let fetches = 0;
    const cache = () => new FileUsageCache({ directory, ttlMs: 60_000, now: () => now });
    await cache().getOrFetch("k", 60_000, async () => { fetches += 1; now += 60_000; return result("error"); }, timedOut);
    now += 10_000;
    await cache().getOrFetch("k", 60_000, async () => { fetches += 1; return result("error"); }, timedOut);
    expect(fetches).toBe(1);
  });

  test("an identical retry reuses a failure even when taking the lock took time", async () => {
    // Regression (review round 3): the entry stored the reduced budget, so
    // a retry with the same timeout looked longer and fetched again.
    let now = 90_000_000;
    let fetches = 0;
    const cache = () => new FileUsageCache({ directory, ttlMs: 60_000, now: () => (now += 3) });
    await cache().getOrFetch("k", 10_000, async () => { fetches += 1; return result("error"); }, timedOut);
    await cache().getOrFetch("k", 10_000, async () => { fetches += 1; return result("error"); }, timedOut);
    expect(fetches).toBe(1);
  });

  test("a failure from a fetch that got little time is not reused by a longer caller", async () => {
    // Regression (review round 4): the entry recorded the caller's timeout,
    // so a 1 s fetch after a 9 s wait counted as a 10 s failure.
    let now = 92_000_000;
    const release = holdLock("k");
    let fetches = 0;
    const waiter = new FileUsageCache({
      directory, ttlMs: 60_000, now: () => now,
      sleep: async (ms) => { now += ms; if (now - 92_000_000 >= 9_000) release(); },
    });
    await waiter.getOrFetch("k", 10_000, async () => { fetches += 1; return result("error"); }, timedOut);
    release();
    await new FileUsageCache({ directory, ttlMs: 60_000, now: () => now })
      .getOrFetch("k", 5_000, async () => { fetches += 1; return result("error"); }, timedOut);
    expect(fetches).toBe(2);
  });

  test("a caller that never waited fetches even with no time left, never a false wait timeout", async () => {
    // Regression (review round 4): setup that used a 1 ms timeout reported
    // a wait for another process that did not exist.
    let now = 95_000_000;
    let fetches = 0;
    const hit = await new FileUsageCache({ directory, ttlMs: 60_000, now: () => (now += 1) })
      .getOrFetch("k", 1, async (budget) => { fetches += 1; expect(budget).toBe(1); return result(); }, timedOut);
    expect(fetches).toBe(1);
    expect(hit.result.status).toBe("ok");
  });

  test("a --fresh caller shares a fetch that started after its process did, and only such a fetch", async () => {
    // Regression (review round 4): the start was taken after the command's
    // setup, so a reading fetched during setup was refetched. Regression
    // (review round 6): a fetch that began before the caller (perhaps for
    // the previous account) and merely ended after it was accepted.
    const now = 97_000_000;
    writeFileSync(join(directory, "k.json"), JSON.stringify({ version: 5, key: "k", fetchedAtMs: now - 15, completedAtMs: now - 10, timeoutMs: 5_000, failures: 0, good: null, result: result() }), { mode: 0o600 });
    let fetches = 0;
    const fetch = async () => { fetches += 1; return result(); };
    await new FileUsageCache({ directory, ttlMs: 60_000, fresh: true, freshSince: now - 20, now: () => now }).getOrFetch("k", 5_000, fetch, timedOut);
    expect(fetches).toBe(0);
    await new FileUsageCache({ directory, ttlMs: 60_000, fresh: true, freshSince: now - 12, now: () => now }).getOrFetch("k", 5_000, fetch, timedOut);
    expect(fetches).toBe(1);
  });

  test("the default clock has sub-millisecond resolution", async () => {
    let first = 0;
    let second = 0;
    await new FileUsageCache({ directory, ttlMs: 60_000 })
      .getOrFetch("a", 1_000, async () => result(), timedOut);
    first = JSON.parse(readFileSync(join(directory, "a.json"), "utf8")).completedAtMs;
    second = JSON.parse(readFileSync(join(directory, "a.json"), "utf8")).fetchedAtMs;
    // Both of the cache's own timestamps carry a fraction (a whole number
    // by chance for both is a one-in-a-trillion event).
    expect(Number.isInteger(first) && Number.isInteger(second)).toBe(false);
    expect(first).toBeGreaterThanOrEqual(second);
  });

  test("a waiter takes the reading another process wrote", async () => {
    let now = 30_000_000;
    const release = holdLock("k");
    const entry = join(directory, "k.json");
    let fetches = 0;
    const cache = new FileUsageCache({
      directory, ttlMs: 60_000, now: () => now,
      sleep: async (ms) => {
        now += ms;
        writeFileSync(entry, JSON.stringify({ version: 5, key: "k", fetchedAtMs: now, completedAtMs: now, timeoutMs: 5_000, failures: 0, good: null, result: result() }), { mode: 0o600 });
      },
    });
    await cache.getOrFetch("k", 5_000, async () => { fetches += 1; return result(); }, timedOut);
    release();
    expect(fetches).toBe(0);
  });

  test("a directory others may write is not used", async () => {
    chmodSync(directory, 0o777);
    let fetches = 0;
    const cache = new FileUsageCache({ directory, ttlMs: 60_000 });
    await cache.getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
    await cache.getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
    expect(fetches).toBe(2);
    expect(readdirSync(directory)).toEqual([]);
  });

  test("an unusable cache path falls back to fetching", async () => {
    const file = join(directory, "not-a-directory");
    writeFileSync(file, "");
    const hit = await new FileUsageCache({ directory: join(file, "sub"), ttlMs: 60_000 })
      .getOrFetch("k", 1_000, async () => result(), timedOut);
    expect(hit.result.status).toBe("ok");
  });

  test("entries that are malformed, foreign-writable, or another version read as misses", () => {
    const path = join(directory, "e.json");
    expect(readEntry(path)).toBeNull();
    writeFileSync(path, "not json", { mode: 0o600 });
    expect(readEntry(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ version: 1, fetchedAtMs: 1, result: result() }), { mode: 0o600 });
    expect(readEntry(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ version: 2, fetchedAtMs: 1, completedAtMs: 1, timeoutMs: 1, failures: 0, good: null, result: result() }), { mode: 0o600 });
    expect(readEntry(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ version: 5, key: "e", fetchedAtMs: 1, completedAtMs: 1, timeoutMs: 1, failures: 0, good: null, result: { client: "codex" } }), { mode: 0o600 });
    expect(readEntry(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ version: 5, key: "e", fetchedAtMs: 1, completedAtMs: 1, result: result() }), { mode: 0o600 });
    expect(readEntry(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ version: 5, key: "e", fetchedAtMs: 1, completedAtMs: 1, timeoutMs: 1, failures: 0, good: null, result: result() }), { mode: 0o600 });
    expect(readEntry(path)?.fetchedAtMs).toBe(1);
    chmodSync(path, 0o666);
    expect(readEntry(path)).toBeNull();
  });

  test("an entry whose result has the wrong shape reads as a miss", () => {
    // Regression (review round 5): windows [null] passed the shallow check
    // and crashed the text formatter; any string passed as a status.
    const path = join(directory, "e.json");
    const entry = (patch: Record<string, unknown>) =>
      writeFileSync(path, JSON.stringify({ version: 5, key: "e", fetchedAtMs: 1, completedAtMs: 1, timeoutMs: 1, failures: 0, good: null, result: { ...result(), ...patch } }), { mode: 0o600 });
    const window = { kind: "session", usedPercent: 10, remainingPercent: 90, windowMinutes: 300, resetsAt: null, placeholder: false };
    entry({ windows: [window], credits: { remaining: 5, unit: "usd" } });
    expect(readEntry(path)).not.toBeNull();
    // Regression (review round 10): an entry renamed to another key (by
    // whoever can write the directory's parent) is not served for it.
    writeFileSync(path, JSON.stringify({ version: 5, key: "other", fetchedAtMs: 1, completedAtMs: 1, timeoutMs: 1, failures: 0, good: null, result: result() }), { mode: 0o600 });
    expect(readEntry(path)).toBeNull();
    // Regression (review round 10): a finite time outside the Date range
    // made toISOString throw.
    writeFileSync(path, JSON.stringify({ version: 5, key: "e", fetchedAtMs: -1e20, completedAtMs: 1, timeoutMs: 1, failures: 0, good: null, result: result() }), { mode: 0o600 });
    expect(readEntry(path)).toBeNull();
    // Regression (review round 9): Infinity metadata never expired.
    writeFileSync(path, `{"version":5,"key":"e","fetchedAtMs":1,"completedAtMs":1e400,"timeoutMs":1e400,"failures":0,"good":null,"result":${JSON.stringify(result())}}`, { mode: 0o600 });
    expect(readEntry(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ version: 5, key: "e", fetchedAtMs: 1, completedAtMs: 1, timeoutMs: 1, failures: 0, good: null, result: { ...result(), credits: { remaining: 0, unit: "usd" } } }).replace('"remaining":0', '"remaining":1e400'), { mode: 0o600 });
    expect(readEntry(path)).toBeNull();
    for (const patch of [
      { windows: [null] }, { windows: [{ ...window, usedPercent: "10" }] }, { windows: [{ ...window, placeholder: 1 }] },
      { status: "great" }, { plan: 3 }, { credits: { remaining: "5" } },
    ]) {
      entry(patch);
      expect(readEntry(path)).toBeNull();
    }
  });

  test("a reading from the future is not trusted", async () => {
    const now = 40_000_000;
    writeFileSync(join(directory, "k.json"), JSON.stringify({ version: 5, key: "k", fetchedAtMs: now + 5_000, completedAtMs: now + 5_000, timeoutMs: 1_000, failures: 0, good: null, result: result() }), { mode: 0o600 });
    let fetches = 0;
    await new FileUsageCache({ directory, ttlMs: 60_000, now: () => now })
      .getOrFetch("k", 1_000, async () => { fetches += 1; return result(); }, timedOut);
    expect(fetches).toBe(1);
  });
});

describe("cache key and settings", () => {
  test("a client's own endpoint and account selectors are part of its key", () => {
    // Regression (review rounds 5, 7 and 11): variables that reach CodexBar
    // did not change the key.
    const selectors = {
      codex: ["CODEX_HOME", "OPENAI_API_KEY", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID", "AZURE_OPENAI_ENDPOINT", "OPENAI_API_BASE"],
      claude: ["CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "AWS_REGION",
        "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "CLOUD_ML_PROJECT_ID", "SOME_NEW_GATEWAY_API_KEY"],
      qwen: ["QWEN_CLOUD_COOKIE", "QWEN_CLOUD_HOST", "QWEN_CLOUD_QUOTA_URL"],
      cline: ["CLINE_PROVIDER_SETTINGS_PATH", "CLINE_DATA_DIR", "CLINE_DIR", "CLINEPASS_API_KEY"],
      zai: ["Z_AI_API_KEY", "Z_AI_API_HOST", "Z_AI_QUOTA_URL", "GLM_API_KEY", "ZHIPUAI_API_KEY", "BIGMODEL_API_KEY"],
      kimi: ["KIMI_CODE_API_KEY", "KIMI_CODE_HOME", "KIMI_CODE_BASE_URL"],
      copilot: ["COPILOT_API_TOKEN"], droid: ["FACTORY_API_KEY"], agy: ["GEMINI_CLI_HOME"],
      gemini: ["GEMINI_OAUTH_CLIENT_SECRET", "GEMINI_API_KEY"],
      opencode: ["CODEXBAR_OPENCODE_WORKSPACE_ID", "XDG_DATA_HOME"],
    } as const;
    for (const [client, names] of Object.entries(selectors)) {
      const key = (environment: Record<string, string>) => cacheKey(client as keyof typeof selectors, "/bin/codexbar", { HOME: "/h", ...environment });
      for (const name of names) {
        expect([name, key({ [name]: "x" }) !== key({})]).toEqual([name, true]);
      }
    }
  });

  test("a client without a provider adds nothing to the key's variables", () => {
    // Regression (review 2026-12-29): a missing entry put "undefined" into
    // the pattern, so UNDEFINED_TOKEN split the key.
    const base = cacheKey("pi", "/bin/codexbar", { HOME: "/h" });
    for (const name of ["UNDEFINED_TOKEN", "NULL_TOKEN", "OPENAI_API_KEY"]) {
      expect(cacheKey("pi", "/bin/codexbar", { HOME: "/h", [name]: "x" })).toBe(base);
    }
    expect(cacheKey("pi", "/bin/codexbar", { HOME: "/h2" })).not.toBe(base);
  });

  test("callers in different sessions share a key", () => {
    // Regression (2026-12-29): PATH, another provider's credentials and
    // Claude Code's per-session token split the readings. One Mac held 28
    // codex and 23 zai readings, so most callers paid for a fetch.
    const session = (id: string) => ({
      HOME: "/h", PATH: `/sessions/${id}/bin:/bin`, CLAUDE_CODE_MESSAGING_TOKEN: id, CLAUDE_CODE_SESSION_ACCESS_TOKEN: id,
    });
    for (const client of ["claude", "codex", "zai", "agy"] as const) {
      expect(cacheKey(client, "/bin/codexbar", session("a"))).toBe(cacheKey(client, "/bin/codexbar", session("b")));
    }
  });

  test("the key ignores session variables and follows account variables", () => {
    const base = { HOME: "/h", PATH: "/bin" };
    const key = cacheKey("claude", "/x/codexbar", base);
    expect(cacheKey("claude", "/x/codexbar", { ...base, AGENTSTAT_KEY: "s1", TERM_SESSION_ID: "t" })).toBe(key);
    expect(cacheKey("claude", "/x/codexbar", { ...base, CLAUDE_CONFIG_DIR: "/other" })).not.toBe(key);
    expect(cacheKey("claude", "/x/codexbar", { ...base, ANTHROPIC_API_KEY: "k" })).not.toBe(key);
    expect(cacheKey("claude", "/x/codexbar", { ...base, HOME: "/h2" })).not.toBe(key);
    expect(cacheKey("claude", "/y/codexbar", base)).not.toBe(key);
    expect(cacheKey("codex", "/x/codexbar", base)).not.toBe(key);
    expect(key.startsWith("claude-")).toBe(true);
    expect(key).not.toContain("/h");
  });

  test("TTL comes from USAGEMUX_CACHE_TTL, with 0 turning the cache off", () => {
    expect(cacheTtlMs({})).toBe(DEFAULT_TTL_MS);
    expect(cacheTtlMs({ USAGEMUX_CACHE_TTL: " " })).toBe(DEFAULT_TTL_MS);
    expect(cacheTtlMs({ USAGEMUX_CACHE_TTL: "30" })).toBe(30_000);
    expect(cacheTtlMs({ USAGEMUX_CACHE_TTL: "0" })).toBe(0);
    expect(cacheTtlMs({ USAGEMUX_CACHE_TTL: "-1" })).toBe(DEFAULT_TTL_MS);
    expect(cacheTtlMs({ USAGEMUX_CACHE_TTL: "soon" })).toBe(DEFAULT_TTL_MS);
    // Regression (review round 2): 1e308 s became Infinity ms, so readings never expired.
    expect(cacheTtlMs({ USAGEMUX_CACHE_TTL: "1e308" })).toBe(DEFAULT_TTL_MS);
    expect(cacheTtlMs({ USAGEMUX_CACHE_TTL: "86400" })).toBe(86_400_000);
    expect(createDefaultCache({ USAGEMUX_CACHE_TTL: "0" })).toBeNull();
    expect(createDefaultCache({ USAGEMUX_CACHE_DIR: directory })).toBeInstanceOf(FileUsageCache);
  });

  test("Linux locking falls back from glibc's libc name to musl's", () => {
    // Regression (review round 6): only libc.so.6 was tried, so Alpine
    // silently ran without the shared cache.
    const tried: string[] = [];
    const musl = firstLoadable(LINUX_LIBC_NAMES, (name) => {
      tried.push(name);
      if (name === "libc.so.6") throw new Error("not found");
      return name;
    }, undefined);
    expect(musl).toBe("libc.so");
    expect(tried).toEqual(["libc.so.6", "libc.so"]);
    expect(() => firstLoadable(["a"], () => { throw new Error("none"); }, undefined)).toThrow("none");
    expect(() => firstLoadable([], () => 1, undefined)).toThrow("no library names given");
  });

  test("relative cache paths are ignored", () => {
    // Regression (review round 6): XDG_CACHE_HOME=.cache put the cache in
    // whatever checkout the caller ran in.
    expect(defaultCacheDirectory({ HOME: "/h", XDG_CACHE_HOME: ".cache" }, "linux")).toBe("/h/.cache/usagemux");
    expect(defaultCacheDirectory({ HOME: "/h", USAGEMUX_CACHE_DIR: "cache" }, "linux")).toBe("/h/.cache/usagemux");
    expect(defaultCacheDirectory({ HOME: "/h", USAGEMUX_CACHE_DIR: "/c" }, "linux")).toBe("/c");
    // Regression (review round 9): a relative HOME passed through homedir().
    expect(defaultCacheDirectory({ HOME: "relative", XDG_CACHE_HOME: "" }, "linux")).toStartWith("/");
  });

  test("the directory follows USAGEMUX_CACHE_DIR, then the platform default", () => {
    expect(defaultCacheDirectory({ USAGEMUX_CACHE_DIR: "/c" })).toBe("/c");
    expect(defaultCacheDirectory({ HOME: "/h" }, "darwin")).toBe("/h/Library/Caches/usagemux");
    expect(defaultCacheDirectory({ HOME: "/h" }, "linux")).toBe("/h/.cache/usagemux");
    expect(defaultCacheDirectory({ HOME: "/h", XDG_CACHE_HOME: "/x" }, "linux")).toBe("/x/usagemux");
  });

  test("a reused reading dates the snapshot to that reading", async () => {
    const backend = {
      findExecutable: async () => "/fake/codexbar",
      buildEnvironment: async () => ({ HOME: "/h" }),
      fetch: async () => ({ provider: "codex", usage: { primary: { usedPercent: 10 } } }),
    };
    let now = Date.parse("2026-12-16T10:00:00.000Z");
    const cache = new FileUsageCache({ directory, ttlMs: 60_000, now: () => now });
    const first = await createSnapshot({ clients: ["codex", "aider"] }, { backend, cache, now: () => new Date(now) });
    now += 30_000;
    const second = await createSnapshot({ clients: ["codex", "aider"] }, { backend, cache, now: () => new Date(now) });
    expect(first.generatedAt).toBe("2026-12-16T10:00:00.000Z");
    expect(second.generatedAt).toBe("2026-12-16T10:00:00.000Z");
    expect(second.results.map((r) => r.status)).toEqual(["ok", "not-applicable"]);
  });

  test("a caller that times out waiting reports a timeout with the retry remedy", async () => {
    const backend = {
      findExecutable: async () => "/fake/codexbar",
      buildEnvironment: async () => ({ HOME: "/h" }),
      fetch: async () => { throw new Error("must not fetch"); },
    };
    const cache = { getOrFetch: async (_k: string, _t: number, _f: unknown, waitTimedOut: () => UsageResult) =>
      ({ fetchedAt: new Date(), result: waitTimedOut() }) };
    const snapshot = await createSnapshot({ clients: ["claude"], timeoutMs: 5_000 }, { backend, cache });
    expect(snapshot.results[0]!.status).toBe("error");
    expect(snapshot.results[0]!.message).toContain("Timed out after 5000ms waiting for another usagemux process's reading.");
    expect(snapshot.results[0]!.message).toContain("--timeout");
  });

  test("a timeout at the 300 s cap is not told to raise the timeout, though the fetch got a little less", async () => {
    // Regression (review round 7): the reduced budget picked the advice, so
    // a --timeout 300 caller was told to retry with up to 300 seconds.
    const { BackendTimeoutError } = await import("../src/backend");
    const backend = {
      findExecutable: async () => "/fake/codexbar",
      buildEnvironment: async () => ({ HOME: "/h" }),
      fetch: async () => { throw new BackendTimeoutError("CodexBar timed out after 299999ms."); },
    };
    const cache = { getOrFetch: async (_k: string, _t: number, fetch: (ms: number) => Promise<UsageResult>) =>
      ({ fetchedAt: new Date(), result: await fetch(299_999) }) };
    const snapshot = await createSnapshot({ clients: ["claude"], timeoutMs: 300_000 }, { backend, cache });
    expect(snapshot.results[0]!.message).toContain("cap already in use");
    expect(snapshot.results[0]!.message).not.toContain("Retry this client");
  });
});
