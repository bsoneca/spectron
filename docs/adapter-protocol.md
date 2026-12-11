# The adapter protocol, `spectron-adapter/1`

`spectron replay` checks code against a specification without knowing the language the code is written in. The tool owns the model, the enumeration of commands, the decisions about
the code's outside calls, the comparison and the verdict. The code under test sits behind an **adapter**: a process that speaks this protocol and does three things for the tool:
it runs one command at a time against the code, it says what the code did (its reply, its outside calls, the world it now holds), and it takes and restores snapshots of the code's
state.

This document is the whole contract. [schema/adapter.cue](../schema/adapter.cue) states every message as CUE definitions, and
[docs/transcripts](transcripts) holds two real exchanges, one line per message, which `run.sh` regenerates and vets against the schema.

## Transport

- The adapter and the tool exchange **JSON lines** over the adapter's standard input and output: one JSON object per line, UTF-8, `\n` ends a line.
- The tool writes **requests** to the adapter's stdin and reads **replies** from its stdout. The adapter's **stdout carries protocol lines only**; a line that is not JSON is an error of the
  run. Everything an adapter, or the code under test, wants to print goes to stderr. The tool keeps the last lines of the adapter's stderr and shows them when the adapter fails.
- The protocol is strictly request and reply: the tool sends one request and waits for its reply before it sends the next. Replies come in the order of the requests, one for each.
- Every request is `{"id": n, "op": "<name>", ...}` and every reply is `{"id": n, ...}` with the id of its request. An adapter that answers another id breaks the session.
- A request that fails is answered `{"id": n, "error": {"kind": "<kind>", "message": "<text>"}}`. Kinds in use are `bad-request` (the request is not one the adapter understands) and
  `unsupported` (the op is reserved or needs a capability the adapter does not declare). Any error reply ends the run with exit status 2, naming the step, the op and the message.
- Integers are exact: every number in a message is an integer in the range of a double's exact integers (±2^53 − 1), or a boolean where a value is allowed. There are no fractions and no strings
  in a field's value. An absent value (`int?`, `bool?`) is **left out** of `fields` and `payload`, never written as `null`.

## The two ways to connect

- `spectron replay ... --adapter-cmd "<command>"`: the tool starts the adapter. The command is split into words the way a shell does (quotes group, a backslash takes the next character), and is
  **not** run through a shell. The adapter is a child of the tool.
- `spectron replay ... --adapter-parent`: the **role flip**. The process that started the tool is the adapter, and the protocol runs on the tool's own stdin and stdout; the report goes to `--out`.
  A service's own test process uses this: it starts `spectron`, serves the protocol over the child's pipes with the code under test in the same process, and reads the report afterwards.
  The JVM's `SpectronSuite` does exactly that.

## Time

A request has a limit: `--adapter-timeout <ms>` (10000 by default). An adapter that does not answer in that time is ended (killed), and the run is exit 2 naming the request
(`did not answer steps within 10000 ms`). An adapter that exits or closes its stdout in the middle of a request is exit 2 with the adapter's exit status and the last lines it wrote to stderr.
The tool never leaves the adapter it started running: on every end of a run, an error included, it is ended, and it is waited for.

## Messages

### `hello`: the handshake

```
> {"id":1,"op":"hello","protocol":"spectron-adapter/1","tool":"0.4.0","program":"<sha-256 of the program JSON>"}
< {"id":1,"protocol":"spectron-adapter/1","implementation":"<name and version>","adapters":{"<name>":{"capabilities":[...],"mutants":[...]}}}
```

The reply names the protocol the adapter speaks. The **major version** must be the tool's (`/1`); another one, or a protocol that is not `spectron-adapter/<n>`, ends the run with exit 2
at the handshake. `adapters` maps each adapter name the process serves to its **capabilities** and to the **code mutants** it can switch on (for `gaps`; a name list, possibly empty).
The tool asks for the adapter named by `--adapter` (a name `base~flag` asks for `base` with the mutant `flag`); a process that does not serve that name is exit 2, naming the names it serves.
The reply may carry `program` (an echo of the one the tool sent) and `sources` for an adapter (the files of its code, a name list); the tool ignores what it does not use.

### Capabilities

An adapter declares what it can do; a row is run only when the adapter declares what the row needs. A row the adapter cannot serve is reported
`error: <mode> rows are not supported by this adapter (it does not declare <capability>)` with **exit 2**, never a pass; `--skip-unsupported` reports it `skipped: ...` with exit 0 instead.

