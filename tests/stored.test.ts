import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { CLAIM_MS, FileUsageCache, MAX_RETRY_MS, REFRESH_AGE_MS, cacheKey } from "../src/cache";
import { main } from "../src/cli";
import { KIMI_AGED_OUT_MESSAGE, type Client } from "../src/clients";
import { REFRESH_TIMEOUT_MS, createStoredSnapshot } from "../src/stored";
import type { UsageResult } from "../src/types";

const RESET = "2026-12-29T12:00:00.000Z";
const START = Date.parse("2026-12-29T10:00:00.000Z");

function reading(status: UsageResult["status"] = "ok"): UsageResult {
  return {
    client: "codex", provider: "codex", status, source: "codexbar", plan: null, account: null,
    windows: status === "ok"
      ? [{ kind: "primary", usedPercent: 90, remainingPercent: 10, windowMinutes: 300, resetsAt: RESET, placeholder: false }]
      : [],
    credits: null, subscriptionRenewsAt: null, subscriptionExpiresAt: null,
    message: status === "ok" ? null : "no cookies",
  };
}

let directory: string;
let now: number;
let started: { clients: Client[]; timeoutMs: number }[];
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "usagemux-stored-"));
  now = START;
  started = [];
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const backend = { findExecutable: async (): Promise<string | null> => "/x/codexbar", buildEnvironment: async () => ({ HOME: "/h" }) };
const KEY = cacheKey("codex", "/x/codexbar", { HOME: "/h" });
const cache = () => new FileUsageCache({ directory, ttlMs: 60_000, now: () => now });
const read = (clients: Client[] = ["codex"], timeoutMs?: number) =>
  createStoredSnapshot({ clients, timeoutMs }, {
    backend, cache: cache(), now: () => new Date(now),
    startRefresh: (refreshed, limit) => { started.push({ clients: refreshed, timeoutMs: limit }); },
  });
/** One finished fetch, as the background process makes it. */
const store = (status: UsageResult["status"]) =>
  cache().getOrFetch(KEY, 1_000, async () => reading(status), () => reading("error"));

