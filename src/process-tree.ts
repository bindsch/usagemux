import { ptr } from "bun:ffi";
import { readdirSync, readFileSync } from "node:fs";

import { openLibc } from "./flock";

/** How long a process tree gets between SIGTERM and SIGKILL. A provider CLI
 * may be saving a refreshed login when the limit passes, so it is asked to
 * stop before it is forced to. The wait ends as soon as the tree is gone. */
export const TREE_GRACE_MS = 1_000;
const POLL_MS = 25;
const MAX_LISTED = 1_024;

type ListPids = (id: number, buffer: Int32Array, bytes: number) => number;
let darwin: { proc_listchildpids: ListPids; proc_listpgrppids: ListPids } | undefined;

function darwinList(which: "proc_listchildpids" | "proc_listpgrppids", id: number): number[] {
  const signature = { args: ["int", "ptr", "int"], returns: "int" } as const;
  darwin ??= openLibc({ proc_listchildpids: signature, proc_listpgrppids: signature }).symbols as unknown as NonNullable<typeof darwin>;
  const buffer = new Int32Array(MAX_LISTED);
  const count = darwin[which](id, buffer, buffer.byteLength);
  return [...buffer.subarray(0, Math.max(0, count))].filter((pid) => pid > 0);
}

/** All processes by parent (`ppid`) or by process group (`pgrp`), from
 * /proc. The command name in `stat` may hold spaces and parentheses, so
 * fields are read after the last one. */
function linuxList(by: "ppid" | "pgrp"): Map<number, number[]> {
  const lists = new Map<number, number[]>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const [state, ppid, pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (state === "Z") continue;
      const id = Number(by === "ppid" ? ppid : pgrp);
      lists.set(id, [...(lists.get(id) ?? []), Number(name)]);
    } catch {
      // The process ended while the list was read.
    }
  }
  return lists;
}

/** The processes in one process group. */
function groupMembers(group: number): number[] {
  try {
    return process.platform === "linux"
      ? linuxList("pgrp").get(group) ?? []
      : darwinList("proc_listpgrppids", group);
  } catch {
    return [];
  }
}

/** The living descendants of `roots`, whatever process group or session they
 * moved to. CodexBar starts every provider CLI in a group of its own, so
 * signaling CodexBar's group does not reach them. */
