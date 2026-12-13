# The adapter protocol, `spectron-adapter/1`

`spectron replay` checks code against a specification without knowing the language the code is written in. The tool owns the model, the enumeration of commands, the decisions about
the code's outside calls, the comparison and the verdict. The code under test sits behind an **adapter**: a process that speaks this protocol and does three things for the tool:
it runs one command at a time against the code, it says what the code did (its reply, its outside calls, the world it now holds), and it takes and restores snapshots of the code's
state.

This document is the whole contract. [schema/adapter.cue](../schema/adapter.cue) states every message as CUE definitions, and
[docs/transcripts](transcripts) holds five real exchanges, one line per message, which `run.sh` regenerates and vets against the schema. A requirement is written with MUST, MUST NOT and MAY as in RFC 2119.

## Trust

**The adapter is trusted code.** The tool compares what the adapter says the code did with what the specification allows; it cannot tell an adapter that runs the code from one that answers
as though it had. An adapter that skips a command, replays a recording, or reports the dry run's outside calls as the failed run's, conforms to anything. So:

- The adapter must not be written, changed or chosen by the party whose code is being gated. It is part of the checking, not of the code under test, and is reviewed and pinned like the specification.
- The adapter command runs with **the rights of the user who runs the tool**. It comes from the command line of that user (`--adapter-cmd`), never from `check.json`: a row's `args` may not carry
  `--adapter-cmd`, `--adapter-parent`, `--adapter-channel`, `--adapter`, `--spec`, `--check` or `--out`, and `check.cue` refuses them.
- The report says which adapter answered: its `implementation` and, when it declares `sources`, a digest of them (`Adapter: <implementation>; sources sha256:<digest>`), so that a report
  from a changed adapter is a different report. An adapter declares `sources` as `{"<file name>": "<sha-256 of the file, hex>"}` in its `hello`; the digest is the SHA-256 of the lines
  `<name>\t<sha-256>\n`, sorted by name. An adapter that declares none is reported `sources not declared`.
- `code`, `sites` and `lines` are the adapter's word like everything else it says: a report that names a line (`@code`, `--html`) names the line the adapter said, in the file whose hash the adapter declared. The tool checks that
  a `site` names a file of `code`, that a `lines` names only files of `code`, that ranges are sorted and merged, that the same request gives the same answer, and (where `--html` reads the files, and a site or range names a
  line past the end of the code file it names) drops that place from the page and says so with a note line, `@code <file>:<n> is past the end of the file (<m> lines); not shown`; it cannot
  tell that the lines ran.
- **The test is the adapter's text.** The tool writes it as given, into the file `--test` names, and never runs it. It drives the code through the adapter, as the replay did.
- The checks the tool can make, it makes, and they are what an adapter must pass: a failed run reports the outside calls its dry run made up to the failed one (see `steps`), the same command
  from the same state gives the same answer, the code starts in the specification's initial world, every value is of the right type, and a lost answer leaves a trace (below). They catch the careless
  adapter, not the dishonest one.
- **A lost answer must leave a trace.** For each label `check.cue` declares lost, at least one lost run (`{lose:k}`) in the search must leave a world (after its first reply) other than the one the same
  command left with the same call failing before it (the `{fail:k}` item at the same state); if none does, the row is exit 2: the call has no effect the adapter observes, the code undoes it, or the
  adapter does not make the call, so the row proves nothing about a lost response. An adapter that makes the lost call twice is not told by the tool (the code would look as if it sent twice); the
  kit compares the outbox a lost run adds with the one the command adds without a failure.
- **A late effect must leave a trace.** For each label `check.cue` declares late, at least one late run (`{late:k}`) in the search must leave a world (after the late call landed) other than the one the
  `{fail:k}` item at the same state and call left; if none does, the row is exit 2: the call has no effect the adapter observes, the outside refuses it once the code gave up, or the adapter does not make it
  after the command, so the row proves nothing about a late effect. An adapter that makes the late call at once (a lost answer), twice, or never, is not told by the tool when the world after it lands is
  the same; the kit compares the outbox a late run adds with the one the command adds without a failure.
- **A stalled call is held for the time it is given.** For a `{stall:k,hangMs:t}` item the adapter holds the k-th call unanswered until the code gives it up (a deadline of the code's own, which cancels
  the call or stops waiting for it), or until `hangMs` has passed with the code still waiting. The tool cannot see a wait that was cut short: an adapter that says `hung` before `hangMs` is told by the kit
  (`FAIL stall`), and a stall the adapter did not really hold (the call was answered) leaves the world a command with no failure leaves, which the kit reports as a warning.