describe("stored reads", () => {
  test("a first read says there is no reading and starts one refresh", async () => {
    const snapshot = await read(["codex", "aider"]);
    expect(snapshot.results[0]).toMatchObject({ status: "unavailable", message: "No stored reading for codex yet.", fetchedAt: null });
    expect(snapshot.results[1]).toMatchObject({ status: "not-applicable", fetchedAt: null });
    expect(snapshot.generatedAt).toBe(new Date(START).toISOString());
    expect(started).toEqual([{ clients: ["codex"], timeoutMs: REFRESH_TIMEOUT_MS }]);
    // The refresh was claimed: other readers start none, until it must have died.
    await read();
    expect(started).toHaveLength(1);
    now += CLAIM_MS;
    await read(["codex"], 5_000);
    expect(started[1]).toEqual({ clients: ["codex"], timeoutMs: 5_000 });
  });

  test("an old reading is returned with its time, and a refresh is started only when due", async () => {
    await store("ok");
    now += REFRESH_AGE_MS - 1_000;
    expect((await read()).results[0]).toMatchObject({ status: "ok", fetchedAt: new Date(START).toISOString() });
    expect(started).toHaveLength(0);
    now += 1_000;
    const snapshot = await read();
    expect(snapshot.generatedAt).toBe(new Date(START).toISOString());
    expect(snapshot.results[0]!.windows[0]!.remainingPercent).toBe(10);
    expect(started).toHaveLength(1);
  });

  test("many reads within 10 minutes start no provider, and the first one after starts exactly one", async () => {
    // Regression (2026-12-29): a refresh was due after the 60 s cache time,
    // so steady launches started a full claude about once a minute.
    await store("ok");
    for (let second = 0; second < 600; second += 1) {
      now = START + second * 1_000;
      await read();
    }
    expect(started).toHaveLength(0);
    now = START + REFRESH_AGE_MS;
    await Promise.all(Array.from({ length: 50 }, () => read()));
    expect(started).toHaveLength(1);
  });

  test("a running refresh is never joined or repeated", async () => {
    let finish = () => {};
    const running = cache().getOrFetch(KEY, 1_000, () => new Promise((done) => { finish = () => done(reading()); }), () => reading("error"));
    expect((await read()).results[0]!.status).toBe("unavailable");
    expect(started).toHaveLength(0);
    finish();
    await running;
  });

  test("a window that has reset since the reading has an unknown level", async () => {
    // A stored "10% left" from before the reset must not refuse a launch.
    await store("ok");
    now = Date.parse(RESET);
    expect((await read()).results[0]!.windows[0]).toMatchObject({ usedPercent: null, remainingPercent: null, resetsAt: RESET, placeholder: false });
  });

  test("failures keep the last good reading and are retried at a growing interval", async () => {
    await store("ok");
    let expected = REFRESH_AGE_MS;
    now += REFRESH_AGE_MS;
    for (let failures = 1; failures <= 7; failures += 1) {
      await store("error");
      expect((await read()).results[0]!.status).toBe("ok");
      now += expected - 1;
      await read();
      expect(started).toHaveLength(failures - 1);
      now += 1;
      await read();
      expect(started).toHaveLength(failures);
      expected = Math.min(expected * 2, MAX_RETRY_MS);
    }
    expect(expected).toBe(MAX_RETRY_MS);
    // A success starts the count again.
    await store("ok");
    now += 60_000;
    await store("error");
    now += REFRESH_AGE_MS;
    await read();
    expect(started).toHaveLength(8);
  });

  test("a provider that was never readable reports its last failure", async () => {
    await store("error");
    expect((await read()).results[0]).toMatchObject({ status: "error", message: expect.stringContaining("usagemux snapshot --client codex --fresh"), fetchedAt: new Date(START).toISOString() });
    expect(started).toHaveLength(0);
  });

  test("CodexBar's error text is not written to disk; usagemux's own explanations are", async () => {
    const path = join(directory, `${KEY}.json`);
    const failWith = async (message: string) => {
      now += REFRESH_AGE_MS;
      const own = await cache().getOrFetch(KEY, 1_000, async () => ({ ...reading("error"), message }), () => reading("error"));
      expect(own.result.message).toBe(message); // the caller that fetched sees it all
      return (await read()).results[0]!.message;
    };
    expect(await failWith("CodexBar reported: bad token sk-SECRET")).not.toContain("sk-SECRET");
    expect(readFileSync(path, "utf8")).not.toContain("sk-SECRET");
    const timeout = "CodexBar timed out after 1000ms. Retry this client.";
    expect(await failWith(timeout)).toBe(timeout);
    expect(await failWith(`CodexBar reported: x sk-SECRET ${KIMI_AGED_OUT_MESSAGE}`)).toBe(KIMI_AGED_OUT_MESSAGE);
  });

  test("a refused cache folder is named", async () => {
    chmodSync(directory, 0o777);
    const [result] = (await read()).results;
    expect(result!.status).toBe("unavailable");
    expect(result!.message).toContain(`The cache folder ${directory} cannot be used.`);
    expect(started).toHaveLength(0);
  });

  test("a last good reading dated in the future is not served", async () => {
    await store("error");
    const path = join(directory, `${KEY}.json`);
    const entry = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...entry, good: { fetchedAtMs: now + 3_600_000, result: reading() } }), { mode: 0o600 });
    expect((await read()).results[0]!.status).toBe("error");
  });

  test("a stored last good reading that is not a success makes the entry a miss", async () => {
    await store("error");
    const path = join(directory, `${KEY}.json`);
    const entry = JSON.parse(readFileSync(path, "utf8"));
    for (const status of ["error", "unavailable", "not-applicable"] as const) {
      writeFileSync(path, JSON.stringify({ ...entry, good: { fetchedAtMs: now, result: reading(status) } }), { mode: 0o600 });
      expect(cache().readStored(KEY).hit).toBeNull();
    }
  });

  test("a missing CodexBar and a cache that is off are reported without a refresh", async () => {
    const startRefresh = () => { throw new Error("must not refresh"); };
    const missing = await createStoredSnapshot({ clients: ["codex"] }, { backend: { ...backend, findExecutable: async () => null }, cache: cache(), startRefresh });
    expect(missing.results[0]!.message).toBe("CodexBar was not found on PATH.");
    const off = await createStoredSnapshot({ clients: ["codex"] }, { backend, cache: null, startRefresh });
    expect(off.results[0]!.message).toContain("USAGEMUX_CACHE_TTL=0");
    expect(readdirSync(directory)).toEqual([]);
  });

  test("a due refresh runs as a process of its own and stores its reading", async () => {
    const saved = { PATH: process.env.PATH, USAGEMUX_CACHE_DIR: process.env.USAGEMUX_CACHE_DIR, cwd: process.cwd() };
    process.env.PATH = resolve(import.meta.dir, "fixtures", "valid");
    process.env.USAGEMUX_CACHE_DIR = directory;
    process.chdir(tmpdir()); // the fixtures are inside this checkout
    try {
      const { CodexBarBackend } = await import("../src/backend");
      const real = () => createStoredSnapshot({ clients: ["codex"] }, {
        backend: new CodexBarBackend(), cache: new FileUsageCache({ directory, ttlMs: 60_000 }) });
      expect((await real()).results[0]!.status).toBe("unavailable");
      let snapshot = await real();
      for (let tries = 0; tries < 200 && snapshot.results[0]!.status !== "ok"; tries += 1) {
        await Bun.sleep(50);
        snapshot = await real();
      }
      expect(snapshot.results[0]!.windows[0]!.usedPercent).toBe(25);
    } finally {
      process.env.PATH = saved.PATH;
      process.env.USAGEMUX_CACHE_DIR = saved.USAGEMUX_CACHE_DIR;
      process.chdir(saved.cwd);
    }
  }, 20_000);

  test("the command prints when a stored reading was taken", async () => {
    await store("ok");
    let stdout = "";
    const code = await main(["snapshot", "--cached", "--client", "codex"], {
      backend: { ...backend, fetch: async () => { throw new Error("must not fetch"); } },
      cache: cache(), now: () => new Date(now), io: { stdout: (value) => { stdout += value; }, stderr: () => {} },
    });
    expect(code).toBe(0);
    expect(stdout).toBe(`codex: ok\n  read at: ${new Date(START).toISOString()}\n  primary: 10% remaining; resets ${RESET}\n`);
  });
});
