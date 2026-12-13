# HOWTO

## Adding a flow

A flow is one slice of an app: a specification (CUE), what to compare with the code, an adapter that runs the real use case, optionally some
traces, and the rows that say what should hold. Use `flows/cancel/` as the worked example (an order cancellation: one machine, other writers,
a suspend variant) and `flows/signup/` for a flow with two machines.

Paths below are relative to the repository root; run everything from there.

### 1. The specification

Write the flow as a `#Flow` (`schema/flow.cue`) in `flows/<flow>/<name>.cue` (`<flow>.cue` for a flow with one rule set): `flow: #Flow & {...}` and `lowered: (#Lower & {"flow": flow}).out`. Each machine has a `chart` (a pronto machine, `mecha.#Machine`: states, `on`, `setup` with `version`, types as `#Int`/`#Bool` shapes and the guard contracts) and the overlay beside it (`key`, `spawnedBy`, `startIn`, `optional`, `env`, `reads`, `guards`, `actions`). The lowering produces the `#Program` (`schema/program.cue`) the kernel reads; `flows/cancel/cancel.cue` is the worked example. `flows/signup/v1-keyed.cue` is the worked example for two machines (a spawn, sends, a read with `orderBy`); a flow with several rule sets writes one source per set (`v2.cue`), shared parts in a file of their own that each source names in a `// with: <file>.cue` line (`shared.cue`), or a patch file that changes a source (`v1.patch.cue`: its first line is `// patches: v1-keyed.cue`, and it lowers to `v1.json`). Every program is generated: the JSON is never edited by hand.

