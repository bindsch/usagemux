import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { TREE_GRACE_MS } from "../src/process-tree";

/** The table "What the release gate proves" in docs/REQUIREMENTS.md, run
 * against the real launcher in separate processes. */

const LAUNCHER = resolve(import.meta.dir, "..", "bin", "usagemux");
const READ_LIMIT_MS = 500;
let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "usagemux-gate-")); });
afterEach(() => {
  // Only processes these fixtures recorded themselves.
  for (const pid of pids()) if (alive(pid)) process.kill(pid, "SIGKILL");
  rmSync(directory, { recursive: true, force: true });
});

const counter = () => join(directory, "pids");
const pids = () => existsSync(counter()) ? readFileSync(counter(), "utf8").split("\n").filter(Boolean).map(Number) : [];
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function until(condition: () => boolean, limitMs = 60_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("the expected state was not reached");
    await Bun.sleep(20);
  }
}

function start(fixture: string, ...options: string[]) {
  return startWith([LAUNCHER], fixture, ...options);
}
function startWith(command: string[], fixture: string, ...options: string[]) {
  return Bun.spawn([...command, "snapshot", "--client", "codex", "--format", "json", ...options], {
    cwd: directory, stdout: "pipe", stderr: "pipe",
    // Not the caller's PATH: a real codexbar on it must never run here.
    env: { ...process.env, PATH: `${resolve(import.meta.dir, "fixtures", fixture)}:/usr/bin:/bin`,
      USAGEMUX_CACHE_DIR: join(directory, "cache"), USAGEMUX_TEST_COUNTER: counter() },
  });
}
async function run(fixture: string, ...options: string[]) {
  const startedAt = performance.now();
  const child = start(fixture, ...options);
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { ms: performance.now() - startedAt, code, stderr, snapshot: JSON.parse(stdout) };
}

/** The fastest of a few tries: the limit is for an idle machine. */
async function fastest(attempt: () => Promise<{ ms: number }>): Promise<number> {
  let best = Infinity;
  for (let tries = 0; tries < 5 && best > READ_LIMIT_MS; tries += 1) best = Math.min(best, (await attempt()).ms);
  return best;
}

