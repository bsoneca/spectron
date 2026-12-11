# The adapter protocol, `spectron-adapter/1`

`spectron replay` checks code against a specification without knowing the language the code is written in. The tool owns the model, the enumeration of commands, the decisions about
the code's outside calls, the comparison and the verdict. The code under test sits behind an **adapter**: a process that speaks this protocol and does three things for the tool:
it runs one command at a time against the code, it says what the code did (its reply, its outside calls, the world it now holds), and it takes and restores snapshots of the code's
state.

This document is the whole contract. [schema/adapter.cue](../schema/adapter.cue) states every message as CUE definitions, and
[docs/transcripts](transcripts) holds three real exchanges, one line per message, which `run.sh` regenerates and vets against the schema. A requirement is written with MUST, MUST NOT and MAY as in RFC 2119.

## Trust

**The adapter is trusted code.** The tool compares what the adapter says the code did with what the specification allows; it cannot tell an adapter that runs the code from one that answers
as though it had. An adapter that skips a command, replays a recording, or reports the dry run's outside calls as the failed run's, conforms to anything. So:

- The adapter must not be written, changed or chosen by the party whose code is being gated. It is part of the checking, not of the code under test, and is reviewed and pinned like the specification.
- The adapter command runs with **the rights of the user who runs the tool**. It comes from the command line of that user (`--adapter-cmd`), never from `check.json`: a row's `args` may not carry
  `--adapter-cmd`, `--adapter-parent`, `--adapter-channel`, `--adapter`, `--spec`, `--check` or `--out`, and `check.cue` refuses them.
- The report says which adapter answered: its `implementation` and, when it declares `sources`, a digest of them (`Adapter: <implementation>; sources sha256:<digest>`), so that a report
  from a changed adapter is a different report. An adapter declares `sources` as `{"<file name>": "<sha-256 of the file, hex>"}` in its `hello`; the digest is the SHA-256 of the lines
  `<name>\t<sha-256>\n`, sorted by name. An adapter that declares none is reported `sources not declared`.
- The checks the tool can make, it makes, and they are what an adapter must pass: a failed run reports the outside calls its dry run made up to the failed one (see `steps`), the same command
  from the same state gives the same answer, the code starts in the specification's initial world, every value is of the right type. They catch the careless adapter, not the dishonest one.
- For interleavings the tool checks that the code is held where it was told to be: the call A is held before is the dry run's k-th, and the world the adapter says it holds there is the world the dry run
  held just before that call (no effect of the call is visible), and A finishes only when it is resumed. An adapter that says it holds A and has run it (the call made, or the whole command), or that holds it before
  another call, is found (exit 2). **Two lies cannot be found**, and the reason is that the outcome they give is one the code could give honestly:
  - *A is run to its end before it is said to be held, and B then runs after it.* Every outcome is the serial order A;B. The tool sees the world it is told A holds, and the world after B and after A's end; they are
    those of a code that serialises the two commands. An adapter that does this passes every interleaved row, and so does an adapter that runs B first and A after it (the order B;A): the rows only prove
    something about the code if the adapter really holds A.
  - *The adapter resumes A on its own.* A held command that goes on without being asked, at a point where nothing B did is visible to A, ends in a world a serial order explains.
  The defence is the one of the whole section: the adapter is part of the checking, reviewed and pinned, and the rows that matter are run against a code with a defect that only an interleaving shows (the repository's
  rows `inter-cancel-v1`, `inter-cancel-fixed-env-rw` and `inter-signup-v1` must differ).
- The tool ends the adapter it started, however the run ends (a normal end or an error); an adapter also ends when the tool is killed (see The two ways to connect).

## Transport

- The adapter and the tool exchange **JSON lines**: one JSON object per line, UTF-8, `\n` ends a line. A line is at most 64 MiB (67108864 characters); a longer one, and bytes that are not UTF-8,
  are errors of the run (exit 2). A reader MUST read lines of any length up to that, and MUST NOT depend on the bytes of a message arriving in one read.
- The tool writes **requests** and reads **replies**. The channel carries **protocol lines only**: a line that is not JSON, or a JSON line with no `id`, is an error of the run, and the message
  names the likely cause (the code under test logs on the channel). Everything an adapter, or the code under test, wants to print goes to **stderr**, in any amount: the tool drains it, keeps
  the last lines, and shows them when the adapter fails.
