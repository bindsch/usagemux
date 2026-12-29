---
read_when:
  - Calling usagemux from a shell or checking parser behavior.
---

# CLI reference

## Syntax

```text
usagemux snapshot [--client <client> ... | --all]
                  [--format json|text] [--timeout <seconds>]
                  [--fresh | --cached]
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
| `--cached` | Answer at once from the last stored reading, whatever its age. See [stored reads](#stored-reads). Mutually exclusive with `--fresh`. |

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

## Stored reads

`usagemux snapshot --cached` never waits for a provider and does not use the
network. It is the form to use before starting another program. It prints
the last successful reading of each client, or the last failure when there
is no successful one from the past day. Exit codes and output are those of
`snapshot`, with one more field per result, `fetchedAt`: when that reading
was taken, or null when there is none. Text output shows it as `read at:`.

- A client without a stored reading is `unavailable` with the message
  `No stored reading for <client> yet.`
- A window whose `resetsAt` has passed since the reading has null
  percentages: the old level says nothing about the quota left now.
- A cache folder that cannot be used is named in the message.
- With `USAGEMUX_CACHE_TTL=0` there are no stored readings.

When a client's reading is due, the call also starts one `usagemux snapshot`
for it in the background and does not wait for it. A reading is due once it
is 10 minutes old (or older than `USAGEMUX_CACHE_TTL`, when that is longer).
A refresh can start a full provider CLI, so it is not taken more often. After
a failure, the next attempt is due after 10 minutes, then 20, 40, and at most
60 minutes; a success resets this.
At most one refresh per client runs, however many callers read at once. It
ends by itself after 120 seconds, or after `--timeout` seconds when that is
given, together with the processes CodexBar started. No program stays
running and nothing is scheduled: without callers, nothing is refreshed.

The read that finds an old reading still prints that reading; the new one is
there for later reads. After a quiet period the first answer can therefore be
hours old. Show such a reading with its age, and never refuse or delay
anything because of it. codemux and cmx act only on readings of at most
10 minutes, so an older one never stops a run.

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
When CodexBar is not found at all, nothing is cached. After its 15 seconds a
failed reading stays on disk for stored reads, with the last successful
reading, until it is replaced, or until a write finds it more than a day old. CodexBar's error text is
not stored: only the caller whose fetch failed sees it. Everyone who reuses
that failure sees the status and a fixed message that names the command which
shows the text. Timeouts and Kimi's aged-out token keep their explanation,
which usagemux writes itself.

While one process fetches a client, other processes asking for the same
client wait for its reading instead of starting their own fetch. A waiter
that takes over the fetch runs it with only the time it has left, and a
waiter whose timeout passes first gets a timeout error for that client and
starts no fetch, so no fetch runs longer than the caller's timeout. Stopping
a timed-out CodexBar process can add up to 1 second, and up to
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
that can select that client's account or endpoint: every home, credential,
endpoint, organization, project, and region variable, except those of other
providers and those of the calling session (`src/cache-key.ts`). Other
variables do not split the cache. Callers in different sessions therefore
share a reading, although their `PATH` and session tokens differ. The
trade-off of leaving out `PATH`: when two sessions find different CLIs for one
provider, or one finds none, both get the reading of whichever fetched last.
`--fresh` does not change this for certain: it shares a fetch that another
`--fresh` caller began after this one started. `USAGEMUX_CACHE_TTL=0` always
fetches with the caller's own `PATH`.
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