- For interleavings the tool checks, of each run, what it can see of it:
  - at `start`: the call A is held before is the dry run's k-th, the world `start` shows equals the dry run's world just before that call (no effect of the call is visible), and a separate `observe` while A
    is held shows that same world;
  - at `resume`: the calls the adapter says A made from the one it was held before begin with that call, and the world before it equals the world B left (the world A was held in, when B was blocked), so a
    resume of A at another call, or of a copy of A that began again, is found; with `observeCalls` the reply carries these calls;
  - A's reply and B's, the world after both, the replies of a blocked B, and that no run is left held when the tool stops (it sends `abort`).

  An adapter that says it holds A and has run it (the call made, or the whole command), that holds it before another call, that resumes it at another call or a world that is not B's, is found (exit 2). **What is not
  checked**, because the outcome it gives is one the code could give honestly:
  - *A is run to its end before it is said to be held, and B then runs after it*, with the calls and worlds of a held A reported along (the adapter has the dry run's, and the tool has no other view of A). Every
    outcome is the serial order A;B. An adapter that does this passes every interleaved row, and so does one that runs B first and A after it (B;A) and reports the calls of A as the held one's: the rows only prove
    something about the code if the adapter really holds A.
  - *The adapter resumes A on its own*, at a point where nothing B did is visible to A: it ends in a world a serial order explains.
  - *A `blocked` it invents*: B is said to wait, A is resumed first, and the pair is judged as A;B alone, which any code that serialises the two passes.
  - *Changes and a digest the adapter makes up together* (see The digest of a world): the digest is of the world the adapter says it holds; the tool cannot know that world is the code's.

  The defence is the one of the whole section: the adapter is part of the checking, reviewed and pinned, and the rows that matter are run against a code with a defect that only an interleaving shows (the repository's
  rows `inter-cancel-v1`, `inter-cancel-fixed-env-rw` and `inter-signup-v1` must differ). A **point the adapter cannot hold** a command before leaves a row not decided (exit 2) unless `check.cue` declares its
  label in `unpausable`; an **undeclared give-up** (`aborted` from a command that `aborts` does not name) is a difference.
- The tool ends the adapter it started, however the run ends (a normal end or an error); an adapter also ends when the tool is killed (see The two ways to connect).

## Transport

- The adapter and the tool exchange **JSON lines**: one JSON object per line, UTF-8, `\n` ends a line. A line is at most 64 MiB (67108864 characters); a longer one, and bytes that are not UTF-8,
  are errors of the run (exit 2). A reader MUST read lines of any length up to that, and MUST NOT depend on the bytes of a message arriving in one read. An adapter ignores a blank
  line (empty, or only white space) of its input: it is no request, and it is not answered.
- The tool writes **requests** and reads **replies**. The channel carries **protocol lines only**: a line that is not JSON, or a JSON line with no `id`, is an error of the run, and the message
  names the likely cause (the code under test logs on the channel). Everything an adapter, or the code under test, wants to print goes to **stderr**, in any amount: the tool drains it, keeps
  the last lines, and shows them when the adapter fails.
- The protocol is strictly request and reply: the tool sends one request and waits for its reply before it sends the next. Replies come in the order of the requests, one for each.
- Every request is `{"id": n, "op": "<name>", ...}` and every reply is `{"id": n, ...}` with the id of its request. An adapter that answers another id breaks the session.
  An id is an integer the tool chooses, different for each request of a session.
- A request that fails is answered `{"id": n, "error": {"kind": "<kind>", "message": "<text>"}}`. The kinds are `bad-request` (a request the adapter cannot read, or whose values are out of range, or
  that comes out of order: an `observe` before `open`), `unsupported` (an op the adapter does not know or that is reserved, or a capability it does not declare), `not-found` (a name or a handle it
  does not hold) and `internal` (its own failure). The tool reads any other kind as an error too, and prints it. Any error reply ends the run with exit status 2, naming the step, the op and the message.
  A line the adapter cannot read as a request (not JSON, not an object, or an object with no integer `id`) is answered `{"id": null, "error": {"kind": "bad-request", "message": "<text>"}}`: the reply cannot
  name a request, so its `id` is `null`, and the adapter goes on. Before `hello` every op but `hello` is `bad-request`. A request whose `id` is not an integer within ±2^53 − 1 is the same.
- **Unknown names.** A receiver ignores what it does not know: an adapter ignores a field of a request it does not know, and the tool ignores a field of a reply it does not know and a capability
  it does not know. An op the adapter does not know is answered with an error of kind `unsupported`; it does not end the adapter. (A later minor version may add fields and capabilities; a reader that ignores
  them keeps working.)
- **Versions.** The protocol is named `spectron-adapter/<major>` or `spectron-adapter/<major>.<minor>`. The tool sends `spectron-adapter/1`. An adapter replies `spectron-adapter/1` or `spectron-adapter/1.<n>`; the
  tool accepts both, and refuses any other major version (exit 2 at the handshake). An adapter accepts `spectron-adapter/1` and `spectron-adapter/1.<n>` from the tool; a `hello` that asks for another
  major version is answered with an error of kind `bad-request` (the adapter goes on: a later `hello` of a version it speaks is answered). `spectron-adapter/1.1` adds the capabilities `lose`, `late` and `stall` and the points `{lose:k}`, `{late:k}` and `{stall:k,hangMs:t}`; an adapter
  that declares any of them replies `spectron-adapter/1.1`. The tool keeps sending `spectron-adapter/1`, and gates on the capability only, never on the minor: a 1.1 adapter that does not declare `lose` answers
  `{lose:k}` with `unsupported` (and `{late:k}`, `{stall:k,hangMs:t}` likewise without `late`, `stall`), a 1.0 adapter would answer `bad-request`, so the tool never sends them without the capability.
  `spectron-adapter/1.2` adds the `hello` field `code`, the capabilities `sites` and `lines`, the request fields `sites` and `lines`, and the result fields `site` and `lines`; an adapter that declares any of them replies
  `spectron-adapter/1.2`. The tool still sends `/1`, gates on the capability only, and never sends `sites` or `lines` to an adapter that does not declare them (an adapter ignores a field it does not know in any case).
  `spectron-adapter/1.3` adds the op `test` and the capability `test`. An adapter that declares it replies `spectron-adapter/1.3`. The tool sends `test` only to an adapter that declares it, after the replay, before `bye`, and never while a run is held.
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
The tool also sets `SPECTRON_ADAPTER_PARENT` to its own pid on every adapter it starts (an optional hint). An adapter that reads it SHOULD watch that pid rather than its parent at the time it looks,
and end when that process is no longer alive (not when it is no longer the adapter's parent: a wrapper that does not exec, such as a shell script or `uv run`, sits between them). When the adapter is a direct child of the hinted pid
it may also end when its parent changes. A tool killed while the adapter is still starting leaves it with a parent that is already the init process, and only the hint still names the tool.
Without the hint, end when the parent changes from the one read at start. Check once at once, before the first wait.

## Time and size

A request has a limit that grows with its items: **`timeout × max(1, number of items)`**, where `timeout` is `--adapter-timeout <ms>` if given, else the adapter's `itemTimeoutMs` from its `hello` if it
declared one, else 10000 ms. A `steps` of 192 items on an adapter that needs 20 ms an item is given 192 × 10000 ms, not 10000 ms; one slow item is not an error until it takes longer than the time of an item. The `hello` is the exception: it has **max(`timeout`, 10000 ms)**, because it includes the adapter's start-up (the process starting), which is not an item.
An interleaved row also has `--hang-ms <ms>` (default 2000): the time a command may make no progress, sent to the adapter in `start` (see Hung); twice it, plus the unwind time, plus 100 ms, must be less than the time of a request, or the row is refused (exit 2): a resume whose B is blocked may wait for A, then for B, then unwind both. The unwind time is the time an adapter gives a cancelled or finishing command to end before it calls it kept-running: max(`hangMs`, 1000 ms), so that a short hang wait does not make a finishing thread look kept-running under load; the 100 ms are for the round trip and the reply. `spectron adapter-test` refuses the same values against its own time of a request (`--adapter-timeout`, else 10000 ms; it does not take `itemTimeoutMs`), before it starts the adapter. An adapter that does not answer in that time is ended (killed), and the run is exit 2 naming the request (`did not answer steps (request 7) within 3000 ms an item; it was ended`). An adapter that exits or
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

**`code` (protocol 1.2), per adapter, optional.** `"code": {"<path>": "<sha-256 of the file, hex>"}` lists the files of the **code under test** (the files a report may point at). A path is relative to the adapter's
working directory, written with `/`, not absolute, and has no `..` and no empty segment; the tool refuses a `code` that is malformed (exit 2). When the tool starts the adapter it starts it in its own working directory, so a
path is relative to the directory the tool runs in (with `--adapter-parent` the two directories must be the same: the report reads the files from the tool's own). `sites` or `lines` declared with no `code` is a warning, and
the capability is treated as absent. The hashes say which version of the code a report points into; the report that prints a line of a file the tool reads (`--html`) checks the file against its hash, and drops
a site or range whose line is past the end of that file, with a note saying so (above, Trust).

### Capabilities

An adapter declares what it can do; a row is run only when the adapter declares what the row needs. A row the adapter cannot serve is reported
`error: <mode> rows are not supported by this adapter (it does not declare <capability>)` with **exit 2**, never a pass; `--skip-unsupported` reports it `skipped: ...` with **exit 3**
(a status of its own: a skipped row is neither a pass nor an error, and a script that wants every row run treats 3 as a failure, never as a pass).

| capability | meaning | needed by |
| --- | --- | --- |
| `snapshot` | `reset`, and `from`/`keep` on a step: the code's state can be saved and restored | `seq`, `fault`, `inter` |
| `points` | an item's `points` is honoured: the code's outside calls are reported (`record`) and the k-th can be failed (`{fail:k}`) | `fault`, `inter` |
| `fault` | a failed outside call surfaces in the code as the failure of that call, and the code's reply says what happened | `fault` |
| `lose` | an item's points may be `{lose:k}`: the k-th outside call is made and takes its effect, then the code sees it fail as if its answer were lost (needs `points` and `fault` too) | fault rows whose check declares `lost` |
| `late` | an item's points may be `{late:k}`: the k-th outside call times out before it takes effect, and the adapter makes it after the command (needs `points` and `fault` too) | fault rows whose check declares `late` |
| `stall` | an item's points may be `{stall:k,hangMs:t}`: the k-th outside call never answers, until the code gives it up or `hangMs` passes (needs `points` and `fault` too; an adapter that cannot see a wait being given up, as one over coroutines it cannot cancel, does not declare it) | fault rows whose check declares `stall` |
| `pause` | the code can be held before an outside call while another command runs, and resumed or given up (`start`, `resume`, `abort`) | `inter` |
| `changes` | an item may ask `"observe":"changes"`: the result carries what differs from the world the item started from, and the digest of the whole world (see The digest of a world) | optional; an adapter without it is never sent `observe: "changes"`: the tool leaves `observe` out and the result carries the whole world |
| `sites` | with `"sites":true` on an item whose `points` is not `"none"`, or on `resume` (with `observeCalls`), each call of `calls` carries `site`: the innermost frame of the caller that is in a `code` file (`{"file": <a key of code>, "line": <1 or more>, "function": <the adapter's text for the function>}`). A call with no such frame has no `site`. The tool only asks for it in the dry run of a report (`--where`, `--html`) | optional |
| `lines` | with `"lines":true` on an item, on `start`, on B's step while A is held, or on `resume`, the result carries `lines`: the lines of the `code` files that ran while that command (or, for a held run, that part of it) was answered, `{"<a key of code>": [[from, to], ...]}`, ranges inclusive, sorted and merged, files sorted, `{}` when none. It is a set of lines, not an order | optional |
| `fingerprint` | the code's own state, as a text, can be asked for: it keeps two states apart that look alike from outside | optional |
| `batch` | an adapter that serves `steps` with several items | optional; an adapter without it is sent one item at a time |
| `variants` | the `variants` op: the real inputs behind one command | optional |
| `test` | answers `test`: the text of a test, in the code's own language and harness, that fails while the code differs from the specification on the path the tool sends, and passes once it does not | optional; `replay --test` |
| `decide` | reserved | |

An adapter without `changes` is asked for the whole world each time. An adapter without `fingerprint` is run with the world as its only state, and the report says what that hides. An adapter without `variants` is run with each command alone.
`inter` rows (interleavings) need `snapshot`, `points` and `pause`: an adapter without `pause` gets the row reported not supported (exit 2, or skipped and exit 3 with `--skip-unsupported`), never run and never a pass.

### `open`

```
> {"id":2,"op":"open","adapter":"<name>","mutant":"<flag>"}      (mutant only when asked for)
< {"id":2,"ok":true}
```

Selects the adapter of the session, and the code mutant if any. The adapter builds a fresh instance of the code under test. An adapter or a mutant it does not serve is an error of kind `not-found`.
`observe`, `reset`, `steps`, `variants`, `start`, `resume` and `abort` before `open` are errors of kind `bad-request`. Another `open` replaces the instance and drops its handles.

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
**Which world.** The world is the committed state as another client of the code would read it: what an independent reader of the code's storage, started now, would see. It is the same view in every place the
protocol shows a world (`reset`, `observe`, an item's `observe`, the world of `parked`, of a call in `calls`, of `resume`), and the adapter reads it in the same way each time, on a thread that is not the one of a held
command: what a held command has done but not committed (an open transaction, an unflushed buffer) is not in it. The tool compares it with the specification's world, field by field; what `check.cue` excludes is not compared, and the tool says so in the report. The tool asks `observe` once, right after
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
| `now` | the instant of the specification's clock when the command is given (before it: an `advance` carries its target in `cmd`): the code's clock reads it. An integer from 0 to 2^31 − 1; another is `bad-request`. Every item and every `start` carries it, so an adapter never needs to know the instant a fresh instance starts at (the program's `bounds.clock[0]`, else 0) |
| `points` | `"none"`: run it. `"record"`: run it and report the outside calls it makes, in order. `{"fail":k}`: the k-th outside call (counting from 1) fails **before it reaches the outside**, and the command runs on from there as the code does. `{"lose":k}` (capability `lose`): the k-th outside call is made in full and takes its effect, and when it returns the code sees it fail as a lost answer gives (a timeout) instead of the result, and the command runs on from there as the code does. `{"late":k}` (capability `late`): the k-th outside call **times out before it takes effect**: the code sees the failure a timeout gives it (the same as for `{lose:k}`), and the command runs on. Once the command has returned, the adapter makes that call as the code made it (same arguments, not through the command's points), so its effect lands after the command and before anything else: before the result is observed, its fingerprint taken or its state kept, and before the next item. A late call that fails when it is made had no effect; that is not an error (the outside may refuse a call the code gave up on). The late call is not reported again in `calls`. `{"stall":k,"hangMs":t}` (capability `stall`): the k-th outside call **never answers**: it is held inside the code's own port, and the command runs on only when the code gives it up. The item is alone in its request; its retry comes in the next one. `hangMs` is the time the call is held, the most the code is given (`--hang-ms`, default 2000)
| `observe` | `false` when the world is not wanted after the command; `"changes"` when only what differs from the world the item started from is wanted, with the digest of the whole world (capability `changes`; see The digest of a world); absent: the whole world is |
| `fingerprint` | `true` when the code's fingerprint after the command is wanted |
| `keep` | `true` when the state after the command is to be kept: its handle comes back as `snap` |
| `sites` | `true` (capability `sites`) with `points` other than `"none"`: each call of `calls` comes with `site`, where in the code it was made from |
| `lines` | `true` (capability `lines`): the result carries `lines`, the lines of the code files that ran while the command was answered |
| `observeCalls` | `true` with `points: "record"`: each call of `calls` comes with `observe`, the world the code holds just before that call (see `pause`) |

A `create` command makes an instance of a machine (`input` are its starting fields, `state` a start state other than the initial one); `send` is an event from outside the system, `env` an event from the environment (a timer, a
callback, a message that arrives), and `advance` moves the clock to an instant.

A **result** is, in the order of the items, one object:

| field | meaning |
| --- | --- |
| `reply` | what the code answered: `{"kind":"applied"}` the command took effect; `{"kind":"refused","why":...}` the code declined it and changed nothing; `{"kind":"aborted","why":...}` the code gave the command up; `{"kind":"crashed","why":...}` the code failed. In sequential replay a command the specification applies must be answered `applied`, and one it refuses `refused`; any other reply (`aborted`, `crashed`) is a difference, reported with its `why`. In fault replay the reply to the failed command is the code's own, except that `applied` claims the command took effect, and the world must then be the specification's |
| `calls` | the outside calls it made, in order, `[{"label":"Port.method"}]`: present when the item asked for `points`. For a `{"fail":k}`, `{"lose":k}` or `{"late":k}` item they are the calls up to and including the failed (lost, or timed-out) one. With `observeCalls` each carries `observe` (the world just before the call), and `"pausable":false` when the code cannot be held before it (see `pause`); with `sites`, `site` too |
| `lines` | with `lines`: `{"<file>": [[from, to], ...]}`, see Capabilities |
| `injected` | the label of the call that was made to fail, whose answer was lost, which timed out and took effect late, or which never answered, when the item had `{fail:k}`, `{lose:k}`, `{late:k}` or `{stall:k,hangMs:t}` |
| `stall` | an item's points may be `{stall:k,hangMs:t}`: the k-th outside call never answers, until the code gives it up or `hangMs` passes (needs `points` and `fault` too; an adapter that cannot see a wait being given up, as one over coroutines it cannot cancel, does not declare it) | fault rows whose check declares `stall` |
| `leaked` | with `{stall}`: `true` when something of the command (a thread, a task) could not be ended within the bound after its stalled call was ended. The tool stops (exit 2): the code may still write |
| `observe` | the world after the command: present unless the item said `"observe":false` or `"observe":"changes"` |
| `changes`, `digest` | with `"observe":"changes"`: what differs from the world the item started from, and the digest of the whole world after the command (see The digest of a world) |
| `fingerprint` | present when asked for |
| `snap` | the handle of the kept state, when the item said `keep` |

Rules for an adapter:

- Items are run **in order**, and an item sees the state the one before it left when its `from` is `"current"`. A request is one atomic batch for the adapter: it answers once all the items have run.
- The outside calls of the code are the code's own: an adapter reports them by their **label** (`Port.method`; a label is the adapter's own text, chosen by the adapter, and `check.cue`'s `faults` name labels
  exactly as the adapter writes them, case included) as the code reaches each. `{fail:k}` makes the k-th reach fail **inside the code's own port**, by the code's own means (an exception
  of the port) at the moment of the call, before the call has its effect, **and the command runs on from there**: the code's own handling of the failure (a retry, a compensation, a crash) is what the
  reply and the world then show. An adapter does not decide that the command failed, and does not skip the command.
  A code that makes fewer calls than the dry run (`record`) reported is a nondeterministic code, and the tool says so (exit 2).
- `{lose:k}` makes the k-th reach run **whole** in the port (the real call runs, its effect lands), and when the real call returns the port raises the failure a lost answer gives the code (the port client's
  timeout; its type is the adapter's choice, per port) in place of the result, **and the command runs on from there**. The adapter does not decide the reply. If the real call itself fails, no answer was lost:
  `injected` is left out, and the tool then reports a nondeterministic code (exit 2), as for a call not reached. `lose: 0` is `bad-request`.
- `{late:k}` makes the k-th reach **not run**: the port raises the failure a timeout gives the code (the same type as for a lost answer) before the real call, and **the command runs on from there**; the real call is
  kept, and the adapter makes it when the command has returned (a hand-over the port gives its holder), with the arguments the code gave it, before it observes the world, takes the fingerprint or keeps the state.
  The adapter does not decide the reply. A late call that fails when it is made is left alone: nothing landed. `late: 0` is `bad-request`.
- `{stall:k,hangMs:t}` holds the k-th reach **inside the port, unanswered** (not failed, not made): the code's own handling decides what happens next. When the code gives the call up by a deadline of its
  own that **cancels** it (a timeout that interrupts or cancels the call), the call is ended and the result says `stall: "cancelled"`. When the code stops waiting without cancelling it, the command runs on, and when it has
  returned the adapter ends the call (it raises in whatever still waits) and says `"abandoned"`. When the code is still waiting after `hangMs` milliseconds the adapter ends the call and says `"hung"`; the command then
  ends as the code lets it (reply `crashed` or any other). A held call is never made: nothing of it lands. After the call is ended the adapter waits, for at most `hangMs`, for what the call held to leave the port, and says
  `leaked: true` when it did not. What it waits for differs by adapter and is part of its limits: the JVM host waits for the thread held in the port to leave it (what the code's thread then does,
  its later writes included, is not watched), the Python host waits for the task of the command (a write the task makes before it ends is seen). A call the code gave up but whose command keeps running past `hangMs`
  is reported `hung`: the adapter judges the wait by the command's return, not by the call's end. An adapter that cannot hold a call (a call that does not yield, or a coroutine it cannot see being cancelled) does not declare `stall`; one that is asked for it anyway answers
  `unsupported`. `stall: 0`, a `hangMs` that is not a whole number of 1 or more, or an item that has `stall` without `hangMs` is `bad-request`.
- **The calls of a failed run are the dry run's.** The tool holds the calls of the dry run of the same command from the same state, and requires the `calls` of the `{fail:k}` item to be its first k labels
  (the failed call included) and `injected` to be the k-th. Anything else (no calls, other calls, fewer than k) is an error of the adapter (exit 2). The same holds for a `{lose:k}` or a `{late:k}` item: its `calls` are
  the dry run's first k and `injected` is the k-th; so are those of a `{stall:k,hangMs:t}` item. A declared label that no call within the search
  carried, so that it was never made to fail, is exit 2 naming it, even where another label was: a misspelt label must not pass for a check.
- A command is run **whole**: after `refused` the state is the one before; after `crashed` it is whatever the code left, and the observation shows it.
- `release` (optional, on a `steps`) lists handles the tool will not use again; the adapter drops them. It takes effect after the items have run. A handle the adapter does not hold is ignored.
- An item whose `from` is a handle the adapter does not hold is an error of kind `not-found`; an item that is out of range (`now`, `fail`, `lose`, `late`, `stall`, `hangMs`, a key outside 32 bits) is `bad-request`, and the message names the item.
- The reply to `steps` has exactly as many results as there are items; a `steps` with no items is answered `{"results":[]}` (and does its `release`).
- A command's `key` is an integer of 32 bits.

The tool batches: it sends the commands of a window of its search in one `steps` (up to 192 items, or the adapter's `maxItems`) so that the pipe is crossed once for many commands.
It sends the next window before it has judged the results of the last, and always has **one request** outstanding.

### The digest of a world

With the capability `changes` an item may ask `"observe":"changes"`. The result then carries, in place of `observe`:

```
"changes":{"rows":{"order/1":{"state":"paid","fields":{...}}},"removed":["order/2"],"outboxAdded":[<entry>],"outboxRemoved":[<entry>]},"digest":"<64 hex digits>"
```

- `rows` has the rows added or changed since the world the item started from, each in full (state and all its fields); `removed` the refs of the rows that are gone; `outboxAdded` and `outboxRemoved` the outbox
  entries (as in `observe`) that are in the world after and not before, and before and not after, counted as a multiset (an entry twice is added twice).
- **The world the item started from** is the world the code showed when the state the item starts from was last observed: for `from` a handle, the world observed when that handle was kept (`reset`, or an item or
  a `resume` with `keep` and an observation); for `"current"`, the world observed after the previous item of the request, or by the last `reset`, `observe`, or resume of the request before. The tool asks for
  `changes` only where it holds that world; where it does not (the first item after a held run's `start`, an item after one that did not observe, a handle that was kept without one), it asks for the whole
  world. An adapter answers `bad-request` to `changes` it has no world to be relative to.
- `digest` is **the SHA-256 of the canonical text of the whole world after the command**, in lower-case hexadecimal, **computed by the adapter from the whole of the code's state**, not from the world it
  last said and the changes it has made since. The tool holds the world of each live handle, applies the changes to it, computes the digest of the result with the text below, and compares: a difference is
  exit 2 (the changes are not what the code's state differs by). A held run's `start`, B's step and the world of `calls` are always whole worlds.

**The canonical text of a world** is bytes of UTF-8: first one line for each row, ordered by the ref (`<machine>/<key>`) as text, and then one line for each outbox entry, the lines ordered as text. A line ends in
a line feed (`\n`); its parts are separated by a tab (`\t`); text is ordered by UTF-16 code units, as `Array.prototype.sort` and `String.compareTo` do. Fields are ordered by name the same way, and a field
that is absent (null) is left out.

```
row:    "R" <ref> TAB <state> { TAB <field name> "=" <value> } LF
entry:  "O" <ref> TAB <effect> { TAB <field name> "=" <value> } LF            (the payload's fields)
value:  a decimal integer without a sign for 0 or more, "-" and digits for less, or "true" or "false"
```

An empty world is the empty text; its digest is `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`. Two test vectors (the repository holds them as cases on both sides, and the
adapter's own tests must reproduce them):

```
world   {"rows":{"m/2":{"state":"b","fields":{"n":5}},"m/10":{"state":"a","fields":{"ok":true,"n":-3,"x":null}}},
         "outbox":[{"ref":"m/2","effect":"charge","payload":{"amount":7}},{"ref":"m/10","effect":"charge","payload":{}},{"ref":"m/2","effect":"charge","payload":{"amount":7}}]}
text    Rm/10 TAB a TAB n=-3 TAB ok=true LF
        Rm/2 TAB b TAB n=5 LF
        Om/10 TAB charge LF
        Om/2 TAB charge TAB amount=7 LF
        Om/2 TAB charge TAB amount=7 LF
digest  970baf354f3b5da1cccdfb077a4a313d29042e12690476921e763878da752d84
```

(`m/10` is before `m/2`: the refs are ordered as text. `x` is absent. The entry that is in the outbox twice is two lines.)

### `release`

```
> {"id":7,"op":"release","snaps":[2,3]}
< {"id":7,"ok":true}
```

Drops snapshot handles that are no longer needed. The adapter's memory is bounded by the handles the tool still holds. A handle that is not held (never given, or already released) is ignored: the reply
is `{"ok": true}`. An item that names a released handle in `from` is `not-found`.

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
> {"id":9,"op":"start","run":1,"from":3,"cmd":<A>,"variant":"","now":0,"park":2,"hangMs":2000}
< {"id":9,"run":1,"parked":{"label":"Port.b","call":2},"observe":{"rows":{...},"outbox":[...]}}
> {"id":10,"op":"observe"}
< {"id":10,"observe":{"rows":{...},"outbox":[...]}}   the world the start showed
> {"id":11,"op":"steps","items":[{"from":"current","cmd":<B>,"variant":"","now":0,"points":"none"}]}
< {"id":11,"results":[{"reply":{...},"observe":{...}}]}
> {"id":12,"op":"resume","run":1,"fingerprint":true,"keep":true,"observeCalls":true}
< {"id":12,"run":1,"finished":{"reply":{...},"calls":[{"label":"Port.b","observe":{...}}],"observe":{...},"fingerprint":"...","snap":4}}
```

**`start`** (`run`, `from`, `cmd`, `variant`, `now`, `park`, `hangMs`) restores the code to `from` (a handle, or `"current"`), sets the clock to `now`, and runs A on a thread, task or coroutine of its own until its `park`-th outside
call (counting from 1) is reached. **Every reply to `start` and to `resume` carries `run`, the number of the request, a `hung` reply included**; a reply without it, or with another, is exit 2. The reply is one of:

- `{"run": n, "parked": {"label": "<the call's label>", "call": k}, "observe": <world>}`: A is **held before the k-th call**. The guarantees are these, and the tool checks the ones it can (see Trust):
  the call has **not been made** and none of its effects is visible, in the code or in the world `observe` shows; the calls before it have been made, as in the dry run; A makes no progress and holds
  whatever it holds (a lock, a transaction, a connection) until it is resumed or given up; `label` is the label the dry run reported for that call and `observe` is the world the dry run reported just before it.
- `{"run": n, "finished": {"reply": <reply>, "calls": c}}`: A ended having made `c < k` calls, so it was never held. This is **an error of the run (exit 2)**: the same command from the same state made fewer calls than in the
  dry run, so the code is not deterministic and the replay cannot say anything.
- `{"run": n, "hung": {"who": "A", "afterMs": t, "leaked": false}}`: A neither reached the call nor ended within `hangMs` (see Hung). The run is over.

**Lines of a held run (capability `lines`).** With `"lines":true` on `start`, `parked` (and `finished`) carries `lines`: the lines A ran **up to the call it is held before**. B's step while A is held, with `"lines":true`, carries
the lines B ran. `resume` with `"lines":true` carries `lines` in `finished`: the lines A ran **after** it was resumed, and in `finished.b` the lines B ran after A (when B was blocked). The three are disjoint segments of the pair, not
one set. Tracing ends with the run, a `hung` or an `abort` included. An adapter whose record of lines is not per command may leave `lines` out of a part it cannot tell from the other command's: when B was blocked, the JVM lines host leaves it out of `finished` and `b`. The report says that part is not reported.

**Which world.** The world of `parked`, of each call of `calls` and of every `observe` while a run is held is the committed state as another client of the code would read it (see `observe`): the adapter reads it on a
thread that is not A's, in the same way each time. What A has done and not committed is not in it.

**Which calls are A's.** A call belongs to A when A's command makes it: on the thread, task or coroutine A runs on, or on one that command starts and waits for. Calls are counted in the order they reach their port;
those of parallel tasks of A are counted in the order they reach it, and an adapter whose runtime does not order them MUST hold A before the k-th call in that same order every time (the dry run and the held run
must agree, or the replay says the code is not deterministic: exit 2). A call B makes is never A's: B runs with `points` `"none"`, nothing of it is counted, held or reported, and a port B shares with A runs as it does for
any command. **No failure is injected into a held run**: neither `start` nor B's step carries `{fail:k}`, `{lose:k}`, `{late:k}` or `{stall:k,hangMs:t}`, and an interleaved row never mixes with a fault.

**While a run is held** the tool sends: `steps` for B (one item with `"from":"current"`, `"points":"none"`, no `keep`, `observe` `false` or absent; the code is in the state A's partial run left, with no restore), optionally
`observe` (it must show the world `parked` showed), then exactly one `resume` or one `abort`. `reset`, `open` and a second `start` are `bad-request` while a run is held, as is a `steps` of anything but that one item,
and a `release` of the handle the held run was started from (`from`), which the run's state may still need: the adapter keeps it and answers `bad-request`. `release` of another handle, `variants` and `bye` may come
(`bye` gives the run up first). **The tool alone decides the order**: the adapter never resumes, gives up or runs anything on its own, apart from unwinding after a `hung` reply and when the tool ends. At most one run is held. A `resume` or `abort` that names a run that is not held (never started, finished, or given up) is `not-found`.

**B's reply** is one of: `{"results": [<result>]}`, B's item run to its end, with `observe` (the world while A is held: the *midpoint*), or `{"blocked": {"afterMs": t}}`: B made no progress for `hangMs` while A was held. A command
that waits for a lock, a row or a connection A holds is not hung: it is **blocked**, and is left waiting. The tool then sends `resume` (never `abort`); see below. A `hung` is never B's reply to a `steps`.

**`resume`** (`run`, and `observe`, `fingerprint`, `keep` as an item has them, and `observeCalls`; `observe` is `false` or absent, never `"changes"`, which is `bad-request`: the world after a held run is always whole) lets A make its call and go on to its end. The reply is `{"run": n, "finished": <result>}` with A's `reply` and what was asked of the
world after A. With `observeCalls: true` the result carries `calls`, the outside calls A made **from the one it was held before on**, each with `observe`, the world just before it (the first is the held call, and its world is
the world B left; the world A was held in, when B was blocked); the tool checks the first label and that world, and that there is at least one call (it does not require the total of the dry run: what B did can change
the path of A). When B was blocked the result also carries `b: {"reply": <reply>}`: B's reply, B having ended after A (A's `reply` first, B's `b` second), and no `b` otherwise. The reply is `{"run": n, "hung": ...}` when
nothing goes on (see Hung). The code is then in the state both commands left, and a kept state is a handle like any other (`from` of a later item). `resume` MAY carry `reply`, reserved for `decide` (the outcome the tool
would have the held call return): this version never sends it, and an adapter that does not declare `decide` ignores it.

**A blocked pair** is judged as the serial order A;B and no other (B ended after A): its replies and its world must be that order's, and there is no midpoint, so no row's `stays` is judged on it. A lock that serialises
the two commands is therefore a conforming code, and a hang is **only a pair that makes no progress after A was resumed**.

**`abort`** (`run`) gives a held run up: A leaves its call **without making it** (and without effects of what it was to do next), releases what it holds, and ends. The reply is `{"run": n, "ok": true}`, with `"leaked": true`
when a thread of the run could not be ended, or a command went on running after it was cancelled (it swallowed the cancellation and wrote). The code is then in an unspecified state: the tool restores a handle (`from`) or sends
`reset` before it runs anything else.

**When `abort` is sent.** The tool sends `abort` whenever it stops with a run held: an error of the row or a check that fails after `start` (the held world is not the dry run's, the label is another, the adapter
shows another world to `observe`). It sends it for no other reason, and never after a `hung` reply (the run is over). After `parked` and B's reply (`results` or `blocked`) it sends `resume` for every run of a search (the pair is
judged on what both commands left); an adapter holds A until it is told.

**A finishes before the point.** The adapter says so in `start`'s reply (`finished`, above) and holds nothing. It does not hold A at the last call it made instead: the tool asked for the k-th.

**Hung.** `hangMs` is a whole number of milliseconds, 1 or more, in `start`: **the time the adapter waits for a command to make progress**, in each place it waits: for A to reach its call, for B to end, for A to end after `resume`, for B to end
after A (when it was blocked). The adapter uses that time for its waits on progress, none of its own (absent: 2000), and the tool sends a time with twice it, plus the unwind time, plus 100 ms, less than the time a request has (see Time and size: a `resume` may wait for A, then for B, then unwind both). The unwind time is max(`hangMs`, 1000 ms): what the adapter gives a cancelled or finishing command to end before it calls it kept-running. These bounds are
so that the adapter answers before the tool's limit and a slow command is not taken for a stuck one. **A command that does not make progress is a finding, never a hang of the tool or an error that hides it.** The adapter answers
`{"run": n, "hung": {"who": "A" | "B", "afterMs": t, "leaked": false}}` in place of the reply of that request, **after** it has unwound the run: a held A is released from its call, by cancellation of the thread, task or
coroutine in a way that cannot be caught as an ordinary failure of the command (it leaves the code's ports and its locks), then the threads are interrupted and joined, A before B. The two commands that wait for each other
(a real deadlock of the pair at that point) are `who: "A"`: A does not end after it was resumed. No thread of the run is left; `leaked: true` says that one could not be ended, or that a command went on running after it was
cancelled (a thread alive, or the code's state written after the unwind): **the tool then stops with an error naming the command, and does not go on with a world that may be written after the run was given up**. A `hung` that is not
leaked is a finding: the tool reports the pair and the point (`HANG`, exit 1) and goes on with nothing held. An adapter that does not answer at all is ended by the tool when the request's time is out (exit 2, naming the step, the pair and the point).

**Runtimes without threads.** An adapter that cannot stop a running command (a single-threaded runtime) can hold only the commands that wait at an asynchronous call. It declares `pause`, and answers `"pausable": false` on each *call* of
a dry run (`observeCalls`) it cannot hold a command before: `pausable` belongs to a call, not to a label, so the same label may be holdable at one call and not at another. A call it cannot hold still carries `observe` (the world
before it is known; only A cannot be held there). The tool does not run those points: it counts them, names them (`(N pruned, the adapter cannot hold a command before them: Port.label xN, ...; declared in check.cue unpausable)` in the counts
line of the report) and never counts a pair at them as run. **A row in which a call was not held is not decided** (exit 2, naming the labels) unless `check.cue` declares the labels in `unpausable`, as it declares `aborts`; a declared one is counted
and named in the report, and a difference found elsewhere is a difference all the same. A row with no point left to run is exit 2: nothing was interleaved, so the row proves nothing.

**`observeCalls` with `{fail:k}`.** The calls are those up to and including the failed one, each with the world just before it (the failed call's world being the one before its failure), as a `record` run would have them. With `{lose:k}` and `{late:k}` the same: the world of the lost (or timed-out) call is the one before the call was made.

**What the tool checks** of a held run: see Trust. **What the tool then does** with the two ends and the midpoint is its own: serial orders, replies, `stays`, the sequential search from the state the pair left, and the declared
give-ups (`aborts`) of a command that lost the race (an env writer, or a `send`), which it counts and names; a command that gives up where `aborts` does not name its event is a difference.

### `test`: a failing test of the difference (capability `test`, protocol 1.3)

```
> {"id":9,"op":"test","adapter":"cancel-v1","mutant":null,"scenario":{...}}
< {"id":9,"test":{"file":"test_spectron_cancel_v1_inter.py","text":"..."}}
```

`replay --test <file>` asks for this once the replay found a difference, after the report is made and before `bye`. The tool sends it only to an adapter that declares `test`, and never while a run is held (an adapter answers
`bad-request` then, and for a scenario that is malformed). The adapter writes a test in the code's own language and harness that **fails while the code differs from the specification on the path the scenario names, and passes once it does not**. `schema/adapter.cue`
has `#TestScenario`, `#Test` and `#TestReply`.

The scenario (every key is always there, unless marked optional; every world is canonical: excluded fields and nulls left out, the rows by reference, the outbox one entry per copy, ordered):

| field | meaning |
| --- | --- |
| `kind` | `seq`, `fault` or `inter` |
| `title` | one line: `cancel-v1 against cancel, rules v1 (flows/cancel/cancel.json), interleaved` |
| `found` | the report's first `Difference: ` line, without the prefix |
| `program` | `{path, sha256}` of the specification |
| `exclude` | `{"<machine>": ["<field>", ...]}`: the fields the comparison leaves out (`check.cue` `observe.exclude`), sorted |
| `steps` | `[{cmd, variant, now, reply, text}]`: for `seq` the whole path, for `fault` and `inter` the prefix. `now` is the specification's clock before the step, `reply` what the specification answered (`applied` or `refused`), `text` the command as the reports write it |
| `world` | `seq` only: the specification's world after the last step |
| `fault` | `fault` only: `{cmd, variant, now, text, how, label, occurrence, call, rule, spec, before}`. `how` is `fail`, `lose` or `late`; `label` and `occurrence` name the call (the occurrence-th call to `label` of the command's dry run), `call` its position among all calls; `rule` is `unchanged` or `retryable` (a lost answer and a late effect are `retryable`); `spec` is `{reply, world}`, what the specification answers the command from `before` and the world it leaves (`before` itself when it refuses) |
| `pair` | `inter` only: `{a, b, now, park, label, causal, hangMs, outcomes}`. A side is `{cmd, variant, text, mayAbort}` (`mayAbort`: its event is one the check declares may be given up on); A is held before its `park`-th outside call (`label`); `causal` says B answers an effect of A, so only the order A;B is serial; `hangMs` is the time a command may make no progress (what the replay ran with: `--hang-ms`, default 2000); an outcome is `{name, a, b, world}` with `a` and `b` one of `applied`, `refused`, `aborted`, for each case of which commands ran (`A;B`, `B;A` unless causal, `A alone (B did not run)`, `B alone (A did not run)`, `neither (both did not run)`) |

What a test does is the same in every adapter library. A world is compared on the canonical JSON of the observation (excluded and null fields dropped, rows as a map, the outbox a multiset); a reply is compared on its kind only.

- **seq:** each step runs with its `now`; its reply must equal `reply`, else the test fails naming the step. After the last step the world must equal `world`.
- **fault:** the prefix runs as in `seq`. Then the test takes a snapshot, runs the command with the points recorded, and restores. `k` is the index of the `occurrence`-th call to `label`; if there is none, the test fails: `the code no longer makes call <occurrence> to <label>: this test no longer applies; delete it`. The command runs with `fail`, `lose` or `late` at `k` (for `late`, the call is made after the command). If the reply is `applied`, `spec.reply` must be `applied` and the world must equal `spec.world`. Otherwise, with `rule` `unchanged` the world must equal `before`; with `retryable` the command runs again with no injection, its reply must equal `spec.reply` and the world must equal `spec.world`.
- **inter:** the prefix runs as in `seq`. A starts with the library's pause at `park` (if A finishes first, B runs after it); B runs and A resumes. A command that makes no progress for `hangMs` is a failure (`A made no progress for <hangMs> ms`). The outcomes kept are those whose `aborted` replies match the commands that did not run; an `aborted` reply from a side without `mayAbort` is a failure. If B was blocked, `B;A` is dropped. The test passes when an outcome has both reply kinds and the world; otherwise it fails, listing what the code did and each allowed outcome.

The reply is `{"test":{"file":"...","text":"..."}}`: `file` matches `^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$` and `text` is a non-empty string of at most 1 MiB; a reply that is not that is an adapter error (exit 2). Errors: `unsupported` (this generator exports
no test of that kind: the tool writes no test and says why), `not-found` (no such adapter or mutant), `bad-request` (a run is held, or the scenario is malformed). Which build a test runs on is the library's own: `SPECTRON_TEST_ADAPTERS` (Python) or
`-Dspectron.test.adapters` (JVM) is `from=to[,from=to]`, `from` is the bare adapter name (never `name~mutant`), and a test exported from `from` runs on `to`, whole: a substituted build drops the mutant; a project fixes its code under the same name, and `run.sh` uses this to show the fix. Not exported yet: a command that made no progress
(`HANG`), a stalled call, a difference in the sequential suffix after a pair (`SUFFIX`) and a row that left a stays state while A was held (`STAYS`).

### Reserved: `decide`

An op of decisions about outside calls is reserved for a later version. This version of the tool does not send it, and an adapter answers it, and any op it does not know, with an error of kind `unsupported`.

## What the tool decides, and what the adapter does

| the tool | the adapter |
| --- | --- |
| the specification's world and its kernel | runs the code through its real entry point |
| which commands are tried, from which state, and in which order | tells what the code did, and nothing it did not do |
| the shortest sequence to a difference | takes and restores snapshots |
| which outside call fails, and when (before it reaches the outside; after it took effect, its answer lost; timed out before it took effect, its effect landing after the command; or never answered) | fails it, loses its answer, makes it late, or holds it, when told |
| which pairs of commands are interleaved, and before which outside call | starts A, holds it before that call, runs B, resumes or gives A up |
| what a pair that was interleaved must have left (serial orders, replies, `stays`, the give-ups declared) | says what the code holds at the point, after B, and after A |
| what the world must be after a failure (`unchanged`, `retryable`; for a lost answer or a late effect, `retryable`; for a stalled call the label's own, once the code gave it up), and the retry | |
| the comparison, the report and the verdict (exit 0 conforms, 1 differs, 2 not decided) | |

Exit status 2 is the tool's: the adapter broke the protocol, died, hung, was not deterministic, or does not support the row. It is never a pass. Exit status 3 is a row skipped on request
(`--skip-unsupported`): it is never a pass either. A search in which no command was replayed, or in which a declared fault was never injected, or a declared lost answer or late effect never left a trace, or a stalled call was not ended, is exit 2: a row that tried nothing proves nothing.

## Writing an adapter

[docs/adapters.md](adapters.md) walks through one, the Python adapter in [adapters/python](../adapters/python), step by step. In short:

1. Open the files named by `SPECTRON_ADAPTER_REQUESTS` (read) and `SPECTRON_ADAPTER_REPLIES` (write) if they are set, else use stdin and stdout. Read a line, answer it with one line, flush after each.
   Print nothing else on the channel; the code under test may log to stderr, and to stdout on pipes (on stdio, point the process's stdout at stderr once the protocol has its own copy of the descriptor).
   End when the tool does (watch your parent: a thread that polls it works even while the code under test blocks the rest of the process), and within two seconds of `bye`.
2. Answer `hello` with `protocol: "spectron-adapter/1"` (`"spectron-adapter/1.1"` if you declare `lose`, `late` or `stall`, `"spectron-adapter/1.2"` if you declare `sites` or `lines`, `"spectron-adapter/1.3"` if you declare `test`) and the names, capabilities and mutants you serve, `program` as you were given it, `sources` for the files you are made of, and `maxItems` and
   `itemTimeoutMs` if you have limits. Declare only what you do: `snapshot` and `points` and `fault` for sequential and fault rows, `lose` for fault rows whose check declares `lost`, `late` for those that declare `late`, and `stall` for those that declare `stall` (only if your code's calls yield, so a deadline can give them up).
3. Keep one instance of the code under test. `reset` rebuilds it. A snapshot is any value from which the state can be restored (a copy, an id into a store, a database savepoint): hand out integers.
4. For each item: restore `from` unless it is `"current"`; set the clock to `now`; run the command through the code's real entry point (the one a service's request would reach), with its outside ports wrapped so that
   each call reports its label and the k-th can fail inside the port, run and have its answer lost, or time out and be made after the command; map the result to a `reply`; read the code's state back into `observe`.
5. For interleavings: wrap the outside ports so that the k-th call of the command being run **blocks before it is made** (a hand-over at that point, not a sleep), run A on a thread of its own, give B a thread, answer `hung`
   when either makes no progress, and unwind a held A by cancelling it at its call (an `Error` that no `catch (e: Exception)` of the code converts into a reply), never by interrupting it alone.
6. Keep the code deterministic: the same command from the same state gives the same reply, calls and world. The tool checks what it can, and ends with exit 2 where the code is not.

A runtime that can hold a command only at some of its outside calls (an event loop holds a command at an `await`, never inside a synchronous call) reports the others with `"pausable": false` in `observeCalls`; the
row then declares them `unpausable` in `check.cue`, and the report says so. A command that blocks a single-threaded runtime in a synchronous call cannot be answered `hung` by that runtime: the parent watch
ends the adapter, and the run is exit 2.

## The conformance kit

`spectron adapter-test --adapter-cmd "<command>" [--adapter <name>] [--program <program.json>] [--adapter-channel pipes|stdio] [--adapter-timeout <ms>] [--hang-ms <ms>] [--only <check>,<check>]` runs a scripted session against the adapter
and prints one line per check: `ok`, `FAIL` with the message that was wrong, `n/a` for a capability the adapter does not declare (one it declares and the kit cannot exercise is a `FAIL`), `warn` for what this document calls a warning. Exit 0: every check passed (an `n/a` is not a
failure, and not a pass). Exit 1: a check failed. Exit 2: the kit could not run (no command, a program it cannot read, an adapter it cannot start, a check `--only` names that it does not have, or no check run). Without `--program` the commands come from a small built-in
program (one machine of four states); with it, from that program's own initial world, so the code behind the adapter is the one the program is about.

It checks the handshake and the versions; that the capabilities declared are honest (what is not declared is answered `unsupported`); reset determinism; that every observation is typed (integers within 2^53 − 1 written
without a fraction or an exponent, booleans, no `null`, no string); that `changes` applied to the world an item started from make the whole world, and that the `digest` is the SHA-256 of that world (the kit has
the test vectors of The digest of a world); `steps` batching (up to `maxItems`), `keep`, `release` and `from: "current"`; the `calls` of a dry run and of a `{fail:k}` run (the first k, `injected` the k-th, and, when
the run says `applied`, the world the same command leaves without the failure); the same of a `{lose:k}` run (check `lose`), and that what it leaves in the outbox beyond the failure before the call is
what the command adds without a failure (the call was made once), with a warning when a lost answer leaves the world a failure before the call leaves at every call tried; the same of a `{late:k}` run (check `late`: the late call is made once, after the command); the same of a `{stall:k,hangMs:t}` run (check `stall`: the calls, `injected`, the way it ended, no leak, a `hung` only after `hangMs`, and a state from the same handle afterwards that is what it was: nothing wrote after the run ended, with a warning when a stalled call left the world a command with no failure leaves at every call tried); the held run (`start`, `observe`, B's `steps`, `resume` with `observeCalls`, `abort`, the errors while a run is held); the error kinds of bad requests; that the adapter ends after `bye`,
when its input closes, and when the process that started it is killed; and that nothing but protocol lines is on the channel. For an adapter that declares `code`, it checks that every path is well formed, and, for `sites`, that each call of a record run carries a `site` in a file of `code` (or none) and that the same run gives the same sites; for `lines`, that the lines of a run are named files of `code`, sorted and merged, the same for the same run, and that the three segments of a held run (up to the park, after the resume, B's) are each answered.

**What the kit cannot establish.** It talks to the adapter and compares the adapter with itself. It cannot see the code under test, so it cannot tell that the adapter really calls that code: an adapter that
answers from a recording, skips a command, or reports a dry run's calls for a failed run is consistent with itself, and passes (see Trust). It cannot tell that what the adapter observes is the code's state, that a
held command is really held at an outside call, or that a `blocked`, a `hung` or a leak is told when it happens: it checks that the replies are consistent with each other. The adapter stays trusted code,
reviewed and pinned like the specification. A pass says the adapter speaks the protocol; it says nothing about the code. The reference adapters, the JVM host and the Python adapter, pass it on every run of `run.sh`.

## A worked transcript

[docs/transcripts/seq-defect.txt](transcripts/seq-defect.txt) is a sequential replay of a four-state chain against a scripted adapter whose code never takes the last event: the handshake, `reset`, the
first window of commands (kept, with fingerprints), the next windows, the replay of the shortest sequence that differs (`from: "current"`, without keeps), and `bye`.
[docs/transcripts/fault-retryable.txt](transcripts/fault-retryable.txt) is a fault replay: for each state, a `steps` of dry runs (`"points":"record"`) reports each command's outside calls, then a `steps` of items with
`{"fail":1}`, each followed by the same command again as `from: "current"` (the retry that `retryable` asks for).
[docs/transcripts/fault-lost.txt](transcripts/fault-lost.txt) is a fault replay of a check that also declares `lost`: after each `{"fail":1}` item and its retry comes the same command as a `{"lose":1}` item (the call is
made and takes its effect, then the code sees it fail) from the same handle, and its retry from `current`.
[docs/transcripts/fault-late.txt](transcripts/fault-late.txt) is the same for a check that declares `late`: the `{"late":1}` item (the call times out before it takes effect, and is made after the command), and its retry.
[docs/transcripts/fault-stall.txt](transcripts/fault-stall.txt) is the same for a check that declares `stall`: the `{"stall":1,"hangMs":100}` item alone in its request (the call never answers; the code's deadline gives it up, and the result says how), and its retry in the next.
[docs/transcripts/inter-park.txt](transcripts/inter-park.txt) is an interleaved replay of a one-state program: the dry run of A with the worlds before its calls, `start` with A held before its first call, B's `steps` beside it, `resume`, and `bye`;
[docs/transcripts/inter-hang.txt](transcripts/inter-hang.txt) is the same pair against an adapter whose B blocks on what A holds: the `hung` reply, and the run ended.
[docs/transcripts/seq-test.txt](transcripts/seq-test.txt) is a sequential replay asked for its failing test (`--test`): the same session as seq-defect, then the `test` request with its scenario and the `test` reply, before `bye`.