- The protocol is strictly request and reply: the tool sends one request and waits for its reply before it sends the next. Replies come in the order of the requests, one for each.
- Every request is `{"id": n, "op": "<name>", ...}` and every reply is `{"id": n, ...}` with the id of its request. An adapter that answers another id breaks the session.
  An id is an integer the tool chooses, different for each request of a session.
- A request that fails is answered `{"id": n, "error": {"kind": "<kind>", "message": "<text>"}}`. The kinds are `bad-request` (a request the adapter cannot read, or whose values are out of range, or
  that comes out of order: an `observe` before `open`), `unsupported` (an op the adapter does not know or that is reserved, or a capability it does not declare), `not-found` (a name or a handle it
  does not hold) and `internal` (its own failure). The tool reads any other kind as an error too, and prints it. Any error reply ends the run with exit status 2, naming the step, the op and the message.
- **Unknown names.** A receiver ignores what it does not know: an adapter ignores a field of a request it does not know, and the tool ignores a field of a reply it does not know and a capability
  it does not know. An op the adapter does not know is answered with an error of kind `unsupported`; it does not end the adapter. (A later minor version may add fields and capabilities; a reader that ignores
  them keeps working.)
- **Versions.** The protocol is named `spectron-adapter/<major>` or `spectron-adapter/<major>.<minor>`. The tool sends `spectron-adapter/1`. An adapter replies `spectron-adapter/1` or `spectron-adapter/1.<n>`; the
  tool accepts both, and refuses any other major version (exit 2 at the handshake). An adapter accepts `spectron-adapter/1` and `spectron-adapter/1.<n>` from the tool.
