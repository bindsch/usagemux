import { dlopen, read, type Pointer } from "bun:ffi";

const LOCK_EX = 2;
const LOCK_NB = 4;
const WOULD_BLOCK = process.platform === "darwin" ? 35 : 11;
const INTERRUPTED = 4;

/** glibc names its C library libc.so.6; musl (Alpine) answers "libc.so". */
export const LINUX_LIBC_NAMES = ["libc.so.6", "libc.so"] as const;

/** The first library `open` loads, in order; the last error when none does. */
export function firstLoadable<A, T>(names: readonly string[], open: (name: string, argument: A) => T, argument: A): T {
  let failure: unknown = new Error("no library names given");
  for (const name of names) {
    try {
      return open(name, argument);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

/** Opens the system's C library. */
export function openLibc<T extends Parameters<typeof dlopen>[1]>(symbols: T): ReturnType<typeof dlopen<T>> {
  return process.platform === "darwin"
    ? dlopen("/usr/lib/libSystem.B.dylib", symbols)
    : firstLoadable(LINUX_LIBC_NAMES, dlopen<T>, symbols);
}

let native: ReturnType<typeof loadNative> | undefined;

function loadNative() {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("file locks need macOS or Linux flock");
  }
  const symbols = {
    flock: { args: ["int", "int"], returns: "int" },
    [process.platform === "darwin" ? "__error" : "__errno_location"]: { args: [], returns: "ptr" },
  } as const;
  return openLibc(symbols);
}

/** One non-blocking attempt at an exclusive flock on `descriptor`: true
 * when this descriptor now holds the lock, false when another open file
 * holds it. Any other failure throws. The kernel drops the lock when the
 * descriptor closes or its process dies, so no lock is ever left behind
 * and a live holder's lock can never be taken over. */
export function tryExclusiveFlock(descriptor: number): boolean {
  const api = (native ??= loadNative());
  if (api.symbols.flock(descriptor, LOCK_EX | LOCK_NB) === 0) {
    return true;
  }
  const errnoAt = api.symbols[process.platform === "darwin" ? "__error" : "__errno_location"]!;
  let errno = read.i32(errnoAt() as Pointer);
  if (errno !== WOULD_BLOCK && errno !== INTERRUPTED) {
    // errno is read in a second FFI call, and the runtime may have reset
    // it in between: one more attempt settles a real contention result
    // before a failure turns the cache off for this call.
    if (api.symbols.flock(descriptor, LOCK_EX | LOCK_NB) === 0) return true;
    errno = read.i32(errnoAt() as Pointer);
    if (errno !== WOULD_BLOCK && errno !== INTERRUPTED) {
      throw new Error(`flock failed (errno ${errno})`);
    }
  }
  return false;
}
