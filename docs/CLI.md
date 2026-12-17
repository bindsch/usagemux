---
read_when:
  - Calling usagemux from a shell or checking parser behavior.
---

# CLI reference

## Syntax

```text
usagemux snapshot [--client <client> ... | --all]
                  [--format json|text] [--timeout <seconds>] [--fresh]
usagemux --help
usagemux -h
usagemux snapshot --help
usagemux snapshot -h
usagemux --version
usagemux -v
```

Help and version accept only these standalone forms. For example,
`snapshot --client codex --help` and `snapshot --version` are usage errors.
No command, an unknown command, an unknown client, or an unknown option is
also a usage error.

## Selection and options

| Option | Meaning |
| --- | --- |
| `--client <client>` | Select one client; repeat for more. Mutually exclusive with `--all`. |
| `--all` | Select every client in the [provider table](PROVIDERS.md#client-mapping), the same as the default selection. |
| `--format text\|json` | Select output; default `text`. |
| `--timeout <seconds>` | Override every client's timeout; greater than 0 and at most 300. Fractional seconds are accepted. |
| `--fresh` | Take a new reading instead of reusing a [cached](#shared-readings) one. The new reading is still written to the cache. |

With neither selection option, every supported client, including `agy`, is selected.
Explicit clients are deduplicated in first-occurrence order. Default and
`--all` results follow the provider table's order.

Value options accept either `--option value` or `--option=value`.
Repeated format and timeout options use the last value, but every occurrence
must be valid. Repeating `--all` has no further effect.
Options can appear in any order after `snapshot`.

```sh
usagemux snapshot --client=codex --client claude --format=json --timeout=2.5
usagemux snapshot --client agy --timeout 90
usagemux snapshot --all --timeout 90
```

Without `--timeout`, defaults are 10 seconds generally, 60 for `claude`, and
90 for `agy`. The single implementation table is `CLIENT_TIMEOUT_MS` in
`src/clients.ts`. `--all` uses these same defaults. An explicit `--timeout`
replaces every client's default, including when it is shorter.
The timer applies to each provider, not the whole command. Providers run in
parallel, so collection waits for the slowest provider, plus preparation and
cleanup; see [execution limits](BACKEND.md#execution-and-limits).

## Shared readings

Separate `usagemux` processes share readings. Each client's reading is kept
for `USAGEMUX_CACHE_TTL` seconds, default 60, at most 86400; `0` turns the
cache off, and an invalid value keeps the default. A failed reading (an
error, or CodexBar failing to run) is kept for at most 15 seconds from when
its fetch ended, and only callers whose timeout is within a quarter of a
second of the time that fetch was given, either way, reuse it. A retry with a
`--timeout` more than a quarter second longer or shorter fetches again, since
the failed reading's timeout advice was written for the timeout it had. A
failure from a fetch that a wait for another process cut short by more than
a quarter second is not shared at all.
When CodexBar is not found at all, nothing is cached. A failed reading may
carry CodexBar's error output, so the next usagemux process that writes a reading deletes it after its
15 seconds instead of keeping it with the successful readings.

While one process fetches a client, other processes asking for the same
client wait for its reading instead of starting their own fetch. A waiter
that takes over the fetch runs it with only the time it has left, and a
waiter whose timeout passes first gets a timeout error for that client and
starts no fetch, so no fetch runs longer than the caller's timeout. Stopping
a timed-out CodexBar process can add about a quarter of a second, and up to
2 seconds more when a descendant keeps its output open (see the cleanup cap
in [BACKEND.md](BACKEND.md)). The fetch
is guarded by a kernel lock (`flock`) on a lock file, which the kernel
releases when the holder exits or dies: a crashed process blocks nobody, and
a live holder is never taken over. When the cache directory cannot be
used, the call fetches without the cache. When only the lock cannot be taken
(an unreadable lock file, something other than a file at the lock path, a
system without `flock`), a fresh cached reading is still used; otherwise the
call fetches at once, without waiting or writing.

`--fresh` skips readings whose fetch started before the `usagemux` process
did, so a fetch already under way (perhaps for the previous account) does not
count.

Switching accounts inside a harness (a new `claude` login, a different
Keychain item) changes nothing the key sees, so callers may get the previous
account's reading for up to the TTL. Use `--fresh` right after a switch, or
`USAGEMUX_CACHE_TTL=0` to turn the cache off. `--fresh` callers that start
before a fetch begins share it (unless the TTL is shorter than the fetch),
and its reading is written to the cache for later callers.

The cache lives in `USAGEMUX_CACHE_DIR` when it is an absolute path, or by default
`~/Library/Caches/usagemux` on macOS and `${XDG_CACHE_HOME:-~/.cache}/usagemux`
elsewhere (a relative `XDG_CACHE_HOME` is ignored). The directory is created with mode 0700. A directory or entry
owned by another user or writable by others is not used. Entries are keyed by
client, the resolved CodexBar path, and a hash of the environment variables
that select an account or the provider CLIs CodexBar finds (`HOME`, `PATH`, names ending in `_HOME` or `_CONFIG_DIR`,
names containing `TOKEN`, `API_KEY`, `SECRET` or `CREDENTIAL`, names ending in `_PROFILE`, `_ACCOUNT`, `_ORG_ID`, `_ORGANIZATION`, `_PROJECT_ID`, `_PROJECT`, `_BASE_URL`, `_API_BASE`, `_ENDPOINT`, `_REGION`, `_HOST`, `_URL`, `_SETTINGS_PATH` or `_DATA_DIR`, names containing `COOKIE`, the name `CLINE_DIR`, and names starting with `CLAUDE_CODE_USE_` or `CODEXBAR_`). Other variables do
not split the cache, so callers in different sessions share a reading.
Variable values are hashed, never stored. Entries, temporary files and lock files
untouched for a day are removed (at most once per process, after a write),
so rotating credentials do not grow the directory without bound.

## Output

Provider calls run concurrently. A single output is emitted after collection
finishes; output is not streamed as each provider finishes.
Use [JSON](PROTOCOL.md) for machine consumers. Text is a display format.

Example text:

```text
codex: ok (plus, user@example.com)
  primary: 60% remaining; resets 2026-08-04T10:00:00.000Z
  credits: 17.5 USD remaining
  subscription renews: 2026-09-03T10:00:00.000Z
```

Each result starts with client and status. Non-null plan and account follow
in parentheses. A non-`ok` result then shows its message, if nonempty.
An `ok` result shows each window's kind, remaining percentage, and reset,
then credits and subscription renewal/expiry dates when present.

Numbers are rounded to at most two decimal places; trailing zeros are omitted.
Unknown window values appear as `unknown remaining` and `reset unknown`.
A placeholder window (upstream `isSyntheticPlaceholder`) is kept with both
percentages null, so it prints `unknown remaining`; its window length and
reset time pass through when upstream reports them. The JSON `placeholder`
field distinguishes it from a window with unknown measurements. See the
[provider guide](PROVIDERS.md#placeholder-windows).
An `ok` result with no windows, credits, or subscription dates shows
`No usage windows reported.`

Text omits schema version, generation time, provider, source, used percentage,
and window duration. Provider-controlled display strings escape C0
(U+0000–U+001F), DEL (U+007F), and C1 (U+0080–U+009F) as literal `\xNN`
sequences. See the protocol for JSON escaping.

## Exit behavior

| Code | Meaning |
| --- | --- |
| 0 | Help/version succeeded, or snapshot collection completed and the condition for 69 below did not apply. Every applicable provider can return `error` and still yield zero. A selection of only provider-agnostic clients also yields zero. |
| 1 | An unexpected internal error was caught by the CLI; it writes a plain-text diagnostic to stderr. |
| 64 | Invalid command-line usage; stdout is empty and stderr is plain text, even when `--format json` was requested. |
| 69 | A completed snapshot has at least one applicable client and all applicable clients are `unavailable`. The requested output is still emitted, and each `unavailable` client's message is also written to stderr, one line per client, so a caller that keeps only stderr sees the reason. The launcher also uses 69 when no trusted Bun is found; that failure has plain-text stderr and no JSON envelope. |

Launcher or runtime failures before the CLI starts can have other exit codes
and no envelope. The JSON guarantee applies only to completed snapshot
collection. Consumers must handle empty stdout and parse result statuses;
see the [consumer example](PROTOCOL.md#consumer-example).