describe("release gate", () => {
  test("the last stored usage is read within 0.5 s without running a provider", async () => {
    await run("counting");
    expect(pids()).toHaveLength(1);
    const read = await run("counting", "--cached");
    expect(read.code).toBe(0);
    expect(read.snapshot.results[0]).toMatchObject({ status: "ok", fetchedAt: expect.any(String) });
    expect(await fastest(() => run("counting", "--cached"))).toBeLessThanOrEqual(READ_LIMIT_MS);
    expect(pids()).toHaveLength(1);
  }, 180_000);

  test("200 reads at once all answer, and one refresh runs", async () => {
    const reads = await Promise.all(Array.from({ length: 200 }, () => run("counting", "--cached")));
    for (const { code, snapshot } of reads) {
      expect([0, 69]).toContain(code);
      expect(snapshot.results[0].client).toBe("codex");
    }
    // The refresh finishes in the background and later reads see it.
    await until(() => pids().length > 0);
    let stored = await run("counting", "--cached");
    for (let tries = 0; tries < 100 && stored.code !== 0; tries += 1) {
      await Bun.sleep(100);
      stored = await run("counting", "--cached");
    }
    expect(stored.snapshot.results[0].status).toBe("ok");
    expect(pids()).toHaveLength(1);
  }, 180_000);

  test("a provider that never answers delays no read, and its refresh ends with the programs it started", async () => {
    if (!Bun.which("python3", { PATH: "/usr/bin:/bin" })) return;
    // The read's output closes at once: the refresh does not hold it.
    const limitMs = 5_000;
    const startedAt = performance.now();
    const read = await run("never-answers", "--cached", "--timeout", String(limitMs / 1_000));
    // A read that waited for the provider would take at least the limit.
    // The 0.5 s limit is checked below, where a slow try can be repeated.
    expect(read.ms).toBeLessThan(limitMs);
    expect(read.code).toBe(69);
    expect(read.stderr).toContain("No stored reading for codex yet.");
    await until(() => pids().length === 2);
    expect(await fastest(() => run("never-answers", "--cached"))).toBeLessThanOrEqual(READ_LIMIT_MS);
    await until(() => !pids().some(alive));
    // Limit plus grace, with 15 s of room for a loaded machine. The provider
    // itself would run for 60 s.
    expect(performance.now() - startedAt).toBeLessThan(limitMs + TREE_GRACE_MS + 15_000);
    // The failure is remembered: the next read explains it and starts nothing.
    let after = await run("never-answers", "--cached");
    for (let tries = 0; tries < 50 && after.code !== 0; tries += 1) after = await run("never-answers", "--cached");
    expect(after.snapshot.results[0]).toMatchObject({ status: "error", message: expect.stringContaining("CodexBar timed out after") });
    expect(pids()).toHaveLength(2);
  }, 180_000);

  test("stopping usagemux stops the provider's processes", async () => {
    // Regression (2026-12-29): a caller that stopped usagemux at its own
    // limit left CodexBar and its provider CLI running.
    if (!Bun.which("python3", { PATH: "/usr/bin:/bin" })) return;
    for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
      const before = pids().length;
      const child = start("never-answers", "--timeout", "30", "--fresh");
      await until(() => pids().length === before + 2);
      child.kill(signal);
      expect(await child.exited).toBe(code);
      expect(pids().filter(alive)).toEqual([]);
      // The stop is not remembered as a failure of the provider.
      expect(readdirSync(join(directory, "cache")).filter((name) => name.endsWith(".json"))).toEqual([]);
    }
  }, 180_000);

  test("a signal ignored by the caller stays ignored during a call", async () => {
    // Regression (review 2026-12-29): a handler replaced the inherited
    // ignore, so `nohup usagemux` ended with 129 at a hangup.
    for (const [command, signal] of [
      [["nohup", LAUNCHER], "SIGHUP"],
      [["/bin/sh", "-c", `trap '' INT; exec "$0" "$@"`, LAUNCHER], "SIGINT"],
    ] as const) {
      const before = pids().length;
      const child = startWith([...command], "counting", "--fresh", "--timeout", "60");
      const output = new Response(child.stdout).text();
      await until(() => pids().length === before + 1);
      child.kill(signal);
      expect([signal, await child.exited]).toEqual([signal, 0]);
      expect(JSON.parse(await output).results[0].status).toBe("ok");
    }
  }, 180_000);

  test("the default command, its fields and its exit codes are those of the last release", async () => {
    const ok = await run("valid");
    expect(ok.code).toBe(0);
    expect(Object.keys(ok.snapshot)).toEqual(["schemaVersion", "generatedAt", "results"]);
    expect(Object.keys(ok.snapshot.results[0])).toEqual(["client", "provider", "status", "source", "plan", "account",
      "windows", "credits", "subscriptionRenewsAt", "subscriptionExpiresAt", "message"]);
    expect(Object.keys(ok.snapshot.results[0].windows[0])).toEqual(["kind", "usedPercent", "remainingPercent",
      "windowMinutes", "resetsAt", "placeholder"]);
    const failed = await run("failing", "--fresh");
    expect(failed.code).toBe(0);
    expect(failed.snapshot.results[0].status).toBe("error");
    const invalid = Bun.spawnSync([LAUNCHER, "snapshot", "--client", "nobody"], { cwd: directory });
    expect(invalid.exitCode).toBe(64);
    const absent = await run("no-such-fixture");
    expect(absent.code).toBe(69);
    expect(absent.snapshot.results[0].message).toBe("CodexBar was not found on PATH.");
  }, 180_000);
});