export function descendants(...roots: number[]): number[] {
  const found = new Set<number>();
  try {
    const listed = process.platform === "linux" ? linuxList("ppid") : null;
    const queue = [...roots];
    while (queue.length > 0) {
      const pid = queue.pop()!;
      for (const child of listed === null ? darwinList("proc_listchildpids", pid) : listed.get(pid) ?? []) {
        if (!found.has(child)) {
          found.add(child);
          queue.push(child);
        }
      }
    }
  } catch {
    // No process listing on this system: the group signal still applies.
  }
  return [...found];
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone.
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Ends a process this program started (the leader of its own group) and
 * the descendants it can find: SIGTERM, a short grace, then SIGKILL. A best
 * effort: one that leaves its parent and its group while it is being stopped
 * is not found (docs/BACKEND.md). */
export async function endProcessTree(root: number): Promise<void> {
  // Listed before any signal: once a parent dies, its children no longer
  // lead back to `root`.
  const tree = new Set(descendants(root));
  let rootAlive = true;
  let groupAlive = true;
  // The system may give the id of an ended process to an unrelated one, so
  // an id seen dead is never signaled or listed again.
  const dropEnded = () => {
    rootAlive &&= alive(root);
    groupAlive &&= alive(-root);
    for (const pid of tree) if (!alive(pid)) tree.delete(pid);
  };
  signal(-root, "SIGTERM");
  for (const pid of tree) signal(pid, "SIGTERM");
  const deadline = performance.now() + TREE_GRACE_MS;
  dropEnded();
  while (performance.now() < deadline && (groupAlive || tree.size > 0)) {
    await Bun.sleep(POLL_MS);
    dropEnded();
    // A process that starts a child while it is being stopped.
    for (const child of descendants(...(rootAlive ? [root] : []), ...tree)) tree.add(child);
  }
  if (groupAlive) signal(-root, "SIGKILL");
  for (const pid of tree) signal(pid, "SIGKILL");
}

/** What is left in the group of an ended process. A living process with the
 * id itself means that the id was given to another one. */
const survivorsOf = (root: number): number[] => (alive(root) ? [] : groupMembers(root));

/** Ends what is left of a call whose first process has exited. A group's id
 * is not given to another process while the group has a member, so the group
 * is the call's own until it was seen empty (watchCall looks). That covers a
 * process that a survivor starts, also while it is being stopped. */
async function endSurvivors(root: number): Promise<void> {
  let left = survivorsOf(root);
  const deadline = performance.now() + TREE_GRACE_MS;
  const told = new Set<number>();
  while (left.length > 0 && performance.now() < deadline) {
    for (const pid of left) {
      if (!told.has(pid)) signal(pid, "SIGTERM");
      told.add(pid);
    }
    await Bun.sleep(POLL_MS);
    left = survivorsOf(root);
  }
  for (const pid of left) signal(pid, "SIGKILL");
}

const STOP_SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const;
type StopSignal = keyof typeof STOP_SIGNALS;
const running = new Set<() => Promise<void>>();
let stopping = false;
let handled: StopSignal[] | undefined;

/** The stop signals this process does not ignore. `nohup` and a shell's
 * `trap '' INT` start a program with the signal ignored, and a handler would
 * undo that. Bun does not report the disposition, and a shell launcher
 * cannot see an inherited one, so it is read with `sigaction`. The handler
 * is the first field of the struct on macOS and Linux, and SIG_IGN is 1.
 * When it cannot be read, no handler is added. */
function signalsToHandle(): StopSignal[] {
  try {
    const { sigaction } = openLibc({ sigaction: { args: ["int", "ptr", "ptr"], returns: "int" } }).symbols;
    return (Object.keys(STOP_SIGNALS) as StopSignal[]).filter((name) => {
      const current = new BigUint64Array(32); // larger than any platform's struct
      return sigaction(STOP_SIGNALS[name], null, ptr(current)) === 0 && current[0] !== 1n;
    });
  } catch {
    return [];
  }
}

function stopOnSignal(name: NodeJS.Signals): void {
  if (stopping) return;
  stopping = true;
  void Promise.all([...running].map((end) => end())).finally(() => {
    process.exit(128 + STOP_SIGNALS[name as StopSignal]);
    stopping = false; // reached only when a test replaces process.exit
  });
}

/** Never resolves once a stop signal has arrived, since the process is about
 * to exit. A call must not start a provider then, and the end of a stopped
 * provider must not be stored as that provider's failure. */
export function haltIfStopping(): Promise<void> {
  return stopping ? new Promise(() => {}) : Promise.resolve();
}

export interface WatchedCall {
  /** Ends what is still running of the call. */
  end(): Promise<void>;
  release(): void;
}

/** While a CodexBar call runs, a signal that stops usagemux ends the call's
 * processes too. CodexBar runs in its own process group, so without this a
 * caller that stopped usagemux left CodexBar and its provider CLIs running,
 * and the next caller started more. Once the first process has exited, only
 * what is left of its group is watched, and nothing when it is empty. */
export function watchCall(root: number, exited: Promise<unknown>): WatchedCall {
  let first = true;
  let ours = true;
  let ending = false;
  let look: ReturnType<typeof setInterval> | undefined;
  const end = async () => {
    // From here the call stays registered until its owner releases it, so a
    // second stop signal cannot cut the clean-up short.
    ending = true;
    if (first) await endProcessTree(root);
    else if (ours) await endSurvivors(root);
  };
  // Read before the first handler replaces the inherited disposition.
  handled ??= signalsToHandle();
  if (running.size === 0) for (const name of handled) process.on(name, stopOnSignal);
  running.add(end);
  const release = () => {
    clearInterval(look);
    if (running.delete(end) && running.size === 0 && !stopping) for (const name of handled!) process.off(name, stopOnSignal);
  };
  void exited.then(() => {
    first = false;
    const check = () => {
      if (ending || survivorsOf(root).length > 0) return;
      ours = false;
      release();
    };
    check();
    if (ours && running.has(end)) look = setInterval(check, POLL_MS * 4);
  });
  return { end, release };
}