- **Values.** Every number in a message is an integer in ±2^53 − 1 written without a fraction or an exponent (`7`, never `7.0`, `7e0`, `"7"`). A field's or a payload's value is an integer or a boolean,
  and nothing else: a string where an integer is observed is not equal to it, and is an error. An absent value (`int?`, `bool?`) is **left out** of `fields` and `payload`, never written as `null`; a `null` there
  is an error. Names (a row's `m/1`, a state, an effect, a label) are strings, compared exactly.
- **Order.** In an observation the rows and the fields are an unordered map (the order the adapter writes them in is its own, and the tool compares them as sets), and the outbox is a **multiset**:
  the tool compares its entries without regard to order, and an adapter MAY list them in any order.
- **Ids of handles.** A snapshot handle is an integer the adapter chooses; it MUST be different from every handle that is still live (not yet released). A handle that comes back while it is live is an error.
  A handle MAY be reused after it is released.
- **After `bye`.** The adapter replies and then ends: it MUST exit within two seconds of replying (the tool closes its input at once). An adapter that does not is ended, and the tool says so as a warning;
  the verdict stands. An adapter that exits with a status that is not 0 after `bye` is a warning too. An adapter that ends without replying to `bye` is a warning.

## The two ways to connect

- `spectron replay ... --adapter-cmd "<command>"`: the tool starts the adapter. The command is split into words the way a shell does (quotes group, a backslash takes the next character), and is
  **not** run through a shell. The adapter is a child of the tool. The channel is chosen by `--adapter-channel`:
  - `pipes` (the default): the tool makes two named pipes in a private directory and tells the adapter where they are in its environment: `SPECTRON_ADAPTER_REQUESTS` is the file the adapter **reads** requests
    from, `SPECTRON_ADAPTER_REPLIES` the file it **writes** replies to. The adapter opens both (the tool holds both ends, so neither open waits), reads lines from the first, writes lines to the second, and does not
    close them before `bye`. The adapter's own stdin and stdout are then its own: the code under test may print to stdout, and an adapter in any language can use the channel with the ordinary
    opening of a file. The tool removes the pipes and their directory when the adapter has said `hello`, and again at the end of the run.
  - `stdio`: requests on the adapter's stdin, replies on its stdout. Nothing but protocol lines may be written to stdout. An adapter that cannot open a named pipe uses this.
  An adapter detects which one it is on by the two variables: set, it is on pipes; not set, on stdio.
- `spectron replay ... --adapter-parent`: the **role flip**. The process that started the tool is the adapter, and the protocol runs on the tool's own stdin and stdout; the report goes to `--out`.
  A service's own test process uses this: it starts `spectron`, serves the protocol over the child's pipes with the code under test in the same process, and reads the report afterwards.
  The JVM's `SpectronSuite` does exactly that. `--adapter-channel` does not apply to it.

An adapter started by the tool ends when the tool does, by whatever way the tool ends: it MUST watch for the end of its parent (a closed input on `stdio`; on `pipes` the tool holds both ends, so the adapter
watches its parent process) and exit at once, even while the code under test is running or hung. The JVM host does.

## Time and size

A request has a limit that grows with its items: **`timeout × max(1, number of items)`**, where `timeout` is `--adapter-timeout <ms>` if given, else the adapter's `itemTimeoutMs` from its `hello` if it
declared one, else 10000 ms. A `steps` of 192 items on an adapter that needs 20 ms an item is given 192 × 10000 ms, not 10000 ms; one slow item is not an error until it takes longer than the time of an item.
An adapter that does not answer in that time is ended (killed), and the run is exit 2 naming the request (`did not answer steps (request 7) within 3000 ms an item; it was ended`). An adapter that exits or
closes its output in the middle of a request is exit 2 with the adapter's exit status and the last lines it wrote to stderr. The tool never leaves the adapter it started running: on every end of a run, an error
included, it is ended, and it is waited for.

An adapter may declare **`maxItems`** (a whole number of 1 or more) in its `hello`: the most items it takes in one `steps`. The tool sends no more in one request, and sends a longer window as several
requests, in order (a failed command and its retry stay in order). Without it the tool sends up to 192 items.

## Messages

### `hello`: the handshake

```
> {"id":1,"op":"hello","protocol":"spectron-adapter/1","tool":"0.4.0","program":"<sha-256 of the program JSON>"}
< {"id":1,"protocol":"spectron-adapter/1","implementation":"<name and version>","adapters":{"<name>":{"capabilities":[...],"mutants":[...]}}}
```

The reply names the protocol the adapter speaks (see Versions). `adapters` maps each adapter name the process serves to its **capabilities**, to the **code mutants** it can switch on (for `gaps`; a name
list, possibly empty) and, optionally, to `sources`, `maxItems` and `itemTimeoutMs` (see Trust and Time and size). The tool asks for the adapter named by `--adapter` (a name `base~flag` asks for `base` with
the mutant `flag`); a process that does not serve that name is exit 2, naming the names it serves. A reply MAY carry `program`, an echo of the one the tool sent; **an echo that differs is refused**
(the adapter is not serving the program the row is run against). The `hello` is the first request; the adapter answers it before anything else.

### Capabilities

An adapter declares what it can do; a row is run only when the adapter declares what the row needs. A row the adapter cannot serve is reported
`error: <mode> rows are not supported by this adapter (it does not declare <capability>)` with **exit 2**, never a pass; `--skip-unsupported` reports it `skipped: ...` with **exit 3**
(a status of its own: a skipped row is neither a pass nor an error, and a script that wants every row run treats 3 as a failure, never as a pass).

| capability | meaning | needed by |
| --- | --- | --- |
| `snapshot` | `reset`, and `from`/`keep` on a step: the code's state can be saved and restored | `seq`, `fault`, `inter` |
| `points` | an item's `points` is honoured: the code's outside calls are reported (`record`) and the k-th can be failed (`{fail:k}`) | `fault`, `inter` |
| `fault` | a failed outside call surfaces in the code as the failure of that call, and the code's reply says what happened | `fault` |
| `pause` | the code can be held before an outside call while another command runs, and resumed or given up (`start`, `resume`, `abort`) | `inter` |
| `fingerprint` | the code's own state, as a text, can be asked for: it keeps two states apart that look alike from outside | optional |
| `batch` | an adapter that serves `steps` with several items | optional; an adapter without it is sent one item at a time |
| `variants` | the `variants` op: the real inputs behind one command | optional |
| `decide` | reserved | |

An adapter without `fingerprint` is run with the world as its only state, and the report says what that hides. An adapter without `variants` is run with each command alone.
`inter` rows (interleavings) need `snapshot`, `points` and `pause`: an adapter without `pause` gets the row reported not supported (exit 2, or skipped and exit 3 with `--skip-unsupported`), never run and never a pass.

### `open`

```
> {"id":2,"op":"open","adapter":"<name>","mutant":"<flag>"}      (mutant only when asked for)
< {"id":2,"ok":true}
```

Selects the adapter of the session, and the code mutant if any. The adapter builds a fresh instance of the code under test. An adapter or a mutant it does not serve is an error of kind `not-found`.
`observe`, `reset`, `steps` and `variants` before `open` are errors of kind `bad-request`. Another `open` replaces the instance and drops its handles.

### `reset`

```
> {"id":3,"op":"reset"}
< {"id":3,"snap":1,"fingerprint":"<text>","observe":{...}}
```

Puts the code in its initial state (an empty world: no rows, no outbox) and returns the **handle** of that state, its fingerprint, and what is observed. The code's clock reads the specification's
**initial instant** until the first item sets it (`now`). The tool checks that the observed world is the specification's initial world, as it is after the exclusions of `check.cue`: a code that starts from anything
else is exit 2. A snapshot **handle** is an integer the adapter chooses and keeps until it is released; a `reset` drops the handles of the instance it replaces. `fingerprint` is the empty text when the adapter has none.

### `observe`

```
> {"id":4,"op":"observe"}
< {"id":4,"observe":{"rows":{"order/1":{"state":"pending","fields":{"id":1}}},"outbox":[{"ref":"order/1","effect":"send_code","payload":{"request":1}}]}}
```

The world the code holds: every row by its name `<machine>/<key>`, with its state and its fields, and the outbox (the effects the code has asked the outside to carry out; its order is the adapter's own).
The tool compares it with the specification's world, field by field; what `check.cue` excludes is not compared, and the tool says so in the report. The tool asks `observe` once, right after
`reset`, and requires it to equal what `reset` reported (compared as worlds, not as text): a code that answers differently to the same question is not deterministic, and that is exit 2.

### `variants`

```
> {"id":5,"op":"variants","cmds":[<command>, ...]}
< {"id":5,"variants":[["", "late"], [""], ...]}
```

For each command, the names of the real inputs the code can be given for it (a command that sends an outside event to a service may be a request with a body that is well-formed in more than one way). One list per
command, in order, each non-empty, with no name twice; `""` is the command with no further input. The tool tries each variant as a command of its own and names the variant in the report (`[input: late]`).
Which names there are, and what they stand for, is the **adapter's** to choose: a variant is a label of its own that comes back to it in the `variant` of an item. The tool does not read it.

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
| `now` | the instant of the specification's clock when the command is given (before it: an `advance` carries its target in `cmd`): the code's clock reads it. An integer from 0 to 2^31 − 1; another is `bad-request` |
| `points` | `"none"`: run it. `"record"`: run it and report the outside calls it makes, in order. `{"fail":k}`: the k-th outside call (counting from 1) fails **before it reaches the outside**, and the command runs on from there as the code does |
| `observe` | `false` when the world is not wanted after the command (absent: it is) |
| `fingerprint` | `true` when the code's fingerprint after the command is wanted |
| `keep` | `true` when the state after the command is to be kept: its handle comes back as `snap` |
| `observeCalls` | `true` with `points: "record"`: each call of `calls` comes with `observe`, the world the code holds just before that call (see `pause`) |

A `create` command makes an instance of a machine (`input` are its starting fields, `state` a start state other than the initial one); `send` is an event from outside the system, `env` an event from the environment (a timer, a
callback, a message that arrives), and `advance` moves the clock to an instant.

A **result** is, in the order of the items, one object:

| field | meaning |
| --- | --- |
| `reply` | what the code answered: `{"kind":"applied"}` the command took effect; `{"kind":"refused","why":...}` the code declined it and changed nothing; `{"kind":"aborted","why":...}` the code gave the command up; `{"kind":"crashed","why":...}` the code failed. In sequential replay a command the specification applies must be answered `applied`, and one it refuses `refused`; any other reply (`aborted`, `crashed`) is a difference, reported with its `why`. In fault replay the reply to the failed command is the code's own, except that `applied` claims the command took effect, and the world must then be the specification's |
| `calls` | the outside calls it made, in order, `[{"label":"Port.method"}]`: present when the item asked for `points`. For a `{"fail":k}` item they are the calls up to and including the failed one. With `observeCalls` each carries `observe` (the world just before the call), and `"pausable":false` when the code cannot be held before it (see `pause`) |
| `injected` | the label of the call that was made to fail, when the item had `{fail:k}` |
| `observe` | the world after the command: present unless the item said `"observe":false` |
| `fingerprint` | present when asked for |
| `snap` | the handle of the kept state, when the item said `keep` |

Rules for an adapter:

- Items are run **in order**, and an item sees the state the one before it left when its `from` is `"current"`. A request is one atomic batch for the adapter: it answers once all the items have run.
- The outside calls of the code are the code's own: an adapter reports them by their **label** (`Port.method`; a label is the adapter's own text, chosen by the adapter, and `check.cue`'s `faults` name labels
  exactly as the adapter writes them, case included) as the code reaches each. `{fail:k}` makes the k-th reach fail **inside the code's own port**, by the code's own means (an exception
  of the port) at the moment of the call, before the call has its effect, **and the command runs on from there**: the code's own handling of the failure (a retry, a compensation, a crash) is what the
  reply and the world then show. An adapter does not decide that the command failed, and does not skip the command.
  A code that makes fewer calls than the dry run (`record`) reported is a nondeterministic code, and the tool says so (exit 2).
- **The calls of a failed run are the dry run's.** The tool holds the calls of the dry run of the same command from the same state, and requires the `calls` of the `{fail:k}` item to be its first k labels
  (the failed call included) and `injected` to be the k-th. Anything else (no calls, other calls, fewer than k) is an error of the adapter (exit 2). A declared label that no call within the search
  carried, so that it was never made to fail, is exit 2 naming it, even where another label was: a misspelt label must not pass for a check.
- A command is run **whole**: after `refused` the state is the one before; after `crashed` it is whatever the code left, and the observation shows it.
- `release` (optional, on a `steps`) lists handles the tool will not use again; the adapter drops them. It takes effect after the items have run. A handle the adapter does not hold is ignored.
- An item whose `from` is a handle the adapter does not hold is an error of kind `not-found`; an item that is out of range (`now`, `fail`, a key outside 32 bits) is `bad-request`, and the message names the item.
- The reply to `steps` has exactly as many results as there are items; a `steps` with no items is answered `{"results":[]}` (and does its `release`).
- A command's `key` is an integer of 32 bits.

The tool batches: it sends the commands of a window of its search in one `steps` (up to 192 items, or the adapter's `maxItems`) so that the pipe is crossed once for many commands.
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

Ends the session. The adapter replies and exits (see After `bye`).

### `start`, `resume`, `abort`: a command held at an outside call (capability `pause`)

An interleaved row runs two commands, A and B, with one preemption: A runs up to just before one of its outside calls and is **held** there, B runs to its end, and A goes on. The tool chooses the pairs, the call A
is held before, the order of everything, the comparison of what is left with each serial order, and the verdict. The adapter starts A, holds it, runs B beside it, says what the code holds, and resumes or gives A up.

```
> {"id":8,"op":"steps","items":[{"from":3,"cmd":<A>,"variant":"","now":0,"points":"record","observe":false,"observeCalls":true}]}   the dry run of A: its calls, and the world before each
> {"id":9,"op":"start","run":1,"from":3,"cmd":<A>,"variant":"","now":0,"park":2}
< {"id":9,"run":1,"parked":{"label":"Port.b","call":2},"observe":{"rows":{...},"outbox":[...]}}
> {"id":10,"op":"steps","items":[{"from":"current","cmd":<B>,"variant":"","now":0,"points":"none"}]}
< {"id":10,"results":[{"reply":{...},"observe":{...}}]}
> {"id":11,"op":"resume","run":1,"fingerprint":true,"keep":true}
< {"id":11,"run":1,"finished":{"reply":{...},"observe":{...},"fingerprint":"...","snap":4}}
```

**`start`** (`run`, `from`, `cmd`, `variant`, `now`, `park`) restores the code to `from` (a handle, or `"current"`), sets the clock to `now`, and runs A on a thread, task or coroutine of its own until its `park`-th outside
call (counting from 1) is reached. The reply is one of:

- `{"run": n, "parked": {"label": "<the call's label>", "call": k}, "observe": <world>}`: A is **held before the k-th call**. The guarantees are these, and the tool checks the ones it can (see Trust):
  the call has **not been made** and none of its effects is visible, in the code or in the world `observe` shows; the calls before it have been made, as in the dry run; A makes no progress and holds
  whatever it holds (a lock, a transaction, a connection) until it is resumed or given up; `label` is the label the dry run reported for that call and `observe` is the world the dry run reported just before it.
- `{"run": n, "finished": {"reply": <reply>, "calls": c}}`: A ended having made `c < k` calls, so it was never held. This is **an error of the run (exit 2)**: the same command from the same state made fewer calls than in the
  dry run, so the code is not deterministic and the replay cannot say anything.
- `{"hung": {"who": "A", "afterMs": t, "leaked": false}}`: A neither reached the call nor ended within the time the adapter waits (see Hung). The run is over.

**While a run is held** the tool sends exactly: `steps` for B (one item with `"from":"current"`, `"points":"none"`, no `keep`; the code is in the state A's partial run left, with no restore), optionally `observe`, then
exactly one `resume` or one `abort`. `reset`, `open` and a second `start` are `bad-request` while a run is held, as is a `steps` of anything but that one item. `release`, `variants` and `bye` may come
(`bye` gives the run up first). **The tool alone decides the order**: the adapter never resumes, gives up or runs anything on its own, apart from unwinding after a `hung` reply and when the tool ends. At most one run is held.

**B's reply** is the result of its item, with `observe` (the world while A is held: the *midpoint*), or `{"hung": {"who": "B", "afterMs": t, "leaked": false}}.` in place of `results`.

**`resume`** (`run`, and `observe`, `fingerprint`, `keep` as an item has them) lets A make its call and go on to its end. The reply is `{"run": n, "finished": <result>}` with A's `reply` and what was asked of the world after A, or `{"hung": ...}`.
The code is then in the state both commands left, and a kept state is a handle like any other (`from` of a later item).

**`abort`** (`run`) gives a held run up: A leaves its call **without making it** (and without effects of what it was to do next), releases what it holds, and ends. The reply is `{"ok": true}`, with `"leaked": true`
when a thread of the run could not be ended. The code is then in an unspecified state: the tool restores a handle (`from`) or sends `reset` before it runs anything else.

**Order of resume and abort.** After `parked` and B's reply the tool sends one of them: `resume` for every run of a search (the pair is judged on what both commands left), `abort` when it ends the search with a finding it
has already (a hung B) or has an error. An adapter holds A until it is told; it does not choose between them.

**A finishes before the point.** The adapter says so in `start`'s reply (`finished`, above) and holds nothing. It does not hold A at the last call it made instead: the tool asked for the k-th.

**Hung.** The adapter waits for a command to make progress for a time of its own (a few seconds; the tool's limit for a request is longer, see Time and size): a `start` waits for A to reach its call, a `steps` for B to end, a `resume`
for A to end. **A command that does not make progress is a finding, never a hang of the tool or an error that hides it.** The most likely cause is B blocking on a lock A holds while it is held: a real deadlock of the pair
at that point. The adapter answers `{"hung": {"who": "A" | "B", "afterMs": t, "leaked": false}}` in place of the reply of that request, **after** it has unwound the run: a held A is released from its call, by cancellation of the thread, task or
coroutine in a way that cannot be caught as an ordinary failure of the command (it leaves the code's ports and its locks), then the threads are interrupted and joined, A before B. No thread of the run is left;
`leaked: true` says that one could not be ended (the tool then says so in the report). The run is over; the tool reports the pair and the point (`HANG`, exit 1) and goes on with nothing held. An adapter that does not answer
at all is ended by the tool when the request's time is out (exit 2, naming the step, the pair and the point).

**Runtimes without threads.** An adapter that cannot stop a running command (a single-threaded runtime) can hold only the commands that wait at an asynchronous call. It declares `pause`, and answers `"pausable": false` on each call of
a dry run (`observeCalls`) it cannot hold a command before. The tool does not run those points: it counts them, names them (`(N pruned, the adapter cannot hold a command before them: Port.label xN, ...)` in the counts line of the report)
and never counts a pair at them as run. A row with no point left to run is exit 2: nothing was interleaved, so the row proves nothing.

**What the tool checks** of a held run: the label and call of `parked` are the dry run's k-th; the world in `parked` equals the dry run's just before the k-th call; B's world and A's end world are observations of the right shape; a
`finished` at `start` is an error; the code is as deterministic as the dry run said. **What the tool then does** with the two ends and the midpoint is its own: serial orders, replies, `stays`, the
sequential search from the state the pair left, and the declared give-ups (`aborts`) of an env writer that lost the race, which it counts and names.

### Reserved: `decide`

An op of decisions about outside calls is reserved for a later version. This version of the tool does not send it, and an adapter answers it, and any op it does not know, with an error of kind `unsupported`.

## What the tool decides, and what the adapter does

| the tool | the adapter |
| --- | --- |
| the specification's world and its kernel | runs the code through its real entry point |
| which commands are tried, from which state, and in which order | tells what the code did, and nothing it did not do |
| the shortest sequence to a difference | takes and restores snapshots |
| which outside call fails, and when | fails it when told |
| which pairs of commands are interleaved, and before which outside call | starts A, holds it before that call, runs B, resumes or gives A up |
| what a pair that was interleaved must have left (serial orders, replies, `stays`, the give-ups declared) | says what the code holds at the point, after B, and after A |
| what the world must be after a failure (`unchanged`, `retryable`), and the retry | |
| the comparison, the report and the verdict (exit 0 conforms, 1 differs, 2 not decided) | |

Exit status 2 is the tool's: the adapter broke the protocol, died, hung, was not deterministic, or does not support the row. It is never a pass. Exit status 3 is a row skipped on request
(`--skip-unsupported`): it is never a pass either. A search in which no command was replayed, or in which a declared fault was never injected, is exit 2: a row that tried nothing proves nothing.

## Writing an adapter

1. Open the files named by `SPECTRON_ADAPTER_REQUESTS` (read) and `SPECTRON_ADAPTER_REPLIES` (write) if they are set, else use stdin and stdout. Read a line, answer it with one line, flush after each.
   Print nothing else on the channel; the code under test may log to stderr, and to stdout on pipes. End when the tool does (watch your parent), and within two seconds of `bye`.
2. Answer `hello` with `protocol: "spectron-adapter/1"` and the names, capabilities and mutants you serve, `program` as you were given it, `sources` for the files you are made of, and `maxItems` and
   `itemTimeoutMs` if you have limits. Declare only what you do: `snapshot` and `points` and `fault` for sequential and fault rows.
3. Keep one instance of the code under test. `reset` rebuilds it. A snapshot is any value from which the state can be restored (a copy, an id into a store, a database savepoint): hand out integers.
4. For each item: restore `from` unless it is `"current"`; set the clock to `now`; run the command through the code's real entry point (the one a service's request would reach), with its outside ports wrapped so that
   each call reports its label and the k-th can fail inside the port; map the result to a `reply`; read the code's state back into `observe`.
5. For interleavings: wrap the outside ports so that the k-th call of the command being run **blocks before it is made** (a hand-over at that point, not a sleep), run A on a thread of its own, give B a thread, answer `hung`
   when either makes no progress, and unwind a held A by cancelling it at its call (an `Error` that no `catch (e: Exception)` of the code converts into a reply), never by interrupting it alone.
6. Keep the code deterministic: the same command from the same state gives the same reply, calls and world. The tool checks what it can, and ends with exit 2 where the code is not.

## A worked transcript

[docs/transcripts/seq-defect.txt](transcripts/seq-defect.txt) is a sequential replay of a four-state chain against a scripted adapter whose code never takes the last event: the handshake, `reset`, the
first window of commands (kept, with fingerprints), the next windows, the replay of the shortest sequence that differs (`from: "current"`, without keeps), and `bye`.
[docs/transcripts/fault-retryable.txt](transcripts/fault-retryable.txt) is a fault replay: for each state, a `steps` of dry runs (`"points":"record"`) reports each command's outside calls, then a `steps` of items with
`{"fail":1}`, each followed by the same command again as `from: "current"` (the retry that `retryable` asks for).
[docs/transcripts/inter-park.txt](transcripts/inter-park.txt) is an interleaved replay of a one-state program: the dry run of A with the worlds before its calls, `start` with A held before its first call, B's `steps` beside it, `resume`, and `bye`;
[docs/transcripts/inter-hang.txt](transcripts/inter-hang.txt) is the same pair against an adapter whose B blocks on what A holds: the `hung` reply, and the run ended.