| capability | meaning | needed by |
| --- | --- | --- |
| `snapshot` | `reset`, and `from`/`keep` on a step: the code's state can be saved and restored | `seq`, `fault`, `inter` |
| `points` | an item's `points` is honoured: the code's outside calls are reported (`record`) and the k-th can be failed (`{fail:k}`) | `fault`, `inter` |
| `fault` | a failed outside call surfaces in the code as the failure of that call, and the code's reply says what happened | `fault` |
| `pause` | the code can be stopped at an outside call and resumed (interleavings) | `inter` |
| `fingerprint` | the code's own state, as a text, can be asked for: it keeps two states apart that look alike from outside | optional |
| `batch` | an adapter that serves `steps` with several items | optional; an adapter without it is sent one item at a time |
| `variants` | the `variants` op: the real inputs behind one command | optional |
| `decide` | reserved | |

An adapter without `fingerprint` is run with the world as its only state, and the report says what that hides. An adapter without `variants` is run with each command alone.
`inter` rows (interleavings) need `pause`; this version of the tool runs them on the JVM only, so a row of mode `inter` through an adapter is always reported not run (exit 2), with or without `pause`.

### `open`

```
> {"id":2,"op":"open","adapter":"<name>","mutant":"<flag>"}      (mutant only when asked for)
< {"id":2,"ok":true}
```

Selects the adapter of the session, and the code mutant if any. The adapter builds a fresh instance of the code under test.

### `reset`

```
> {"id":3,"op":"reset"}
< {"id":3,"snap":1,"fingerprint":"<text>","observe":{...}}
```

