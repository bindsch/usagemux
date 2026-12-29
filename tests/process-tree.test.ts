import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { TREE_GRACE_MS, descendants, endProcessTree, watchCall } from "../src/process-tree";

const started: number[] = [];
afterEach(() => {
  for (const pid of started.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
});
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** A parent whose child leads a process group of its own (`set -m`), as
 * CodexBar's children do. The child prints its pid once it runs. */
async function startTree(childCommand: string): Promise<{ root: number; child: number; ended: Promise<number> }> {
  const parent = Bun.spawn(["/bin/bash", "-c", `set -m; /bin/bash -c '${childCommand}' & wait`], {
    stdout: "pipe", stderr: "ignore", detached: true,
  });
  const reader = parent.stdout.getReader();
  const child = Number(new TextDecoder().decode((await reader.read()).value));
  reader.releaseLock();
  started.push(parent.pid, child);
  return { root: parent.pid, child, ended: parent.exited };
}

describe.skipIf(process.platform === "win32")("process tree", () => {
  test("a child in its own process group is found and ended", async () => {
    // Regression (2026-12-29): the limit signaled only CodexBar's group.
    const { root, child, ended } = await startTree("echo $$; exec /bin/sleep 60");
    expect(descendants(root)).toContain(child);
    const before = performance.now();
    await endProcessTree(root);
    await ended;
    await Bun.sleep(50);
    expect([alive(root), alive(child)]).toEqual([false, false]);
    // The grace ends when the tree does.
    expect(performance.now() - before).toBeLessThan(TREE_GRACE_MS);
  });

  test("a child that ignores SIGTERM is killed after the grace", async () => {
    const { root, child } = await startTree(`trap "" TERM; echo $$; while :; do /bin/sleep 0.1; done`);
    await endProcessTree(root);
    await Bun.sleep(50);
    expect(alive(child)).toBe(false);
  });

  test("a process that ended during the grace is not signaled again", async () => {
    // Its id may belong to another process by then (review 2026-12-29).
    const { root, child, ended } = await startTree(`trap "" TERM; echo $$; while :; do /bin/sleep 0.1; done`);
    const sent: { pid: number; name: unknown }[] = [];
    const real = process.kill.bind(process);
    const kill = spyOn(process, "kill").mockImplementation(((pid: number, name: unknown) => {
      sent.push({ pid, name });
      return real(pid, name as NodeJS.Signals);
    }) as never);
    try {
      await endProcessTree(root);
    } finally {
      kill.mockRestore();
    }
    await ended;
    // The parent ended at SIGTERM; the child had to be killed.
    expect(sent.filter(({ name }) => name === "SIGKILL").map(({ pid }) => pid)).toContain(child);
    expect(sent.filter(({ pid, name }) => Math.abs(pid) === root && name === "SIGKILL")).toEqual([]);
  });

  test("a provider call made after a stop signal starts nothing", async () => {
    const directory = mkdtempSync(join(tmpdir(), "usagemux-stopping-"));
    const counter = join(directory, "launches");
    const source = (name: string) => JSON.stringify(resolve(import.meta.dir, "..", "src", name));
    try {
      const stopped = Bun.spawn([process.execPath, "-e", `
        const { watchCall } = require(${source("process-tree.ts")});
        const { runCodexBar } = require(${source("backend.ts")});
        const child = Bun.spawn(["/bin/bash", "-c", "trap '' TERM; echo ready; while :; do /bin/sleep 0.1; done"], { detached: true, stdout: "pipe" });
        await child.stdout.getReader().read();
        watchCall(child.pid, child.exited);
        process.kill(process.pid, "SIGTERM");
        await Bun.sleep(100);
        await runCodexBar(${JSON.stringify(resolve(import.meta.dir, "fixtures", "counting", "codexbar"))}, "codex", 5000);
      `], { cwd: directory, env: { ...process.env, USAGEMUX_TEST_COUNTER: counter }, stdout: "ignore", stderr: "ignore" });
      expect(await stopped.exited).toBe(143);
      expect(existsSync(counter)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("an answer that a provider gives while it is being stopped is not returned", async () => {
    // Regression (review 2026-12-29): it reached the cache and was stored as
    // that provider's failure.
    const directory = mkdtempSync(join(tmpdir(), "usagemux-late-answer-"));
    const provider = resolve(import.meta.dir, "fixtures", "answers-when-stopped", "codexbar");
    const ready = join(directory, "ready");
    const returned = join(directory, "returned");
    try {
      const stopped = Bun.spawn([process.execPath, "-e", `
        const { runCodexBar } = require(${JSON.stringify(resolve(import.meta.dir, "..", "src", "backend.ts"))});
        const { existsSync, writeFileSync } = require("node:fs");
        void runCodexBar(${JSON.stringify(provider)}, "codex", 20000).then((value) => writeFileSync(${JSON.stringify(returned)}, JSON.stringify(value)), () => process.exit(3));
        while (!existsSync(${JSON.stringify(ready)})) await Bun.sleep(10);
        process.kill(process.pid, "SIGTERM");
      `], { cwd: directory, env: { ...process.env, USAGEMUX_TEST_COUNTER: ready }, stdout: "ignore", stderr: "ignore" });
      expect(await stopped.exited).toBe(143);
      expect(existsSync(returned)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a signal ends every running call, then the process with the usual code", async () => {
    const first = await startTree("echo $$; exec /bin/sleep 60");
    const second = await startTree("echo $$; exec /bin/sleep 60");
    const listeners = process.listenerCount("SIGTERM");
    const calls = [first, second].map(({ root, ended }) => watchCall(root, ended));
    expect(process.listenerCount("SIGTERM")).toBe(listeners + 1);
    let code: unknown;
    const exited = new Promise<void>((done) => {
      const exit = spyOn(process, "exit").mockImplementation(((value: unknown) => {
        code = value;
        exit.mockRestore();
        done();
      }) as never);
    });
    process.emit("SIGTERM", "SIGTERM");
    await exited;
    await Bun.sleep(50);
    expect(code).toBe(143);
    expect([first.child, second.child].map(alive)).toEqual([false, false]);
    for (const call of calls) call.release();
    expect(process.listenerCount("SIGTERM")).toBe(listeners);
  });

  test("once the first process has exited, its id is not signaled, and its survivors are ended", async () => {
    // Regression (review 2026-12-29): its id stayed registered until the
    // output was drained, and may belong to another process by then.
    const parent = Bun.spawn(["/bin/bash", "-c", "/bin/sleep 60 >/dev/null 2>&1 & echo $!"], { stdout: "pipe", detached: true });
    const listeners = process.listenerCount("SIGTERM");
    const call = watchCall(parent.pid, parent.exited);
    const survivor = Number(await new Response(parent.stdout).text());
    started.push(survivor);
    await parent.exited;
    await Bun.sleep(0);
    expect(process.listenerCount("SIGTERM")).toBe(listeners + 1);
    const sent: number[] = [];
    const real = process.kill.bind(process);
    const kill = spyOn(process, "kill").mockImplementation(((pid: number, name: unknown) => {
      if (name !== 0) sent.push(Math.abs(pid));
      return real(pid, name as NodeJS.Signals);
    }) as never);
    try {
      await call.end();
    } finally {
      kill.mockRestore();
      call.release();
    }
    expect(sent).toContain(survivor);
    expect(sent).not.toContain(parent.pid);
    expect(alive(survivor)).toBe(false);
  });

  test("a process that a survivor starts while it is being stopped is ended too", async () => {
    // Regression (review 2026-12-29): only the survivors known at the exit
    // were signaled, so this one outlived the timeout.
    const inner = 'trap "/bin/sleep 60 >/dev/null 2>&1 & echo \\$!; exit 0" TERM; echo ready; while :; do /bin/sleep 0.05; done';
    const parent = Bun.spawn(["/bin/bash", "-c", `/bin/bash -c '${inner}' & exit 0`], { stdout: "pipe", stderr: "ignore", detached: true });
    const reader = parent.stdout.getReader();
    const text = async () => new TextDecoder().decode((await reader.read()).value);
    const call = watchCall(parent.pid, parent.exited);
    expect(await text()).toBe("ready\n");
    await parent.exited;
    await Bun.sleep(0);
    const ended = call.end();
    const late = Number(await text());
    started.push(late);
    expect(late).toBeGreaterThan(0);
    await ended;
    call.release();
    await Bun.sleep(50);
    expect(alive(late)).toBe(false);
  });

  test("a process that a survivor left behind before the end is ended too", async () => {
    // Regression (review 2026-12-29): no survivor known at the exit was left
    // in the group, so its child was taken for someone else's.
    const parent = Bun.spawn(["/bin/bash", "-c", "(/bin/sleep 0.2; /bin/sleep 60 >/dev/null 2>&1 & echo $!) & exit 0"], { stdout: "pipe", stderr: "ignore", detached: true });
    const call = watchCall(parent.pid, parent.exited);
    const left = Number(await new Response(parent.stdout).text());
    started.push(left);
    await Bun.sleep(300);
    expect(alive(left)).toBe(true);
    await call.end();
    call.release();
    await Bun.sleep(50);
    expect(alive(left)).toBe(false);
  });

  test("a second stop signal does not cut the clean-up short", async () => {
    // Regression (review 2026-12-29): the handlers went away once the first
    // process had exited, while its child was still in the grace period.
    const child = Bun.spawn([process.execPath, "-e", `
      const { watchCall } = require(${JSON.stringify(resolve(import.meta.dir, "..", "src", "process-tree.ts"))});
      const parent = Bun.spawn(["/bin/bash", "-c", "set -m; /bin/bash -c 'trap \\"\\" TERM; echo \\$\\$; while :; do /bin/sleep 0.05; done' & wait"], { stdout: "pipe", detached: true });
      const pid = new TextDecoder().decode((await parent.stdout.getReader().read()).value).trim();
      watchCall(parent.pid, parent.exited);
      console.log(pid);
      setInterval(() => {}, 1000);
    `], { stdout: "pipe", stderr: "ignore" });
    const stubborn = Number(new TextDecoder().decode((await child.stdout.getReader().read()).value));
    started.push(child.pid, stubborn);
    expect(stubborn).toBeGreaterThan(0);
    child.kill("SIGTERM");
    await Bun.sleep(300);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(143);
    await Bun.sleep(50);
    expect(alive(stubborn)).toBe(false);
  });

  test("a call that left nothing behind is unregistered when it exits", async () => {
    const listeners = process.listenerCount("SIGTERM");
    const parent = Bun.spawn(["/bin/sh", "-c", ":"], { detached: true });
    watchCall(parent.pid, parent.exited);
    await parent.exited;
    await Bun.sleep(0);
    expect(process.listenerCount("SIGTERM")).toBe(listeners);
  });
});