- **A machine** is a pronto chart (XState-shaped; the overlay adds what the chart cannot say): `config.states` with `on: <event>: [{target, guard?, actions?}]` (guarded moves are tried in order),
  `setup.types` (context fields typed `int`, `bool` or `int?`, input, events; in a `#Flow` the key field is the overlay's `key`, and `int?` is `optional`), `setup.guards`, `setup.actions`.
- **Events have a tier.** `outside`: what the flow's own code receives (the commands you replay). `inside`: only another machine's `send` delivers it.
  `env`: a move another writer makes (the rest of the row's life); it is a declared arrow, so "someone else moved it" has a meaning, and
  properties and traces can tell it from a forbidden move.
- **Guards** are data, not code: `{field: f}`, `{event: f}`, `{exists: read}`, `not`, `all`, `anyOf`, and `{cmp: [op, a, b]}` with op one of
  `< <= == != >= >` over `"$event.<f>"`, `"<own field>"`, `"<read>.<f>"`, `"$now"` or an int. `cmp` compares ints (an instant is an hour);
  an absent (`int?` not set) operand makes it false for every operator. No arithmetic.
- **Guards as rules.** A machine may instead name a rules file (`rules: "flows/<flow>/rules.js"`, a path from the repository root) and leave a guard without a `spec`: it is the function of that file named like the guard (`rule: "<name>"` names another), written the way a pronto app writes a rule, and what it reads is the chart's own contract for the guard (`chart.setup.guards.<name>.reads`). docs/reference.md ("Guards written as pronto rules") says how, what decides their truth and what it costs; the schema refuses a guard that has neither a `spec` nor a rules file, and a read that is not a payload field.
- **Bounds** (`bounds`): instances per machine, the clock values, and `values: {<field>: [ints]}` for each int input or payload field the replay
  enumerates. Put the boundary of a comparison in the values (cancel: `shipped_at: [1]`, `canceled_at: [0, 1, 2]`: before, at and after it),
  or a wrong `>=` for `>` cannot be told apart. An `int?` input or payload field is enumerated absent first, then with each value.
- **Properties** say what must always hold (`stays`, `effect ... max`, `tracesTo`, `fresh`). Check 1 explores every world within the bounds.
- **Coverage**: `coverage: <machine>: "partial"` when the flow only ever sees a slice of a row's life (a state it does not own is "not covered", not
  a violation).

Export and vet (the commands are in `flows/README.md`):

```sh
cue export schema/program.cue schema/flow.cue flows/<flow>/<name>.cue -e lowered --out json -f -o flows/<flow>/<name>.json
cue vet -c -d '#Program' schema/program.cue flows/<flow>/<name>.json
spectron where --program flows/<flow>/<name>.json --out flows/<flow>/<name>.pos.json --complete flows/<flow>/<name>.cue flows/<flow>/shared.cue   # the positions `--where` reads: every CUE file the flow is made of, and its rules files; commit it with the program
cue vet -c schema/program.cue schema/flow.cue flows/<flow>/<name>.cue   # a chart, a guard, an action, a state, or a spawn, send, read or property naming a machine, event or field that does not resolve is an error (flows/README.md says what vet catches)
./run.sh        # step 1 vets every flows/<flow>/*.cue that holds a `#Flow` (and every patch), and fails when the committed JSON differs from its export; no edit of run.sh is needed
```

### 2. The overlay: what to compare, and the rows

`flows/<flow>/check.cue` (more files may be added as `check.<slice>.cue`; `run.sh` loads `check*.cue` together):

```cue
package spectron
check: #Check & {
	flow: "<flow>"
	spec: "<flow>.json"
	// observe: every context field of every machine is compared. Leave one out only if no read, guard, action, cmp or property names it.
	replay: {depth: 99, interleave: {prefix: 3, suffix: 2}}
	// optional: faults: "<Iface>.<method>": {after: "unchanged" | "retryable", lost?: "retryable", late?: "retryable", stall?: true}   (outside calls that may fail before they reach the outside, or, with lost, after they took effect, their answer lost, or, with late, time out before they take effect and take it after the command, or, with stall, never answer until the code gives them up)
	// optional: reactions: [{effect: "send_code", event: "verify"}]            (an event the outside world sends only in answer to an effect)
	// optional: aborts: ["to_shipped"]                                      (env events whose writer may give up on a lost race; any other abort of an env event is a difference)
	expect: {
		"spec-<flow>": {check: "spec", program: "flows/<flow>/<flow>.json", exit: 0, contains: ["  <property>: HOLDS"]}   // exit 1 when a chart check fails or a property is violated: pin every property
		"seq-<flow>":  {check: "seq", adapter: "<flow>-fixed", program: "flows/<flow>/<flow>.json", exit: 0, contains: ["Verdict: CONFORMS"]}
		"inter-<flow>": {check: "inter", adapter: "<flow>-fixed", program: "...", exit: 0, contains: ["Verdict: CONFORMS"]}
	}
}
```

A row is one command and what its report must show: `check` is `spec` (check 1), `seq` / `inter` / `fault` (check 2: sequential, one preemption,
injected failures), `trace` (check 3) or `gaps`; `exit` is 0 conforms, 1 differs or violates; `contains` are lines the report must hold verbatim,
`matches` are regular expressions over the whole report (`.` matches a line break); `args` are passed on (`["--depth", "8"]`); `all: true`
lists every distinct difference of an interleaved run. An interleaved row needs an adapter that declares `pause` (docs/adapter-protocol.md): one that holds a command before an outside call while another runs. A code whose calls cannot all be held before (a runtime with no threads) declares them `pausable: false` and the report names the points that were not run; the row is not decided (exit 2) unless `check.cue` declares those labels in `unpausable`, as it declares `aborts`. A command that waits for a lock another holds is not a hang: it ends after the held one and the pair is judged as the order A;B. `aborts` also names the events of `send` commands that may give up (`aborted`); a give-up not declared is a difference. Write a row's expected text from the first green run, not from a guess, and say in `note`
why it is what it is.

Then export the rows to JSON, which is what a service's test suite reads (it has no `cue`), and commit it. `run.sh` fails when it differs:

```sh
cue export schema/program.cue schema/check.cue flows/<flow>/check*.cue -e check --out json -f -o flows/<flow>/check.json
```

### 3. The adapter

An `Adapter` (`spectron/Api.kt`) is the only code that touches the real use case. Put it in the service's test sources, not here; the ones in
`spectron/adapters/` are the examples', over stand-ins.

- `apply(cmd, now, variant, points)`: build the use case with its ports wrapped, call it, and map what it did to a `Reply`:
  `Applied`, `Refused` (the code did nothing because the specification refuses), `Aborted` (a give-up the adapter declares legal, such as a
  unique-key conflict or a lost compare-and-set; it must have changed nothing observable), `Crashed` (anything else: always a difference).
- **`Wrap.port(Iface::class.java, real, points, done?, lost?)`** wraps a port: every call first tells `points` `Iface.method`, which is where the scheduler
  parks a command, and where a fault is injected (an `InjectedFault` thrown before the real call). The use case sees the real result or the real
  exception. Only interfaces can be proxied. After a call returned normally `points.returned(label)` is told (default: nothing); `LoseAt(k)` makes
  it throw `LostResponse` for the k-th call, so the call is made whole, its effect lands, and the use case sees `LostResponse` (an unchecked
  timeout) in place of the result, or `lost(label)` when the port gives a factory for its own timeout type (a checked one must be declared by the
  port method with `@Throws`, or the Proxy wraps it). `done` is told the real outcome first. `Points.defer(label, call)` (default: false) is told after
  the point with the call itself: when it takes the call, the use case sees the timeout now (`LostResponse(label, late = true)`, or `lost(label)`), and the holder makes `call` later;
  `LateAt(k)` does it for the k-th call, and `land()` makes it (after the command; a failure of the real call is the outside refusing it, nothing landed; `done` is told then).
- **Suspend ports** work the same: `Wrap.port` recognizes a `suspend` method (its last parameter is a `Continuation`), fires the point on the
  calling thread before the call and lets a real suspension through (its continuation is always wrapped, so a lost answer reaches the caller on resume). Run the use case with `Blocking.run { ... }` (standard library only; the
  calling thread waits for whichever thread finishes the coroutine). `done`, if given, fires when the port resumes. See `CancelAdapter`
  (`suspend = true`) and `SuspendCancel.kt`.
- `observe()` is the abstraction function: the rows (and outbox) the code holds, in the specification's vocabulary: states by name, the fields the
  specification names. It is trusted: if it hides state (a column it does not read), the replay cannot see a difference there. `fingerprint()` is
  the code's concrete state including what `observe()` hides; the replay deduplicates on (specification world, fingerprint), so a hidden bit that
  changes behaviour must be in the fingerprint or a path can be skipped. Prefer reading the real tables for `observe()`.
- `snapshot()` / `restore()` return the code's state to a point; an in-memory database or a transaction rollback does it.
- **Faults and reactions.** `faults` names the outside calls that may fail before they reach the outside (`unchanged`: the world is as before;
  `retryable`: the same command run again then gives the specification's answer). With `lost: "retryable"` the call may also be made, take its effect,
  and have its answer lost (a timeout after the effect): the world is then never the one before the command, and the rule is `retryable` alone: a reply of
  `applied` leaves the specification's world, any other reply and the same command run again gives the specification's reply and world after one application
  (the outbox, a multiset, holds the effect once, so a second send is a difference). With `late: "retryable"` the call may instead time out before it takes effect, and take its effect once the command returned (the code gave up on it, and it lands anyway:
  a code that reconciles after a timeout by asking the provider finds nothing, takes its claim back, and sends again on the retry); the rule is `retryable` alone again, judged on the world once it landed.
  With `stall: true` the call may also never answer: it is held until the code gives it up by a deadline of its own (a `Future.get` with a timeout that cancels the call, or one that leaves it waiting: it is ended when the
  command returns) and then judged by the label's own `after`, as a failure before the call is; a code that sets no deadline within `--hang-ms` is a `STALL` (exit 1). The adapter's `Points.point(label, suspending)` is the hook
  (`StallAt(k, boundMs)`); a suspend port cannot be stalled. A stall costs wall time (the code's deadline, or `--hang-ms`), and runs after the other faults conform.
  A lost answer needs the adapter capability `lose` (a late effect, `late`; a stalled call, `stall`), and must leave a trace
  (a world other than the failure before the call leaves) or the row is an error: a call with no effect the adapter observes proves nothing. `reactions` says an outside event arrives only in answer to an
  effect (so the interleaved run delivers it only after the code made the effect, and only the order A;B is serial).
- A row that declares `faults` must inject at least one (a declared `lost` or `late` must leave a trace), and a conforming interleaved row that declares `reactions` must run at least one reaction pair, or it is an error (exit 2), not a pass. A suspend port that does not resume within `Blocking.run`'s timeout (10 s) is a `SchedulerHang`, and its continuation resumes once.
- Other writers (`env` events) are the adapter's too: write them atomically, or as read-then-write through a wrapped repository so they can be
  parked and preempt (see `EnvWriter`).

### 3b. Exporting a failing test (optional)

A difference the replay found can become a test in your own harness: add `--test <file>` to the `replay` and the adapter writes into `<file>` the test of that path (an adapter that declares the capability `test`; the Python library does with
`serve(..., test_import="module:function")`, `main()` in `Host.kt` declares it; a `Host` you build yourself declares it only when given `exporter = TestExport(...)`). The file is the adapter's text, named by the adapter (stderr says the name it wants: `test_spectron_cancel_v1_inter.py`); put it where your test runner reads. It fails while the code differs on that path
and passes once it does not; a test of a call that the code no longer makes fails, saying to delete it. Run it on a fixed build to see it pass: `SPECTRON_TEST_ADAPTERS="cancel-v1=cancel-fixed"` (Python) or `-Dspectron.test.adapters=cancel-v1=cancel-fixed` (JVM).
`./run.sh` does that for four differences. Not every difference has a test yet (a hang, a stalled call); the file is then empty and stderr says why.

### 4. Traces (optional)

A trace is what a system did, as a JSON-lines file (`flows/<flow>/traces/*.jsonl`). It can come from a program in any language: nothing in the file is specific to the JVM, and `dist/spectron trace <file> [--spec <program.json>] [--out <report>]` checks it. `schema/trace.cue` says what a line is (`#TraceHeader`, `#TraceRow`). The file is a regular file (the check reads it once, by line, and a pipe such as `/dev/stdin` is refused: write the export to a file first).

**The file.** UTF-8, no byte order mark, one JSON object per line; a line ends with LF, CRLF or CR, the last needs no end, and a blank line is skipped (lines are numbered by their place in the file, blank ones too). The first line may be a header, the others are rows; a header anywhere else is an error. A line that is not valid, a key that is not one of those below, an event, a payload field or a machine the program does not have, and a first line that has the keys of a row but no `machine`, are errors (exit 2) that name the file, the line and the field: a misspelt name is never taken to be a key that is ignored.

**The header** `{"spec": "../cancel.json", "covers": {"order": "all"}}`: `spec` is the program, relative to the trace file (`--spec` wins; one of them is needed); `covers` has one value per machine, and a machine it does not name is `all`; a value is `all`, `own`, `creation` or `snapshot`, and naming a machine the program does not have is an error. With no header every machine is `all`. Only `spec` and `covers` are header keys.

**A row** is one write of one instance:

| field | kind | |
| --- | --- | --- |
| `machine` | string | a machine of the program |
| `key` | integer, -2147483648 to 2147483647 | the instance |
| `from` | string, null or absent | the state before the write; absent or null when the write created the instance |
| `to` | string | the state after |
| `at` | integer, within ±(2^53 - 1) | the instant of the write, in the program's clock unit (below); it never goes back in a trace, and rows of one `tx` share it. Only a snapshot may leave it out |
| `event` | string, null or absent | the event that caused the write, on the instance it was sent to; an event the machine does not have is an error |
| `payload` | object of integer, boolean or null, or absent | the event's payload; a field the event does not have is an error, and a payload with no `event` must be one some event of the machine takes (else the step is a violation); a payload field the row does not name ranges over its domain |
| `fields` | object of integer, boolean or null, or absent | the fields the row shows after the write; a field left out is unconstrained, `null` says it is absent |
| `tx` | string, integer or absent | rows with the same `tx` are one transaction (one commit of the specification may move several rows) |

An integer is written with no fraction or exponent (`1.0` and `1e2` are not integers). A field of the wrong kind is an error that names the file, the line and the field: `t.jsonl:7: key must be an integer within ±2^31, and is a string`.

**Transactions.** Only rows that are next to each other and have the same `tx` are one step; `tx: 1` and `tx: "1"` are the same transaction. A `tx` that comes back after another transaction (within the most recent 100000) would be split in two silently, so it is an error (exit 2): write the rows of a transaction together.

**The clock.** `at` is a whole number of clock units: `at = floor(epoch_ms / bounds.clockMs)`, where `bounds.clockMs` is the program's (one hour, 3600000, when it does not say). The rounding is down, so two writes in the same unit have the same `at`, and writes a unit apart differ by one: a window in the program (`within`, `fresh`) is a count of these units. From a log with an ISO-8601 time: `jq -c '{machine: "order", key: .id, from: .from, to: .to, at: ((.time | fromdateiso8601 * 1000) / 3600000 | floor), event: .event}'` (for `clockMs` 3600000). From SQL: `SELECT 'order' AS machine, id AS "key", old_status AS "from", new_status AS "to", floor(extract(epoch FROM changed_at) * 1000 / 3600000)::bigint AS at FROM order_history ORDER BY changed_at, id` (Postgres; one JSON object per row with `to_json`, or any exporter that writes one object per line). Order the export by time: a row whose `at` is lower than the one before it is an error.

**A snapshot** (`covers` `snapshot` for every machine) is a table read once, one row per instance, with no history: `{"machine": "order", "key": 1, "to": "pending", "fields": {"shipped_at": 1}}`. Keys are 1 to n with no gap, each instance appears once, and the header lists every machine. The check asks whether some world within the bounds shows all the rows: reachable (exit 0, with the shortest commands that make it), not reachable (1, the rows no world shows), or not decided (2: more rows than the bounds allow, a value outside them, or a search cut by `bounds.depth`).

**What passes, and what does not.** The check keeps the set of specification worlds the trace so far leaves (at most 1000). Each step is *allowed* (an outside or inside command explains it), *outside flow* (only a declared env arrow does), *not covered* (nothing explains it and the machine's coverage is partial: the row is taken as it is), or a *violation* (exit 1). Four things make a run exit non-zero though no step is a violation, and a run that is only a green exit is not to be trusted without them:

- A trace of no rows is an error (exit 2): an export that found nothing is not a pass. `--allow-empty` says an empty trace is meant.
- A world set that was capped at 1000 worlds is *not decided* (exit 2, always): leave out less (give the fields the instances were created with) or split the trace.
- `--strict` fails (exit 1) every step that is *not covered*, and every step that is allowed only for a value the trace left out. `--max-not-covered N` fails a run with more than N steps not covered. (A state a row names that the program's machine does not have is listed by name, with the number of rows, in both reports, and its step is *not covered* under partial coverage: `--strict` fails it, and under complete coverage it is a violation.)
- A step that is allowed only in the worlds where an input the trace left out had one value is marked `allowed, assuming signup/1.trusted=true` (text and JSON `assumedValues`) and counted: the specification could be satisfied, but only by taking the trace to have held that value.

**The report.** With `--out <file>` the text goes to `<file>`, the JSON to `<file>.json`, and the terminal gets only the verdict line; with no `--out` the text goes to the terminal. The head has the counts (rows, steps, allowed, outside flow, not covered, violations, steps that assumed unrecorded moves, steps allowed only for an assumed value); the JSON has them as `counts`. The steps listed are those that are not plainly allowed (up to 1000; the rest are counted), so a report does not grow with the trace; `--verbose` lists every step (and holds them in memory, so it is for short traces). When the run fails with an error, the report files hold `error: <message>` (a binary that has given up the right to write cannot remove them).

**Exporting.** From a log: one line per state change, with the instance's key, the state it left and the state it entered, the clock value (above), and (if you log them) the event, its payload and the fields after the write; write the machine's name in `machine`. From a database: one row per write of an audit or history table (or a change feed) maps to one line. A table read once is a snapshot; split a real table into independent groups first (by the field the flow's reads match on), since the bounds allow few instances.

**What each `covers` value assumes** (the table with what each may conclude is in `flows/README.md`):

- `all`: the trace holds every write, by anyone. A move the specification does not explain, from a state other than the one tracked, is a write the trace did not record: VIOLATION; so is a row with a `from` for an instance no row created and `startIn` does not allow.
- `own`: the trace holds the flow's own writes only. Moves by other writers between two rows are bridged by the program's declared `env` arrows (the report says how many were assumed); a gap that leaves a state the flow owns by no declared arrow is a VIOLATION.
- `creation`: only that rows exist, with the fields they show: no history is assumed.
- `snapshot`: above.

Choose the weakest value your exporter can honestly give. A row that names an `event` is judged against the rules with that payload.

A report names the files it reads and writes by the paths it was given, and never quotes the text of the program a header points to (an error names the file and the position).

### 5. Running

- Everything, as CI would: `./run.sh` (checks the exports, runs every module's unit tests, runs every row three times for replay rows to prove
  the reports are identical, writes `out/<row>.txt`, and prints the table).
- With the lines the specification decided by: add `--where` to `spectron trace` or to `spectron replay` (`seq`, `fault`, `inter`): the report gains `@spec` lines (which guard held or failed with which values, which arrow was taken, and `file:line` of each in the flow's CUE) and, with an adapter that declares `sites`, `@code` lines (where in the code each outside call was made). `sed '/^ *@spec /d; /^ *@code /d'` gives back the report without the flag. `--html <file>` (which implies `--where`) writes the same evidence as one page to open in a browser: the steps, the specification's lines that decided each move, and, with an adapter that declares `code`, `sites` and `lines` (docs/adapters.md), the code's calls and the lines that ran. On the JVM the lines come from the lines host (docs/adapters.md, "JVM: lines with JaCoCo"): run the replay with `--adapter-cmd` set to `java -javaagent:<jacocoagent.jar>=includes=<your packages>,output=none -Dspectron.code=<roots> -jar spectron-host-lines.jar`. A line counts when one of its instructions ran; a line with a call is counted in the part in which the call returned; the lines of a Kotlin `inline` body appear only where it runs as a call; `<clinit>` is not counted; with a suspend adapter whose port call resumes the caller on another thread, the last hop of a part may or may not report the line of the lambda that resumed it; when B waits for what A holds, the parts after the resume are reported as not reported.
- From a service's own JUnit suite: `SpectronSuite.run(flowDir, adapterFactory)`. The flow's rows come from the committed `check.json`;
  the factory makes the service's adapter for a name, or returns null for a name it does not know (that row is skipped). The `seq`, `fault` and `inter` rows run through the
  binary (the one named by the `SPECTRON` environment variable, else `spectron` on the `PATH`): the suite starts it with `--adapter-parent` and serves the adapter protocol
  over its pipes, so the service's code runs in the test's own JVM. With no binary, they run in process; a `SPECTRON` that names a file that cannot run is an error, not a fall back. Each `RowResult` says
  which path it ran on (`via`). `gaps` rows run in process. The suite's Gradle test task sets `SPECTRON` to `dist/spectron` when it exists and fails at once, saying to build it or set `SPECTRON`, when it does not: no row falls back quietly to the other path.
- Through the binary, for any language: write an adapter that speaks `spectron-adapter/1` (docs/adapter-protocol.md) and run
  `spectron replay --spec <program.json> --mode seq|fault --check <check.json> --adapter <name> --adapter-cmd "<your adapter command>"` (the adapter reads its requests from the file named by
  `SPECTRON_ADAPTER_REQUESTS` and writes its replies to the one named by `SPECTRON_ADAPTER_REPLIES`; `--adapter-channel stdio` uses stdin and stdout). The adapter is trusted code: write it apart from the code it checks, pin it,
  and read the `Adapter:` line of the report (docs/adapter-protocol.md, "Trust"). A JVM service needs
  `kotlin/adapter-jvm` (the `Adapter` interface, `Wrap`, and `Host` for a process of its own) and a JDK 21; nothing else.

```kotlin
class OrderCancelSpectronTest {
    @Test fun everyRowOfTheFlowHolds() {
        val result = SpectronSuite.run(
            flowDir = Path.of("flows/cancel"),
            adapterFactory = { name -> if (name == "cancel-fixed") MyServiceCancelAdapter(testDatabase()) else null },
            root = Path.of("."),               // where the rows' paths start (the repository root)
        )
        assertEquals(emptyList(), result.failures.map { "${it.row.name}: ${it.problems}\n${it.report}" })
    }
}
```

`only = { it.check == "inter" }` runs a subset; `result.skipped` names what was not run. A service runs the rows with the same exit codes and
expected text: a row that fails prints its whole report (`RowResult.report`), which shows the shortest command sequence, what the specification
predicts, and what the code did.

### 5b. The oracle row (optional)

A flow whose arrows move one instance on its own can have a row that runs a second, generated translation of the program in pronto's released runtime and compares it with the kernel:

```cue
"oracle-<flow>": {check: "oracle", program: "flows/<flow>/<name>.json", exit: 0, contains: [...]}
```

`spectron table <program.json> --out <file>` writes, for each machine, one JSON line per single-instance commit within the bounds (a state, the field values, an
event, a payload: the kernel's answer, or `refused` with its reason) and one line per (state, event) pair it leaves out, with why (an arrow that spawns, sends or reads
another instance). `spectron oracle <program.json>` derives the questions itself from the program's bounds and exits 2 unless the table holds exactly those and the same pairs not comparable. It then
turns each machine into a pronto machine (`ts/reducer.ts`), compiles it with pronto's released compiler, steps every line with the released runtime and compares the move and
the fields; `out/<row>.txt` says how many lines agreed, and lists the pairs not compared. Exit 0 every line agrees, 1 some differ, 2 an error.

Say what it proves and no more: pronto decides refusal mechanics, final states, the order of `always` alternatives and the tier; guard truth, `set` values, the absent-value
rule, `ignore` and the encoding of the alternatives are spectron's generated code. The row catches the kernel's evaluator departing from that reading, not an error in the
reading or in the lowering. Pin the report's counts in `contains`; the first run tells them. A disagreement is a finding about the kernel or about the generated translation: pin it as the row's
text with a note, and do not change either side to hide it. `run.sh` runs the row on the JVM kernel's table and on the binary's own (the two tables and the two reports must be the same), three times, and builds the binary with Deno 2.9.7 (see docs/reference.md). `SpectronSuite` skips an oracle row, and names it in `skipped`.
`flows/guards/` is a flow for this row alone (every guard form and operator); copy it to try a guard form the other flows do not use.

### 5c. Guards written as rules

`flows/cancel-rules/` is the worked example: the cancel flow with its two guards in `rules.js`, the chart, properties and bounds shared with `flows/cancel/` (`// with: ../cancel/shared.cue`, so the two cannot differ in anything but how the guards are written).

1. Write the rules file as a pronto app writes one: a function body that returns the rules, each rule a function of `{context, event}` that answers a boolean (`return {isLate: ({context, event}) => ...}`). Jessie's restrictions apply (no `Date`, no `Math.random`, no globals): pronto's compiler refuses the file otherwise. An absent optional integer is `Number.MIN_SAFE_INTEGER`. A data spec's comparison is false on an absent operand; a rule has no such thing: pronto's state has no absent integer, so a rule that compares without looking is true on one (`event.canceled_at >= context.shipped_at` is true when the shipment is absent). Test for `Number.MIN_SAFE_INTEGER` explicitly, as `flows/cancel-rules/rules.js` does; run.sh plants the natural form and the code-side rows must fail on it. `project` and `invariant`, which pronto asks of every rules file, may be left out: the rule is asked of a fragment of a state, and spectron supplies neutral ones; a rule may not be named `project` or `invariant` (the schema refuses it).
2. In the machine's overlay, name the file and leave each guard that is a rule without a `spec`; its contract is the chart's `setup.guards.<name>.reads` (payload fields of the events it is taken on, and `_time`, in milliseconds as pronto hands it, for the clock). The rule is handed the whole context and those payload fields; a payload field it reads and the contract does not name is an error. `cue vet` refuses a guard that is both a `spec` and a `rule`, or neither; a rule guard without a rules file, or a rules file nothing uses; and a read that names no payload field.
3. Rows are the same as for a data flow. A `gaps` row says once that comparison mutants cannot be made for rule guards, so its mutant count is lower than the data twin's by the comparison mutants the data guards have, and `flip-guard` negates the rule's answer. An `oracle` row runs the author's rule in pronto's runtime on the translation, as it is.
4. The binary runs a flow's rules inside itself, and the repository root is its working directory (the rules file's path is the program's). A JVM kernel started by hand asks the binary for them: `SPECTRON=<the binary>` when `spectron` is not on the `PATH`.

To see a wrong rule fail, copy `schema/testdata/rules/late-gt.js`'s idea: write the boundary of a comparison wrong in the rules file and run the rows that name the boundary (`run.sh`'s rules self-test does this for `isLate`).

### 5d. Actions written as reducers: a flow as a pronto machine plus an overlay

`flows/cancel-app/` is the worked example: the pronto chart, a rules file with the guards and the reducer, and the overlay.

1. Write the chart as the pronto app does: an arrow names its action (`actions: ["recordLate"]`), and the chart's `setup.actions.recordLate` states the contract (`reads`: payload fields, `_time` for the clock; `writes`: the context fields it may change). Write the rules file: a reducer is a function of `{context, event}` that returns the whole new context, changing only the fields its contract writes (`recordLate: ({context, event}) => ({...context, canceled_late_at: event.canceled_at})`). An absent optional integer is `Number.MIN_SAFE_INTEGER`; return it as it was and the field stays absent; writing it to a plain integer field is an error.
2. In the machine's overlay, put the action under `reducers:` (not `actions:`): `reducers: recordLate: {}` is the function named like the action (`rule: "<name>"` names another). One reducer per transition, and no other action on it that writes; `also` may carry effects, spawns and sends. `cue vet` refuses a rule named `project` or `invariant`, an action that is both data and a rule (and says which), a contract that is missing, empty of writes or naming no field, a payload the event does not carry, a reducer without a rules file, and a rules file nothing uses. A rule reads `_time` in milliseconds; `clockUnit` (hour by default) is the unit of the program's clock, and a reducer that adds a day writes `event._time + 86400000` and divides back.
3. Write the rest of the overlay, which pronto has no place for: properties, bounds, `startIn`, optional fields, env events, coverage.
4. Rows are the same as for a data flow. `gaps` drops the action as a mutant and says once that mutants inside a rule that writes fields cannot be made. An `oracle` row has pronto run the author's reducer directly on the whole state: it proves the kernel takes the written value into the same move, not that the reducer is right.
5. A reducer that throws, returns a non-object, writes an undeclared field or a value out of range, or is missing, is an error (exit 2) that names the action. To see a wrong reducer fail, copy `schema/testdata/reducers/wrong-boundary.js`: the trace row at the boundary fails.

### 6. Gaps: is every rule held by a row?

The rows only prove what they look at. `gaps` asks the opposite question of the specification: if one rule were wrong, would any row notice? It breaks the
program's flow-tier arrows one at a time, on purpose, and runs the flow's rows against each broken copy (a mutant).

- **Mutants** (`kernel/Mutate.kt`; env arrows and properties are never mutated): `drop-guard` (an arrow loses its guard), `retarget` (to each other target
  the machine's arrows of that tier lead to), `drop-action` (each action name), `flip-guard` (`not` around an arrow's guard), `flip-cmp` (each comparison
  operator of a guard to its neighbours: `>=` to `>` and `<`; not applicable to a guard written as a rule, which has no comparison the kernel can see, and reported as such). Ids are stable text: `retarget order.confirmed.cancel#1 canceling->canceled`.
- **Kill.** Every `spec` and `trace` row of the flow that names the program is run first (these need no code: "killed without the code"), then the replay
  rows, cheapest kind first (`seq`, `fault`, `inter`). A mutant is killed by the first row whose exit status or verdict lines (`Verdict`, `Difference`,
  `: HOLDS` / `: VIOLATED`, the unmatched rows of a snapshot; counts in parentheses such as `(N worlds searched)` and `(and N more)` do not count) differ from the same row on the program itself, both under the gap bounds. A row that exits 2 on a mutant has not decided: it never kills, and the mutant is listed as `not decided <id>`, which fails the gaps row unless pinned in `expect`. `run.sh` runs a gaps row three times and requires the same report. A mutant nobody kills
  SURVIVES. "Survives" holds within the gap bounds only.
- **The code is mutated too.** Each flag of `code.base` is flipped (`base~flag`, a name `adapterByName` accepts; `flagsOf(base)` lists them) and the adapter's
  rows run on it; a flag no row notices is a survivor too (`code <base>~<flag>`).
- **The fingerprint probe.** The sequential replay skips a state it has seen, by (specification world, `fingerprint()`). If the code holds a bit that
  changes behaviour and `fingerprint()` leaves it out, a path is skipped and the replay conforms. The probe runs the same search, keeps the first snapshot of
  each product state and, whenever another path reaches it, runs every enabled sequence of up to `depth` commands from both: any difference in a reply or in
  `observe()` is a divergence (exit 1). It compares at most `pairs` pairs. It cannot prove the fingerprint complete, only search within the bounds.

```cue
check: gaps: {
	program: "flows/<flow>/<flow>.json"       // the rows that name it are used
	instances: 2, depth: 6                     // gap bounds (also prefix, suffix); a row's own --depth loses to them
	skip: ["seq-<flow>-fixed-suspend"]         // rows not used: slow, or the same code behind another door
	code: base: "<flow>-fixed"                 // the adapter whose flags are flipped
	fingerprint: {adapter: "<flow>-fixed", depth: 2, pairs: 200}
	expect: ["drop-guard m.s.e#1 (g)"]         // the surviving ids, pinned
}
check: expect: "gaps-<flow>": {check: "gaps", program: "...", exit: 0, contains: [...]}
```

Run it: `java -cp <classpath> spectron.CliKt gaps --check flows/<flow>/check.json [--out <file>]` (`./run.sh` does). Exit 0 when the survivors are exactly
`expect` and the probe finds nothing; 1 prints `new gap: <id>` and `gap closed: <id>` and the divergence; 2 is an error. Keep each row to about 10 seconds by
the bounds, never by a clock: the report must be the same text every run.

**What to do with a survivor** (pin it only with a sentence saying which):
- *equivalent*: the mutant means the same (signup: `rejected` is the complement of `approved`, tried second, so dropping its guard changes nothing). Pin it,
  and write why next to the pin.
- *a gap*: a rule no row holds. Add the cheapest row or trace that tells it apart (a trace at the boundary value is usually one file), then take the id
  out of `expect`; the row fails with `gap closed:` until you do.
Never loosen the kill rule or skip the rows that kill a mutant to make a survivor go away.