Puts the code in its initial state (an empty world: no rows, no outbox, the clock at the program's start) and returns the **handle** of that state, its fingerprint, and what is observed.
A snapshot **handle** is an integer the adapter chooses and keeps until it is released. `fingerprint` is the empty text when the adapter has none.

### `observe`

```
> {"id":4,"op":"observe"}
< {"id":4,"observe":{"rows":{"order/1":{"state":"pending","fields":{"id":1}}},"outbox":[{"ref":"order/1","effect":"send_code","payload":{"request":1}}]}}
```

The world the code holds: every row by its name `<machine>/<key>`, with its state and its fields, and the outbox (the effects the code has asked the outside to carry out, in the order it asked).
The tool compares it with the specification's world, field by field; what `check.cue` excludes is not compared, and the tool says so in the report. The tool asks `observe` once, right after
`reset`, and requires it to equal what `reset` reported: a code that answers differently to the same question is not deterministic, and that is exit 2.

### `variants`

```
> {"id":5,"op":"variants","cmds":[<command>, ...]}
< {"id":5,"variants":[["", "late"], [""], ...]}
```

For each command, the names of the real inputs the code can be given for it (a command that sends an outside event to a service may be a request with a body that is well-formed in more than one way). One list per
command, in order; `""` is the command with no further input. The tool tries each variant as a command of its own and names the variant in the report (`[input: late]`).

### `steps`: the work

```
> {"id":6,"op":"steps","items":[<item>, ...],"release":[<handle>, ...]}
< {"id":6,"results":[<result>, ...]}
```

An **item** says: from this state, give the code this command, and tell me this much.

| field | meaning |
| --- | --- |
| `from` | a snapshot handle: restore the code to it before the command; or `"current"`: the state the previous item of this request left |
| `cmd` | the command: `{"create":{"machine","key","input","state"?}}`, `{"send":{"machine","key","event","payload"}}`, `{"env":{"machine","key","event"}}` or `{"advance":<instant>}` |
| `variant` | the variant of `variants`, `""` when none |
| `now` | the instant of the specification's clock when the command is given: the code's clock reads it |
| `points` | `"none"`: run it. `"record"`: run it and report the outside calls it makes, in order. `{"fail":k}`: the k-th outside call (counting from 1) fails **before it reaches the outside** |
| `observe` | `false` when the world is not wanted after the command (absent: it is) |
| `fingerprint` | `true` when the code's fingerprint after the command is wanted |
| `keep` | `true` when the state after the command is to be kept: its handle comes back as `snap` |

A `create` command makes an instance of a machine (`input` are its starting fields, `state` a start state other than the initial one); `send` is an event from outside the system, `env` an event from the environment (a timer, a
callback, a message that arrives), and `advance` moves the clock to an instant.

A **result** is, in the order of the items, one object:

| field | meaning |
| --- | --- |
| `reply` | what the code answered: `{"kind":"applied"}` the command took effect; `{"kind":"refused","why":...}` the code declined it and changed nothing; `{"kind":"aborted","why":...}` the code gave the command up (a declared give-up); `{"kind":"crashed","why":...}` the code failed |
| `calls` | the outside calls it made, in order, `[{"label":"Port.method"}]`: present when the item asked for `points` |
| `injected` | the label of the call that was made to fail, when the item had `{fail:k}` |
| `observe` | the world after the command: present unless the item said `"observe":false` |
| `fingerprint` | present when asked for |
| `snap` | the handle of the kept state, when the item said `keep` |

Rules for an adapter:

- Items are run **in order**, and an item sees the state the one before it left when its `from` is `"current"`. A request is one atomic batch for the adapter: it answers once all the items have run.
- The outside calls of the code are the code's own: an adapter reports them by their **label** (`Port.method`) as the code reaches each. `{fail:k}` makes the k-th reach fail by the code's own means (an exception
  of the port) at the moment of the call, before the call has its effect. A code that makes fewer calls than the dry run (`record`) reported is a nondeterministic code, and the tool says so (exit 2).
- A command is run **whole**: after `refused` the state is the one before; after `crashed` it is whatever the code left, and the observation shows it.
- `release` (optional, on a `steps`) lists handles the tool will not use again; the adapter drops them. It takes effect after the items have run.
- The reply to `steps` has exactly as many results as there are items.

The tool batches: it sends the commands of a window of its search in one `steps` (up to 192 items) so that the pipe is crossed once for many commands.
It sends the next window before it has judged the results of the last, and always has **one request** outstanding.

### `release`

```
> {"id":7,"op":"release","snaps":[2,3]}
< {"id":7,"ok":true}
```

Drops snapshot handles that are no longer needed. The adapter's memory is bounded by the handles the tool still holds.

### `bye`

```
> {"id":8,"op":"bye"}
< {"id":8,"ok":true}
```

Ends the session. The adapter replies and exits. An adapter that does not end within two seconds is ended by the tool, which says so as a warning; the verdict stands.

### Reserved: `start`, `resume`, `abort`, `decide`

The ops of interleaved rows and of decisions about outside calls are reserved for a later version. This version of the tool does not send them, and an adapter answers any of them with an error of kind `unsupported`.

## What the tool decides, and what the adapter does

| the tool | the adapter |
| --- | --- |
| the specification's world and its kernel | runs the code, nothing else |
| which commands are tried, from which state, and in which order | tells what the code did |
| the shortest sequence to a difference | takes and restores snapshots |
| which outside call fails, and when | fails it when told |
| what the world must be after a failure (`unchanged`, `retryable`), and the retry | |
| the comparison, the report and the verdict (exit 0 conforms, 1 differs, 2 not decided) | |

Exit status 2 is the tool's: the adapter broke the protocol, died, hung, was not deterministic, or does not support the row. It is never a pass.

## Writing an adapter

1. Read lines from stdin, answer each with one line on stdout, flush after each. Never print anything else on stdout.
2. Answer `hello` with `protocol: "spectron-adapter/1"` and the names, capabilities and mutants you serve. Declare only what you do: `snapshot` and `points` and `fault` for sequential and fault rows.
3. Keep one instance of the code under test. `reset` rebuilds it. A snapshot is any value from which the state can be restored (a copy, an id into a store, a database savepoint): hand out integers.
4. For each item: restore `from` unless it is `"current"`; set the clock to `now`; run the command through the code's real entry point (the one a service's request would reach), with its outside ports wrapped so that
   each call reports its label and the k-th can fail; map the result to a `reply`; read the code's state back into `observe`.
5. Keep the code deterministic: the same command from the same state gives the same reply, calls and world. The tool checks what it can, and ends with exit 2 where the code is not.

## A worked transcript

[docs/transcripts/seq-defect.txt](transcripts/seq-defect.txt) is a sequential replay of a four-state chain against a scripted adapter whose code never takes the last event: the handshake, `reset`, the
first window of commands (kept, with fingerprints), the next windows, the replay of the shortest sequence that differs (`from: "current"`, without keeps), and `bye`.
[docs/transcripts/fault-retryable.txt](transcripts/fault-retryable.txt) is a fault replay: for each state, a `steps` of dry runs (`"points":"record"`) reports each command's outside calls, then a `steps` of items with
`{"fail":1}`, each followed by the same command again as `from: "current"` (the retry that `retryable` asks for).
