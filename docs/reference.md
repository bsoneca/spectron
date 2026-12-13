# spectron: the full reference

Everything about the tool in one place: what runs where, the formats, the measurements and every known limit. Start with the [README](../README.md) for an introduction.

Spectron checks existing code against a machine-readable specification, without changing the code. **Status: experimental.**
It was built and exercised on two small stand-in use cases (below), not on a production service; treat its verdicts as
valid only inside the bounds you give it.

You write the rules of a flow once, as data (state machines, guards, properties, bounds). Spectron then:

1. explores the rules alone and finds the shortest command sequence that breaks a property;
2. replays the code through an adapter, one command at a time, with one command parked at an outside call while another runs,
   and with outside calls failing, and shows the shortest difference from what the rules predict;
3. checks a recorded trace (a log, or a table) against the rules;
4. checks itself by mutation: if one rule or one choice of the code were wrong, would some row notice?
5. runs a second, generated translation of the program inside pronto's released runtime and compares it with the kernel, for every arrow that moves one instance alone (the oracle; it catches the kernel's evaluator departing from spectron's own reading of the rules, not an error in that reading);
6. when a flow's guards, and the actions that write its fields, are written as pronto rules (a rules file, as a pronto app writes one), decides their truth and their writes by running the author's rules in pronto's released runtime, and checks the code against that flow with every check above.

**The examples are stand-in use cases written for this repository.** `kotlin/standin-signup/` (a signup whose contact must be
proven by a one-time code) and `kotlin/standin-cancel/` (cancelling an order that other writers also move) carry planted
defects and corrected variants. They show that the tool finds defects of this shape and passes the corrected code. They say
nothing about any real service. All ids and numbers are made up.

## The binary

`spectron` is one self-contained command: the kernel in TypeScript, built with `deno compile` into `dist/spectron` (git-ignored), with pronto's released compiler and runtime inside it. A run of it needs no JVM, no Deno and no network, and it writes only the report files it is given.

```bash
dist/spectron spec flows/signup/v2.json --out out/spec-signup-v2.txt      # check 1: explorer, properties, shortest counterexample, reports
dist/spectron table flows/cancel/cancel.json --out table.jsonl            # the table of single-instance arrows
dist/spectron oracle flows/cancel/cancel.json --out out/oracle-cancel.txt # pronto's runtime asked every question of the table (built in process unless --table names one)
dist/spectron trace flows/cancel/traces/good.jsonl --out out/trace-cancel-good.txt   # check 3: a recorded history of any system, from a log or a table (--spec names the program when the header does not)
dist/spectron --version   # spectron 0.4.0 (pronto v1.37.1, omnishell v0.53.0, deno 2.9.7, adapter protocol 1)
```

Exit codes, on both kernels: 0 every chart check passes and every property holds (the oracle: it agrees), 1 a chart check fails or a property is violated (the oracle: a difference), 2 an error (a bad program, a rule that fails, an unknown option). An error names the file and the field (`flows/x.json: machines.order.setup.types.key is missing`), and a guard that fails names the guard. The same program gives the same report, byte for byte, on every run.

**What runs on it today:** the `spec` rows (the explorer, the six chart checks, the properties, the shortest counterexample, the text report and the JSON beside it), rule guards and reducers (the author's rule run in pronto's runtime inside the same process), the `table` verb, the `oracle` rows, and the `trace` verb (check 3, a recorded history of a system written in any language: `covers: all | own | creation | snapshot`, the owned-state rule, unrecorded writes, wrong payloads, unowned moves, the late boundary, snapshots; its inputs are in HOWTO.md, "Traces"). The replay rows `seq`, `inter` and `fault` run on it too, through the adapter protocol (below); an `inter` row needs an adapter that declares `pause`, and one without it gets the row reported not supported (exit 2), never a pass. **What still needs the JVM:** only `gaps` (the mutation self-check), which replays on the code's mutants; the binary names it as a verb that runs there. The verbs `check`, `explain`, `affected`, `spec-diff`, `gen`, `equiv` and `lower` are not available in this version. The JVM kernel stays in the repository as the reference the binary is checked against: `run.sh` runs every `spec`, `trace` and `oracle` row on both and requires the binary's report to be the JVM kernel's, byte for byte (text, and the JSON beside it), apart from the lines `run.sh` names; it also runs the trace cases and a seeded set of random traces (derived from the kernel's own exploration, some corrupted) through both and requires the same exit status and reports. The JVM kernel's rule guards ask the binary: `spectron _rules-sidecar` is the process it starts (`SPECTRON` must name the binary; there is no search of the `PATH`), so the rules run in pronto's runtime on either side. The sidecar says in its first reply which releases of pronto and omnishell it embeds, and the kernel refuses one whose releases are not the tags of `ts/deno.json`: a stale or unrelated program cannot answer in its place.

**Traces are read as a stream.** The trace file (a regular file, not a pipe) is read once, line by line, and each step is judged as it is read: the memory of a check is the set of worlds the trace so far leaves (at most 1000), not the length of the trace. The report lists the steps that are not plainly allowed (at most 1000 of them; the counts in its head are of every step) and `--verbose` lists them all, so a report does not grow with the trace either. A generated trace of one million lines (65 MB, four instances of the cancel flow) is checked in 91 s on a laptop (11,000 lines a second) with a peak of 200 MB; `run.sh` reads a shorter one and fails above 400 MB. A trace's errors (a line that is not JSON, a field of the wrong kind, a key outside 32 bits, a name the program does not have) name the file, the line and the field, and exit 2; so does a trace of no rows, and a world set that had to be capped (the check is then not decided). `--strict` and `--max-not-covered` make steps that are not covered fail the run (HOWTO.md, "Traces").

**One range of integers.** Every integer of a program (a clock value, a domain value, a literal, a count, a window) is within ±(2^53 − 1), 9007199254740991: both kernels hold an integer of that range exactly, the schema refuses another (`#Integer`), and each kernel refuses it when it loads the program, naming the field and the number as written (`bounds.values.k.0 is 9007199254740993, outside the integer range of a program`). The clock keeps the whole range; a key of a spawn or a send is also a 32-bit integer, and a command whose key is outside that is refused as a command (`key 4294967297 is not an int`), never wrapped to another key. A read's `orderBy` names an integer field: the schema and the chart checks refuse a flag.

**What the process may do.** The binary is built with permission to read and write files and to start a process, and nothing else (no network, no environment beyond SES's own settings, no prompt). Each verb gives up what it no longer needs as it goes. `spec`, `table`, `trace` and `oracle` give up starting a process before anything else, open their report files, give up writing, compile the rules (the author's file is read and its code first runs here), give up reading, and then run them: they may read nothing, write nothing and start nothing while they check. `where` reads the flow's files and the program (it gives up starting a process first) and writes the sidecar it opened; `--where` on `trace` and `replay` reads the sidecar once, with the program, and then works as the verb does. `replay` opens its report file, starts the adapter it is told to start (`--adapter-cmd`; with `--adapter-parent` there is none) and takes its handshake (the named pipes of the channel are made and removed here), gives up writing, compiles the rules, and then gives up reading and starting any process: while it checks it may talk to the adapter over the channel it holds and write the report it opened, and it may not read another file, write another, start a second process or touch the network. `_rules-sidecar` gives up writing at its start and reading once its rules are compiled. `--permissions` (on `spec`, `table`, `trace`, `oracle` and `replay`) prints what the process may still do while it checks (`may read: no, may write: no, may run: no`), and `run.sh` checks it for each verb and that a binary built with these flags refuses a write after giving it up. What this does not do: the author's code runs inside SES, which gives it no way to reach the process's files in the first place, so the two protections hold the same line; a run that fails after the point where it stops writing leaves the report files it opened empty rather than absent, because it can no longer remove them.

**How it is built.** `run.sh` compiles it once, with the Deno that pronto pins (2.9.7):

```bash
deno compile --frozen --config ts/deno.json --no-prompt --allow-read --allow-write --allow-run --allow-env='LOCKDOWN_*' \
  --include <omnishell's ses.umd.min.js, at its pinned tag> -o dist/spectron ts/main.ts
```

`ts/deno.json` imports pronto's and omnishell's released sources by tag and `ts/deno.lock` pins their hashes (`--frozen`); nothing of theirs is copied here. `--include` puts SES in the binary: omnishell loads it with an `import()` the compiler cannot see. The binary carries every module it runs, so it starts without fetching anything: `run.sh` runs it with an empty `HOME` and `DENO_DIR`, with the network and every write outside its report folder refused by the system (`sandbox-exec`, where the machine has it), and checks that it wrote its reports and nothing else.

**Sources** (`ts/`): `program.ts` (the loader, with the errors that name a field), `kernel.ts`, `explorer.ts` (check 1 and the chart checks), `report.ts`, `fmt.ts` (the forms the reports write values in: `{a=1}`, `[1, 2]`, and the pretty JSON), `table.ts`, `rules.ts` and `engine.ts` (the rules in pronto's runtime), `oracle.ts`, `questions.ts` and `reducer.ts` (the oracle's questions and its translation), `main.ts` (the verbs). Its unit tests are data, `ts/tests/cases/*.json`, read by `ts/tests/cases_test.ts`: `deno test --frozen --config ts/deno.json --allow-import=raw.githubusercontent.com --allow-env='LOCKDOWN_*' --allow-read --allow-run ts/tests/cases_test.ts` from the repository root.

**The two kernels are held to each other.** `run.sh` runs every `spec` and `oracle` row on both, and also the programs of `schema/testdata/programs/` (integers beyond 32 bits, an order by an absent value, a read's `within` window and `match` on an absent value, a trigger cycle, a dropped trigger, an effect counted over earlier commits, the boundary of `fresh`, a chart that fails), and 200 random programs from a seed (`ts/tests/generate.ts`, seed 1, half of them with integers up to the limit of the range): the exit status, the text report and the JSON report must be the same, byte for byte. `run.sh` prints the seed and the count.

**Measured** (one run, a busy machine): the binary is 73 MB and starts in 0.04 s (`spec` of the 27-world cancel flow, median of 5). The heaviest spec row, `flows/signup/v2.json` (382,275 worlds): the JVM kernel 5.2 s and 5.4 GB peak memory, the binary 5 s and 0.7 GB. Over all spec and oracle rows, the JVM kernel 13.2 s, the binary 10.6 s. `run.sh` prints these each run.

## Quick start

```bash
./run.sh
```

Needs a JDK 21 (`JAVA_HOME`, or `java` on `PATH`), `jq`, and Python 3.9 or newer (the Python adapter). `run.sh` fetches CUE and Deno when they are not found: `tools/cue.sh` downloads CUE v0.18.0 and `tools/deno.sh` Deno 2.9.7, each checked against a pinned SHA-256 and cached under `${SPECTRON_CACHE:-${XDG_CACHE_HOME:-~/.cache}/spectron}` (`SPECTRON_CACHE` moves it). `CUE=<binary>` and `DENO=<binary>` select your own. `run.sh` checks the versions either way: `cue` must be v0.18.0 exactly (the committed JSON is compared byte for byte with an export, and the key order of an export belongs to the CUE evaluator), and `deno` must be 2.9.7 exactly (the version pronto pins; it builds and tests the binary, which needs no Deno itself). The fetch needs `curl`, `tar` (CUE), `unzip` (Deno), and `shasum` or `sha256sum`. The first run fetches the pinned [pronto](https://github.com/bonisoft3/pronto) release (v1.37.1) and the modules it needs from the CUE registry, no login (about 20 MB of archives, about 65 MB extracted in the CUE cache, which keeps them for the next run; a cold `cue vet` takes about 9 s, a warm one 0.1 s). The first build has Deno fetch pronto's and omnishell's released sources by tag from raw.githubusercontent.com (a few hundred KB, checked against the committed `ts/deno.lock`) and five npm packages (acorn, acorn-walk, @bufbuild/cel and its two dependencies; about 17 MB in all once unpacked in Deno's cache, `~/Library/Caches/deno` on macOS, `~/.cache/deno` on Linux, or `DENO_DIR`); later runs need no network. Gradle
comes from the wrapper in `kotlin/`; it runs with no daemon and `run.sh` never stops any. `run.sh` exits 0 only when all 90 rows
hold with their key content (exit status, lines, regular expressions), all 192 Kotlin unit tests and all 282 of the binary pass, and the random differential finds no difference. Reports land in `out/`.
Last run: exit 0, 343 s from the build to the last row (on a busy machine), all 297 tests included.

## Checking a service through an adapter

`spectron replay` runs the sequential (`seq`) and fault (`fault`) rows of a flow against code in any language. The binary holds the specification, enumerates the commands, decides which outside call fails, compares and gives the verdict; the code under test sits behind an **adapter**, a process that speaks `spectron-adapter/1`, JSON lines over a channel of its own (two named pipes by default, or its stdin and stdout; the whole contract is [docs/adapter-protocol.md](adapter-protocol.md), the messages are [schema/adapter.cue](../schema/adapter.cue)).

```bash
dist/spectron replay --spec flows/signup/v2.json --mode seq --check flows/signup/check.json \
  --adapter signup-fixed --adapter-cmd "java -jar kotlin/adapter-jvm/build/libs/spectron-host.jar" --out out/seq-signup-fixed.txt
```

- `--adapter-cmd "<command>"`: the binary starts the adapter and speaks to it over two named pipes, whose paths the adapter finds in `SPECTRON_ADAPTER_REQUESTS` and `SPECTRON_ADAPTER_REPLIES` (so the code under test may print to stdout; `--adapter-channel stdio` uses stdin and stdout instead). `--adapter-parent`: the process that started the binary is the adapter (the role flip: a service's test process starts `spectron` and serves the protocol over the child's pipes, with the code in the same process).
- The report is the one the JVM kernel writes, byte for byte, with the same exit status, and one line more: `Adapter: <implementation>; sources sha256:<digest>`, which names the adapter that answered. 0 conforms, 1 differs (with the shortest sequence), 2 not decided (an adapter that breaks the protocol, dies, hangs, is not deterministic, or does not support the row; each says which request it was in). `--adapter-timeout <ms>` bounds each item of a request (10 s by default, or what the adapter declares). A search in which no command ran, in which a declared fault was never injected, or in which a declared lost answer or late effect never left a world other than the one the call failing before it left, or in which a stalled call was not ended, is exit 2.
- An adapter declares what it can do. A row it cannot serve is reported not supported (exit 2), never a pass; `--skip-unsupported` skips it, says so, and exits 3 (neither a pass nor an error). Interleaved rows (`inter`) need an adapter that declares `snapshot`, `points` and `pause`: it starts a command and holds it before the k-th outside call, runs another command beside it, says what the code holds, and resumes or gives the first up. The tool chooses the pairs and the points and decides the verdict. It compares **what the code holds at the end** with each serial order (A;B and B;A) and, **for `stays` only**, what it held while A was parked (the midpoint, after B): a row in a state a property says it must stay in must still be in it when A ends. A command that waits for what A holds (a lock) is **blocked**, not hung: A is resumed, B ends after it, and the pair is judged as the order A;B alone; only a pair in which nothing goes on after A is resumed (a real cycle) is a `HANG` finding, and it is never a hang of the tool. A command that gives up (`aborted`) where `check.cue` does not declare it in `aborts` is a difference. A runtime without threads declares the calls it cannot be held before (`"pausable": false`), and the report counts and names the points not run, and a row in which a point was not held is not decided (exit 2) unless `check.cue` declares its label in `unpausable`. An interleaved run in which no pair and no point was run is exit 2 (it proves nothing). docs/adapter-protocol.md has the contract.
- **The JVM adapter** is `kotlin/adapter-jvm`: the `Adapter` interface, `Wrap` (wrapping a port to report and fail its calls, or to lose their answers), `Blocking`, `Scheduler`, and a host process (`java -jar spectron-host.jar`, built by `./gradlew :adapter-jvm:hostJar`) that serves the adapters of its registry (here, the two stand-in services). A service uses the library in its own tests: it implements `Adapter` over its use cases and either serves them with `Host` or lets `SpectronSuite` do it (it starts the binary named by the `SPECTRON` environment variable, or `spectron` on the `PATH`, and serves the protocol over its pipes; with no binary it replays in process).
- **Two reference adapters.** The JVM adapter above, and a **Python adapter** in `adapters/python` (standard library only, Python 3.9 or newer; the library `spectron_adapter` and `host.py`), written from docs/adapter-protocol.md alone, with the cancel stand-ins ported to Python (`standin_cancel`): the same adapters (`cancel-v1`, `cancel-fixed`, `cancel-fixed-env-rw`, `cancel-fixed-env-cas`, `cancel-fixed-suspend`), run with `--adapter-cmd "python3 -B adapters/python/host.py"`. The rows of flows/cancel give the same verdicts, counts and reports through it as through the JVM adapter, but for the `Adapter:` line, and `run.sh` requires that. docs/adapters.md walks through the Python adapter as the guide to writing one.
- **`spectron adapter-test`** is the conformance kit: given `--adapter-cmd`, it runs a scripted session against the adapter and prints one line per check (handshake, honest capabilities, determinism, typed observations and digests, batching, handles, calls, faults, lost answers, late effects and stalled calls, held runs, error replies, the ends), `ok`, `FAIL`, or `n/a` for a capability it does not declare; exit 0 all pass, 1 a failure, 2 not run. It cannot establish that the adapter really calls the code (an adapter that answers from a recording passes): that is the Trust section's, and the kit's output says so. Both reference adapters pass it in `run.sh`, and the scripted adapter's lies that the kit can tell fail it (a call made twice where its answer was lost or that was late, a stalled call reported hung before the time it was given, for two).
- **The adapter is trusted** and must not be written or changed by the party whose code is gated (docs/adapter-protocol.md, "Trust"): the tool cannot tell an adapter that skips the command from one that runs it. The report names the adapter and its sources' digest, so a changed adapter is a changed report; a row's `args` may not name the adapter command (`check.cue` refuses it).
- What runs only on the JVM: `gaps`.
- `run.sh` runs every `seq`, `inter` and `fault` row both ways, in process on the JVM kernel and through the binary and the JVM host, requires the same reports byte for byte but for the `Adapter:` line (and the same report on three runs of the binary), exercises the binary against a scripted adapter that speaks the wrong version, lacks a capability, writes garbage, answers another request, dies mid-command, hangs, loses an answer it was never asked to lose (a lost answer or a late effect that leaves the world a failure before the call leaves is exit 2) and observes differently from one call to the next (each is exit 2 naming the step, with no process left), and against one that lies about holding a command (it says it holds it and has run it, holds it before another call, never holds it, resumes it at another call or in a world that is not B's, shows another world to `observe` than to `start`, or deadlocks); a lock that serialises the pair conforms, and two locks taken in opposite orders are a `HANG`, and prints the times of both paths per row.

## The four checks

One specification per flow drives all of them.

| # | Check | Needs | Answers |
| --- | --- | --- | --- |
| 1 | Specification | the specification only | Do the rules break a property? Shortest command sequence that does. |
| 2 | Replay | the code, through an adapter | Does the code do what the specification says? **Sequential**: every command sequence within the bounds. **Interleaved**: one command parked at an outside call while another runs (and events the outside world sends only in answer to an effect). **Faults**: each declared outside call failing before it reaches the outside, or (declared `lost`) after it took effect, its answer lost, or (declared `late`) timing out before it took effect, the effect landing after the command, or (declared `stall`) never answering until the code gives it up by a deadline of its own. Shortest difference. |
| 3 | Trace | a recorded list of state changes, or a table | Does the specification allow each step (`covers: all`, `own`, `creation`)? Is the table some reachable world (`snapshot`)? |
| - | `gaps` (self-check) | the flow's rows | If one rule of the specification or one choice of the code were wrong, would some row notice? Mutants nobody kills are listed. |
| - | `oracle` (second implementation) | the specification | Does the kernel's evaluator agree with a second translation of the program, generated by spectron and run inside pronto's released runtime, for every arrow that moves one instance alone, from every state, field value and payload within the bounds? A difference is a finding about one of the two. |

### The oracle: a second translation, run in pronto's runtime

For each machine whose arrows need no other instance, `spectron table` enumerates every single-instance commit within the bounds (every state, field values,
event and payload) with the kernel's answer, a move or a refusal with its reason. `ts/reducer.ts` generates from the lowered machine what pronto's reducer
compiler takes: guards written out from the data specs, `set` steps as one reduce, an absent `int?` as a sentinel (the smallest safe integer), and an event's ordered
guarded alternatives as one arrow into a transit state whose `always` list carries them in order. `ts/oracle.ts` compiles that with pronto's released
`compileMechaReducer`, steps every line with omnishell's released `mechaExecutor` (the compiled script in SES, as PLV8 runs it) and compares the move and the fields.

What is whose. Pronto's runtime decides the refusal mechanics (no arrow, a false guard and its reason), final states, the first-match order of the `always` alternatives,
the tier of an event (every event is also sent by the other tier and must be refused), and the checks of state shape and of what a rule may write. Spectron's generated
code decides guard truth (the operators, `all`, `anyOf`, `not`, `field`, `event`), the values a `set` writes, the absent-value rule, `ignore` and the encoding of the alternatives.
So the row catches the kernel's evaluator departing from that reading; it cannot catch an error in the reading itself, or in the lowering to the program, which both sides read.

The questions are not the table's word: `ts/questions.ts` derives them from the program's bounds, and the oracle exits 2 unless the table holds exactly those (naming the first
one missing or extra), the same pairs not comparable, the program and rules of the program file, and no refusal but an arrow's (never a bad command or a cycle).
Nothing of pronto's, omnishell's or mecha's is copied: `ts/deno.json` imports their sources by tag, `ts/deno.lock` pins their hashes, and `run.sh` checks that the tags are the
versions the CUE pins resolve. The binary holds them, builds with `--frozen`, and runs offline with `--allow-env=LOCKDOWN_*` (SES reads its own settings); it reads the table, the program and the rules files, and writes the report file. `run.sh` also feeds it planted tables (a changed target, a refused move made applied, a changed field: exit 1; a header only, a truncated table, a forged
skip, another program's table, a bad reason: exit 2) and a machine whose rule names would collide if joined.

### Guards written as pronto rules

A guard is data (a `spec`, which the kernel evaluates itself) or a rule written the way a pronto app writes one: a function of a rules file that pronto's own runtime runs. `flows/cancel-rules/` is the cancel flow with `isPermanent` and `isLate` in `rules.js`; its chart, properties and bounds are `flows/cancel/shared.cue`, which both flows name in a `// with:` line, so the two differ only in how the guards are written.

```js
// flows/cancel-rules/rules.js: a function body that returns the rules
const ABSENT = Number.MIN_SAFE_INTEGER;   // pronto has no absent value: an absent optional integer reads as this
return {
  isPermanent: ({event}) => event.permanent === true,
  isLate: ({context, event}) => event.canceled_at !== ABSENT && context.shipped_at !== ABSENT && event.canceled_at >= context.shipped_at,
};
```

```cue
machines: order: {
	rules: "flows/cancel-rules/rules.js"                     // the machine names its rules file
	guards: {
		isPermanent: {note: "..."}      // no `spec`: the rule named like the guard (`rule: "<name>"` names another)
		isLate:      {note: "..."}
	}
}
```

A guard with a `spec` is data; one without is the function of the rules file named like the guard. What the rule reads is the chart's own contract for the guard (`chart.setup.guards.isLate.reads`: payload fields, and `_time` for the clock, as in `flows/cancel/shared.cue`); the checks refuse a read that is not a payload field of the events the guard is taken on, a guard with neither a spec nor a rules file, and a rules file nothing uses (`schema/testdata/bad-rule-*.cue`, asserted by `run.sh`). A rule is handed the whole context and the payload fields its contract names, as pronto hands them.

**What decides a guard's truth.**

| Row | Who decides a rule guard |
| --- | --- |
| spec, seq, fault, inter, trace, gaps | The kernel asks pronto's runtime: the binary's own kernel in its own process, the JVM kernel through a sidecar (`spectron _rules-sidecar`, the binary: `SPECTRON` names it). Either runs the author's rule in pronto's released runtime: the rules file is compiled by `compileMechaReducer` (Jessie's restrictions, the contract of what the rule reads, the fuel) into a one-arrow machine, `ask --event--> yes` guarded by the rule, and stepped by omnishell's `mechaExecutor` (SES, as PLV8 steps it). The event is accepted when the rule answered `true` and refused with the contract's reason when it answered `false`. Spectron's own code decides nothing of the verdict. |
| oracle | Pronto's runtime, on the whole machine: the author's rule is called as it is from the translation's guard rule (`reducer.ts` generates only the call), with the whole state as its context. The kernel's table was made with the sidecar's answers, so both sides are pronto evaluating the author's rule; the row checks that the kernel takes the verdict into the same move, that the sidecar's encoding of a question (the absent value, the tier, only what is declared) agrees with the whole-machine one, and, since the translation hands the rule the whole context, that a rule that reads a field it did not declare disagrees with the kernel and is shown as a difference. |
| gaps | `flip-guard` negates a rule's verdict. The report says once that comparison mutants (`flip-cmp`) cannot be made for rule guards, so there is neither a kill nor a survivor to count (a rule has no comparison the kernel can see); a rule guard's boundary is tested by the rows that name it (the trace `late-boundary`) and by the self-test below. |

An error is never a verdict: the sidecar ending, a rule that throws, a rule that answers anything but a boolean, a rule missing from the file, a file that reaches for what Jessie forbids (`Date`), and a rule that reads a payload field it did not declare each stop the run with exit 2 and a message that names the guard. `run.sh` plants each one (`schema/testdata/rules/`) and a rule wrong at the boundary (`late-gt.js`, `>` for `>=`): the rows `trace-cancel-rules-late-boundary` and `seq-cancel-rules-fixed` then fail.

**The sidecar** (the JVM kernel's) is one `spectron _rules-sidecar` process per kernel run, started on the first question, never for a program with no rule (the data flows start none in a kernel row). It is the same binary, with the pins the oracle uses; it reads the rules files of the program and writes nothing. The binary's own kernel has no sidecar: it compiles each machine's rules once, in its process, and asks them there (a failure to compile is kept and raised at the first question, so a program whose rules are never asked is not an error of its rules). The sidecar speaks JSON lines on stdin and stdout and ends when its stdin closes, which is when the kernel's JVM ends however it ends, a kill included (`RulesTest` kills a kernel and watches the sidecar go; `run.sh` checks that no sidecar is left after each failed run). The JVM kernel finds the binary through `SPECTRON`, and the rules files from the working directory.

**What a rule is handed.** The whole context (every field of the machine, as pronto's state holds them), the payload fields its contract names, and `_time` when the contract names it, in milliseconds as pronto hands it (the program's own clock unit is `clockUnit`, hours by default, and is multiplied out). A payload field the contract does not name refuses the read (pronto's contract: an error). Pronto's compiler asks every rules file for `project` and `invariant`; both are about a whole state and a rule is asked of a fragment, so the sidecar and the oracle supply neutral ones (a file written for an app, with its own, works unchanged: its rules are the ones that run). An absent optional integer is `Number.MIN_SAFE_INTEGER`. A data spec's comparison is false on an absent operand; a rule has no such thing: pronto's state has no absent integer, so a rule that compares without looking is true on one (`event.canceled_at >= context.shipped_at` is true when the shipment is absent). Test for `Number.MIN_SAFE_INTEGER` explicitly, as `flows/cancel-rules/rules.js` does; run.sh plants the natural form and the code-side rows must fail on it. A rule may not be named `project` or `invariant`: the schema and the sidecar refuse it.

**Cost.** The explorer asks guards many times, so every answer is cached by (rule, event, the whole context, the declared payload, the time when declared); a repeated question never reaches the sidecar. The spec row of `cancel-rules` asks 160 times and puts 12 questions to the sidecar (isLate: the shipment and the late instant recorded, by the 4 instants; isPermanent: 2 values; 92.5% of the answers come from the cache) and takes about the same wall time as the data row (both are a JVM start). A cancel flow whose domains are widened to 60 shipment hours by 60 instants explores 733 worlds and 61,000 commits, asks 74,420 times and puts 3,723 questions (95%) to the sidecar: 2.2 s against 0.6 s for the data flow, about 0.4 ms per distinct question and nothing measurable per cached one. A flow whose context has many wide fields has as many distinct questions as combinations of the context the rule is handed, and pays 0.4 ms for each.

### Actions written as pronto reducers: a flow is a pronto machine plus an overlay

An action is data (`set` steps, which the kernel applies itself) or a reducer: a function of the machine's rules file that returns the whole new context, as a pronto app's machine writes its `reduce`. `flows/cancel-app/` is the cancel flow written as a pronto app writes it: the chart is the data flow's (`flows/cancel/shared.cue`, named in a `// with:` line), and `rules.js` holds both guards and the late cancel's reducer, which records the instant of a cancel that arrives after the shipment (`canceled_late_at`). The data flows write the same field with `set: {canceled_late_at: "$event.canceled_at"}`, so the three cancel flows write the same values and the dropped action is a mutant every one of them kills.

```js
// flows/cancel-app/rules.js (the reducer; the guards are as above)
recordLate: ({context, event}) => ({...context, canceled_late_at: event.canceled_at}),
```

```cue
machines: order: {
	chart: setup: actions: recordLate: {reads: ["canceled_at"], writes: ["canceled_late_at"]}   // the chart's own contract: what it reads and the only fields it may write
	rules: "flows/cancel-app/rules.js"
	guards:   {isLate: {note: "..."}}        // the rule named isLate; its contract is chart.setup.guards.isLate
	reducers: recordLate: {}                  // the rule named recordLate; `rule: "<name>"` names another
}
```

The arrow of the chart names the action (`actions: ["recordLate"]`) as a pronto chart does. An action is `actions` (data) or `reducers` (a rule), never both under one name (the check names the action), and a reducer's contract lists at least one write. A reducer is handed the whole context and the payload fields its contract reads, and `_time` when it reads the clock. A transition runs at most one reducer and no other action that writes fields (pronto updates the context once per event); the action's `also` carries effects, spawns and sends only. The checks refuse a contract that is missing, a name that is not a field of the machine, a payload field the event does not carry, a rules file the flow does not name, and a rules file no guard or action uses (`schema/testdata/bad-reduce-*.cue`, asserted by `run.sh`).

**The values.** The context a reducer is handed holds an absent `int?` as `Number.MIN_SAFE_INTEGER`; a reducer that writes that value to an `int?` field leaves it absent, and writing it to a plain integer field is an error that names the action (`state.<field>: invalid integer`), in both kernels. The clock: a rule reads `_time` in milliseconds, as in pronto; the flow declares its own unit (`clockUnit: "hour"` by default, or `"millisecond"`, `"second"`, `"minute"`, `"day"`) and the program's clock values are in it, so a reducer that adds a day writes `event._time + 86400000` and divides back to the unit of the field it writes.

**What the chart holds, and what the overlay still holds.** Pronto's chart holds the states and the arrows, the guards and the actions each arrow names, the context, the events and the contract of every guard and action (what it reads and writes); `run.sh` has pronto's own compiler (`#Reducer` of the pinned release) compile `flows/cancel-app`'s chart as it stands. It has no place for what spectron needs to explore the machine from outside, and the overlay still holds it: the properties (what must hold of every world); the bounds (the finite domains each value and instant is explored over); `startIn` (the states an instance may arrive in: pronto starts every machine in `initial`); the optional fields (pronto's state has no absent value, so absence is declared here); the env events (the other writers of the order, whose arrows are assumptions); `reads` of other instances; the guards' data specs; the key; `coverage`; and the names of the guards and actions that are rules (`rule`, when it is not the guard's own name). `flows/cancel-app` is 54 lines of chart (53 in `shared.cue`, 1 in `cancel-app.cue`) and 13 of rules against 27 of overlay (19 in `shared.cue`, 8 in `cancel-app.cue`), by `sed -n ... | wc -l` over those ranges.

**What decides a guard's truth and an action's writes.**

| Row | Who decides |
| --- | --- |
| spec, seq, fault, inter, trace, gaps | The kernel asks pronto's runtime for the verdict of a guard and the writes of a reducer: the binary's own kernel in its process, the JVM kernel through the sidecar (`op: "reduce"`, the same identity check, ids and dead-stays-dead as for guards). The rule is compiled by `compileMechaReducer` and stepped by omnishell's `mechaExecutor`, as for guards; a reducer's one-arrow machine is `ask --event--> yes` with `reduce`, and the written fields are read from the machine's new state. Spectron applies the fields the reducer wrote and no other. |
| table | The same, for every arrow of one instance. |
| oracle | Pronto runs the author's reducer directly, on the whole state, as the translation's machine, and the kernel's new row is compared with it. This proves that the kernel takes the value the reducer wrote into the same move. `flows/guards` gives it a reducer for each way a value is written (a literal, a payload field, the clock, arithmetic, a read-back between fields, an absent value in and out), each with a data twin, and compares the values they write. It does not prove the reducer is right: both are pronto running the same rule. |
| replay rows | Compare only the fields the row configures; the reducer's writes decide the specification's side. |

A reducer is asked once per transition and cached by (rule, event, the whole context, the declared payload, the time when declared).

An error is never a no-op: a reducer that throws, returns a non-object, writes a field its contract does not name, reads a payload field it does not name, writes a value outside the field's type, domain or the program's integer range, or is missing from the file stops the run with exit 2 and a message that starts `action <name> of <machine>`. `run.sh` plants each (`schema/testdata/reducers/`), and a reducer wrong at the boundary (it writes 0 where the cancel's instant is 1): `trace-cancel-app-late-boundary` then fails.

`gaps` drops a rule action like any other (`drop-action`), and it is killed in every cancel flow by the late-boundary trace; mutants inside a rule that writes fields cannot be made, and the report says so once, as it does for guards. `flows/cancel-app` explores the data flow's 27 worlds and 174 commits with the same verdicts.

**Limits.** One reducer per transition; `also` never writes; no mutants inside a reducer; the replay rows compare the configured fields only; the random differential (`ts/tests/generate.ts`) does not generate rule actions (a rules file would have to be written per program).

## Results

All 90 rows of the final run (`run.sh` prints the count). Seconds are per row, one run; replay, gaps and oracle rows run three times and must print the same report.

| Flow | Row | Verdict | Seconds |
| --- | --- | --- | --- |
| signup | `spec-signup-v1` | `contact_proven` violated (4 commands), `proof_fresh` violated (9), `one_code` holds | 2.4 |
| signup | `spec-signup-v2` | all four properties hold | 6.9 |
| signup | `seq-signup-v1-keyed` | differs: `reused_from`, 6 commands | 0.5 |
| signup | `seq-signup-v1` | differs: `reused_from`, 6 commands (the tie) | 0.5 |
| signup | `seq-signup-v1-keytie-keyed` | differs: `reused_from`, 7 commands (read order) | 0.7 |
| signup | `seq-signup-v1-keytie` | conforms: 61,685 states, 542,515 commands | 4.7 |
| signup | `inter-signup-v1` | differs: two `send_code` for one request | 0.3 |
| signup | `seq-signup-v1-v2` | differs at 2 commands: a trusted check is completed | 0.3 |
| signup | `seq-signup-fixed` | conforms: 197,319 states, 1,777,647 commands | 16.2 |
| signup | `inter-signup-fixed` | differs: a verdict between the send and the attach (reaction pair) | 0.3 |
| signup | `fault-signup-v1-keytie` | differs: a lost answer leaves a code sent and nothing saved, and the retry sends a second | 0.4 |
| signup | `fault-signup-fixed` | differs: a failed send leaves a claim and no code | 0.3 |
| signup | `seq-signup-fixed2` | conforms to depth 8: 68,295 states | 2.5 |
| signup | `inter-signup-fixed2` | conforms: 2,824 pairs, 664 reaction runs | 3.2 |
| signup | `fault-signup-fixed2` | differs: after a lost answer the claim is taken back and the retry sends a second code | 0.5 |
| signup | `fault-signup-lookup` | differs: a send still in flight is not found, the claim is taken back, and the retry sends a second code | 0.5 |
| signup | `fault-signup-fixed3` | differs: the send has no deadline of its own (STALL at 500 ms) | 0.6 |
| signup | `fault-signup-keepclaim` | differs: the deadline gives the send up and the claim is kept, so the retry sends nothing | 0.6 |
| signup | `fault-signup-fixed4` | conforms: 332 faults, 332 lost answers, 332 late effects, 332 stalls injected, 1,328 retries | 1.0 |
| signup | `trace-signup-good` | no violation | 0.3 |
| signup | `trace-signup-reuse-chain` | PROPERTY BROKEN at step 7 (`proof_fresh`) | 0.3 |
| signup | `trace-signup-reuse-chain-v2` | VIOLATION at step 6 | 0.3 |
| signup | `trace-signup-snapshot-reuse` | reachable, witness of 6 commands | 0.4 |
| signup | `trace-signup-snapshot-reuse-v2` | VIOLATION: no world shows `contact_check/2 completed` | 0.6 |
| signup | `trace-signup-snapshot-stale` | VIOLATION: each row reachable, not together | 0.6 |
| signup | `trace-signup-denied-v2` | no violation (3 steps), kills a mutant without code | 0.3 |
| signup | `oracle-signup-v2` | the kernel agrees with the generated translation in pronto's runtime on 1,124 single-instance commits (44 of `signup`, 1,080 of `contact_check`, 116 applied, 1,008 refused as an event the state does not take); no guarded arrow is among them; 2 (state, event) pairs not comparable (`check_contact`: spawn and send; `verify`: send) | 0.5 |
| signup | `gaps-signup` | 13 mutants, 12 killed without the code, 1 equivalent survivor; 5 of 5 code flags killed | 3.5 |
| cancel | `spec-cancel` | `cancel_final` holds | 0.2 |
| cancel | `seq-cancel-v1` | conforms: 27 states, 414 commands | 0.2 |
| cancel | `inter-cancel-v1` | differs: `canceled` becomes `canceling` (192 of 440 differing runs) | 1.9 |
| cancel | `seq-cancel-fixed` | conforms | 0.3 |
| cancel | `inter-cancel-fixed` | conforms: 3,120 pairs, 4,980 runs | 1.6 |
| cancel | `seq-cancel-fixed-suspend` | conforms (suspend use case, same counts) | 0.3 |
| cancel | `inter-cancel-fixed-suspend` | conforms (same counts) | 2.5 |
| cancel | `inter-cancel-fixed-env-rw` | differs: another writer overwrites `canceled` (differing runs as in `out/inter-cancel-fixed-env-rw.txt`) | 1.8 |
| cancel | `inter-cancel-fixed-env-cas` | conforms with the writer's lost race declared: 5,850 pairs | 2.5 |
| cancel | `trace-cancel-good` | no violation | 0.3 |
| cancel | `trace-cancel-bad` | VIOLATION at step 2, `cancel_final` | 0.2 |
| cancel | `trace-cancel-late-boundary` | no violation (the comparison's boundary) | 0.2 |
| cancel | `trace-cancel-early` | VIOLATION (before the boundary) | 0.2 |
| cancel | `trace-cancel-unrecorded-write` | VIOLATION | 0.2 |
| cancel | `trace-cancel-wrong-payload` | VIOLATION | 0.3 |
| cancel | `trace-cancel-owned-move` | VIOLATION | 0.2 |
| cancel | `trace-cancel-unowned` | no violation: 1 not covered, 1 allowed | 0.2 |
| cancel | `trace-cancel-overwrite` | VIOLATION: `canceling` left for `shipped` by no arrow | 0.2 |
| cancel | `trace-cancel-env-declared` | no violation: declared env arrow | 0.2 |
| cancel | `trace-cancel-own-overwrite` | VIOLATION (`covers: own`) | 0.2 |
| cancel | `trace-cancel-own-stays` | VIOLATION (`covers: own`) | 0.3 |
| cancel | `oracle-cancel` | the kernel agrees with the generated translation in pronto's runtime on all 360 single-instance commits (150 applied, 210 refused); none not comparable | 0.3 |
| guards | `oracle-guards` | every guard form and comparison operator, and every way a reducer writes a value (`reduced` against its data twin `written`): all 11,268 single-instance commits agree (9,216, 972 and 1,080 in its three machines) | 3.3 |
| cancel | `gaps-cancel` | 55 mutants, 20 killed without the code, 55 killed, 0 survive (the dropped late-cancel action among them); 2 of 2 code flags killed | 1.7 |
| cancel-rules, cancel-app | every row of `cancel` | each has the same row under its own name (`spec-cancel-app`, `trace-cancel-app-late-boundary`, `oracle-cancel-app`, `gaps-cancel-app`, ...), the same verdict and the same counts (27 worlds, 174 commits); `gaps-cancel-app` has the data flow's mutants less its 2 comparison mutants | 0.2 to 2.2 |

| Defect | Found by | How it reads |
| --- | --- | --- |
| Reuse of a skipped check (signup rules) | check 1 on the v1 rules | `contact_proven: VIOLATED`, 4 commands |
| Endless reuse window (signup rules) | check 1; check 3 on a recorded chain | `proof_fresh: VIOLATED`, 9 commands; `PROPERTY BROKEN at step 7` |
| Send before save (signup code) | `inter-signup-v1` | `outbox contact_check/1 send_code: specification 1, code 2` |
| Canceled order back to `canceling` (cancel code) | `inter-cancel-v1` | `order/1.state: specification canceled, code canceling` |
| Corrected signup stand-in: a verdict arriving between the send and the attach finds no check, which stays pending | `inter-signup-fixed` (reaction pair) | `B: specification applied, code refused (no pending verification)` |
| Corrected signup stand-in: a send that fails after the claim leaves a pending check with no code | `fault-signup-fixed` | `outbox contact_check/1 send_code: specification 1, code 0` |
| Other writer reads, is preempted by a cancel, writes over the canceled order | `inter-cancel-fixed-env-rw` | `cancel_final: order/1 left canceled for shipped` |

The first two are defects of the rules, so the code conforms to them: the replay cannot find them and should not. They show
when the code is replayed against the corrected rules (v2): `seq-signup-v1-v2`, 2 commands. `signup-fixed2` corrects
the two stand-in defects and conforms; `cancel-fixed-env-cas` (the other writer writes only if the row is as it read it)
conforms, with the caveat under limits 8.


### What the examples show beyond the planted defects

1. **The specification is more exact than the code about ties.** Two checks of one contact created in the same hour: the
   specification's read takes the highest key, the stand-in the one saved last, so a third request reuses a different check
   (`reused_from` 3 against 1). In SQL the order among equal `created_at` is unspecified; the language cannot say "any of
   the newest". The same code on a database that orders ties by key conforms (`seq-signup-v1-keytie`).
2. **A read ordered by key is not a read ordered by time.** `v1-keyed.json` reads the highest key; the code takes the newest by
   creation time. They disagree at 7 commands (`seq-signup-v1-keytie-keyed`). The fix is one line (`orderBy`,
   `flows/signup/v1.patch.cue`).
3. **Cancel loses other writers' updates, not only cancels.** Besides `canceled` to `canceling`, runs differ in replies only:
   two transient cancels both report WRITTEN, and a move to `error` or `shipped` is overwritten with `canceling`.
4. **The conditional writer's lost race.** `cancel-fixed-env-cas` would conform only because the lost write counts as "did not
   run": in reality the writer's side effect ran and the status write was lost. It is therefore a declared give-up (`aborts`), named in the report.
5. **The read-then-write writer breaks the corrected cancel**: 234 differing runs (`out/inter-cancel-fixed-env-rw.txt`): the cancel is lost to a stale status (50 runs `canceled` becomes `error`, 8 each for other statuses), and in 6 runs `cancel_final` breaks (`canceled` left for `shipped`).
6. **35 of the 54 cancel mutants are killed only through the code** (`gaps-cancel`: 19 without it). Rows that need no code
   leave two thirds of the rules to the replay.
7. **A count is not a verdict.** `gaps` ignores a change in `(N worlds searched)` when it judges a kill; without that, a
   snapshot row would seem to kill `flip-guard contact_check.code_sent.verify#1 (rejected)`. One cheap trace
   (`trace-signup-denied-v2`, a wrong code denies the contact check) kills it with no code: 12 of 13 signup mutants are killed without the code, one
   survives (equivalent).

## How a failure reads

Check 1 (`out/spec-signup-v1.txt`, shortened):

```
contact_proven: VIOLATED
  A signup from a channel that is not trusted is confirmed only on a code typed and accepted for that contact.
  shortest ledger: 4 commands, 2 creates
  violation: signup/1 entered confirmed with no contact_check.verify.approved evidence for contact=7
```

Check 2, interleaved (`out/inter-signup-v1.txt`):

```
A: send signup/1 check_contact
B: send signup/1 check_contact
A was parked before its 3rd outside call (ContactCheckRepository.findLatestByContactAndStatusSince); B ran to completion; then A resumed.
code replies: A aborted (DuplicateKeyException: ...); B applied

serial order B alone (A aborted) predicts: B applied
  ! outbox contact_check/1 send_code {contact=7, request=1}   | outbox contact_check/1 send_code {contact=7, request=1} x2
The observed outcome matches no serial order.
Difference: outbox contact_check/1 send_code: specification 1, code 2
```

Check 2, a reaction (`out/inter-signup-fixed.txt`): B is a verdict the outside world sends only after the code was sent.

```
A: send signup/1 check_contact
B: send contact_check/1 verify {ok=false}
A was parked before its 5th outside call (ContactCheckRepository.linkCodeReference); B ran to completion; then A resumed.
B answers A's effect send_code, so only the order A;B is serial.
code replies: A applied; B refused (no pending verification)
  ! contact_check/1 denied {...}  | contact_check/1 code_sent {...}
Difference: B: specification applied, code refused (no pending verification) (and 2 more)
```

Check 2, a fault (`out/fault-signup-fixed.txt`):

```
command: send signup/1 check_contact
its 4th outside call (VerificationPort.dispatchCode) failed before it reached the outside (injected)
code reply: crashed (VerificationUnavailableException: ...)
must hold after (check.cue faults): retryable (the same command, run again without the failure, gives the specification's reply and world)
retry reply: refused (the request already has a check)
  ! outbox contact_check/1 send_code {contact=7, request=1}  | (no outbox contact_check/1 send_code)
Difference: outbox contact_check/1 send_code: specification 1, code 0 (and 1 more)
```

Check 3 (`out/trace-cancel-bad.txt`):

```
  2. t=1  order/7 canceled -> canceling
       VIOLATION
Verdict: VIOLATION at step 2 (line 3): order/7 canceled -> canceling
  property cancel_final
  order/7 left canceled for canceling, and cancel_final says a canceled or canceled_after_shipment instance stays
```

Check 3, a snapshot (`out/trace-signup-snapshot-reuse-v2.txt`): a table read once, against the v2 rules.

```
Verdict: VIOLATION: no world the specification reaches within the bounds shows these rows (16467 worlds searched)
  no reached world shows: contact_check/2 completed {contact=7, created_at=20, reused_from=1}
```

`gaps` (`out/gaps-signup.txt`, shortened):

```
specification mutants: 13; killed without the code (checks 1 and 3): 12; killed: 12; surviving: 1
  flip-guard contact_check.code_sent.verify#1 (rejected)  | trace-signup-denied-v2
surviving mutants (no row kills them):
  drop-guard contact_check.code_sent.verify#1 (rejected)
code mutants of signup-fixed2: 5; surviving: 0
  signup-fixed2~compensateFailedSend | fault-signup-fixed2
fingerprint of signup-fixed2: no divergence (200 pairs of states compared, d=2)
Verdict: survivors as pinned (1 surviving, none new, none closed)
```

The survivor is equivalent: `rejected` is `not approved`, tried second, so dropping its guard changes nothing.


### Pointing at lines: `--where`

`spectron trace`, and `spectron replay` in `seq`, `fault` and `inter` modes, take `--where` (and `--html <file>`, below). It adds lines to the report, and changes nothing else: take them out (`sed '/^ *@spec /d; /^ *@code /d'`) and the report is the one a run without the flag prints, byte for byte (the JSON report is never changed).

`@spec` lines say how the specification decided what it predicts, and where that is written: for each command, the guard that held or failed with the values it read, the arrow taken or ignored, and the `file:line` in the flow's CUE (or the rules file). The positions are in a sidecar beside the program, `<name>.pos.json`, which `spectron where` makes (`spectron where --program flows/cancel/cancel.json --out flows/cancel/cancel.pos.json flows/cancel/cancel.cue flows/cancel/shared.cue`); a sidecar that is not there leaves the lines with names only, and one made from other bytes than the files it names is refused (exit 2, "is stale"). With an adapter that declares `sites`, `@code` lines say where in the code each outside call was made from, `file:line function`, and where A was parked; with `lines`, `@code A ran to the park`, `@code B ran` and `@code A ran after resuming` say which lines of the code files ran (the Python adapter declares `lines`, the JVM host only `sites`). `--html <file>` (it implies `--where`) writes the same evidence as one self-contained page: a timeline of the steps, the specification's files with the guards and arrows that decided each move, and the code files with the calls and the lines that ran. The page has no external address, is the same bytes each run, and says that a difference is as often in the specification, the check overlay or the adapter as in the code.

```
serial order A;B predicts: A applied, B applied
@spec A order/1 order.pending.cancel#0 isPermanent fails: $event.permanent=false  flows/cancel/cancel.cue:14
@spec A order/1 order.pending.cancel#1 taken -> canceling  flows/cancel/shared.cue:20
@spec B order/1 order.canceling.cancel#0 isPermanent holds: $event.permanent=true  flows/cancel/cancel.cue:14
@spec B order/1 order.canceling.cancel#0 taken -> canceled  flows/cancel/shared.cue:25
    predicted                | observed
  ! order/1 canceled {id=1}  | order/1 canceling {id=1}
```

The report then reads: the code stopped at `canceling` where the specification's second `cancel` (B) takes the arrow at `shared.cue:25`; the first one's write was made without checking the status (`@code A parked before OrderRepository.update` names the line).

### Exporting a failing test: `--test`

`spectron replay --test <file>` asks the adapter (capability `test`, protocol 1.3) for a test of the difference it found, and writes it into `<file>`; the report is the one without `--test`, and the file is empty when no test was exported (stderr says
`wrote a failing test to <file>` or `no test written to <file> (it is empty): <why>`). The test is the adapter's text, in the code's own language and harness: it fails on the code the difference was found on and passes once the code does what the specification says
on that path. `replay` opens the file with its report files, before it gives up writing; it never runs the test.

- **What is exported (phase 1):** a sequential difference (the whole path), a fault difference (a call made to fail, lost or late: the test finds the call by its label and occurrence, and runs the command with the fault), and an interleaved difference (a pair held at an outside call).
  Not exported: a command that made no progress (`HANG`), a stalled call, a difference in the sequential suffix after a pair (`SUFFIX`), a row that left a stays state while A was held (`STAYS`); the file is empty and stderr says which.
- **The test calls the adapter library** (`spectron_adapter.testing` in Python, `spectron.Exported` on the JVM): it drives the code through the adapter as the replay did, so it needs the adapter's code on its path. The comparison is the replay's.
- **A fault test fails, not skips, when the call is gone:** if the code no longer makes call `<n>` to `<label>`, the test fails with `this test no longer applies; delete it`.
- `SPECTRON_TEST_ADAPTERS` (Python) and `-Dspectron.test.adapters` (JVM), `from=to[,from=to]`, run a test exported from the bare adapter name `from` on another build of the code (the build is whole: the mutant is dropped): a project fixes its code under the same name, and `run.sh` uses this to show that each exported test fails as found and passes fixed.

## The specification format

A specification is data, written in CUE and exported to JSON. A flow is a `#Flow` (`schema/flow.cue`): each machine's chart IS a
[pronto](https://github.com/bonisoft3/pronto) machine (`mecha.#Machine`, from the pinned pronto release, whose closed schema `cue vet` enforces: a field
it does not know is refused), and spectron's overlay sits beside the chart in the same machine. The overlay holds what a pronto chart does not say: the key field,
`startIn`, `int?` fields, which events are `env`, the reads of other instances, the guards as data and the actions as step lists; the flow adds properties,
coverage and bounds. `#Lower` turns the flow into a `#Program` (`schema/program.cue`, the lowered form, internal), the JSON the explorer, the replay
and the trace check read. Every flow is written this way (`cancel`: one machine; `signup`: two, with a read, a spawn and sends), and each lowers to the committed JSON beside it, which `run.sh` re-exports and compares. A lowered `#Program` has:

- **machines**, as XState v5 configuration (`config`: states, `on`, guarded transitions tried in order, final states) plus a `setup`
  (types, `reads`, guards, actions). Events have a tier: `outside` (what the flow's own code receives, the commands you replay), `inside` (delivered only by another machine's `send`)
  and `env` (a move another writer makes);
- **guards** as a small predicate language: `field`, `event`, `exists`, `not`, `all`, `anyOf`, and `{cmp: [op, a, b]}` with `< <= == != >= >`
  over event fields, own fields, reads, `$now` or an int (no arithmetic; an absent `int?` operand makes it false), or, instead of a `spec`, a **rule** of the machine's rules file
  (a rule named like the guard: see "Guards written as pronto rules");
- **actions**: `set`, `effect`, `spawn`, `send` (the only way one machine triggers another);
- **properties**: `tracesTo`, `fresh`, `effect ... max`, `stays`;
- **bounds**: instances, the clock, the default int domain (`contacts`), `values` per field, `depth`.

Features that exist because the code being checked already exists:

| Feature | Why |
| --- | --- |
| `config.startIn` | A row can be in any status when the flow first meets it. |
| event tier `env` | Other writers move the same row. Declared as arrows, so properties cover them and a trace tells "outside this flow" from "forbidden". |
| `#Read.orderBy` | The code orders by a column; without it a read takes the highest key. |
| property `stays` | "Once canceled, stays canceled" as a named property checks 1 and 3 cite. |
| `coverage: partial` | A flow does not know the row's whole life: an unexplained step is "not covered", not a violation. |
| `bounds.values`, `bounds.depth` | Domains for inputs other than `contact`; a search depth. |
| `{cmp: [op, a, b]}` guards | Compare an instant in the payload with a field of the row. |
| `int?` fields | A field that may be absent; a null operand makes `cmp` false. |
| `check.cue` (beside the program) | What the replay compares, its bounds, the expected rows. Exported to `flows/<flow>/check.json`, which `SpectronSuite` reads; `run.sh` fails when it drifts. |
| `check.faults` | Outside calls that may fail before they reach the outside; `after: unchanged` or `retryable`; `lost: retryable` for a call whose answer may also be lost after its effect (adapter capability `lose`); `late: retryable` for a call that may also time out before it takes effect and take it after the command (capability `late`); `stall: true` for a call that may also never answer, which the code must give up by a deadline of its own, and which is then judged by the label's own `after` (capability `stall`). |
| `check.reactions` | An event the outside world sends only in answer to an effect of the same instance. |
| `check.aborts` | Env events whose writer may give up on a lost race (default none). An interleaved report with any declared says how often each happened and which declared ones never did (`declared give-ups (check.cue aborts): ...`): a give-up nothing used is a claim nothing tested. |
| trace `covers` | `all`, `own` (only the flow's writes; gaps bridged by declared env arrows, else judged), `creation`, `snapshot` (each row once, no history). |
| `check.gaps` | The mutation self-check: bounds, rows skipped, code base, fingerprint probe, pinned survivors. |

`KernelGoldenTest` pins the explorer's counts for the signup rules (108,321 worlds, 185,637 commits) and its two shortest ledgers
against recorded reports in `flows/signup/golden/`.

What cannot be expressed:

- **"Any of the newest."** A read is deterministic; the code's tie order is the database's.
- **A verdict keyed by verification id.** The specification's `verify` is keyed by request, so the stand-in's lookup by
  verification id is only reached through the reaction pair.
- **A lost race as a specified outcome.** It is a declared give-up of one env writer; what the writer does after losing is not modelled.
- **A late effect at another moment**: it lands once the command returned, before anything else; landing during the command, after the retry, or after the clock moved is not tried. **A stalled call that lands after the code gave up** is not tried (`late` covers a landing, with an injected timeout); a stall is judged on wall time: the code's deadline must be well under `--hang-ms`, and a longer one is reported as none. A call the code gave up while its command kept running past `--hang-ms` is reported the same way (`hung`, STALL). `leaked` is what the adapter can see: the JVM host waits for the held thread to leave the port, so what that thread writes after leaving it is not watched; the Python host waits for the command's task.
- **A lost answer retried later**: the retry is the same command at the same instant, right after; a retry after other commands, or after the clock moved, is not tried.
- **Arithmetic** in guards.

## What you write per flow

Measured with `wc -l` (lines include comments):

| | signup | cancel |
| --- | --- | --- |
| Specification | 234 lines of CUE in all: `shared.cue` 81 (the request machine, properties, bounds), `v1-keyed.cue` 82, `v2.cue` 65 (the check machine of each rule set), `v1.patch.cue` 6 | 98 lines of CUE (`cancel.cue`: the chart and the overlay) |
| Adapter | 129 (`SignupAdapter.kt`) | 121 (`CancelAdapter.kt`) |
| Check overlay (`check*.cue`) | 170 in 4 files | 161 in 5 files |
| Traces | 5 files | 12 files |

The tool, written once, main sources: kernel 1772 lines (Program, Kernel, Explorer, Mutate, TraceCheck, Snapshot, reports),
spectron 1691 (replay, gaps, reports, scheduler, wrap, CLI, `SpectronSuite`, the two adapters). Unit tests: kernel 529, spectron 789.
Stand-ins: 541 lines, tests 347.

The adapter is ordinary test code; its `observe()` deserves review, because it is trusted. A person who owns the flow
should approve the states, the arrows and above all the properties.

## What the tool cannot see

| Gap | 1 spec | 2 replay | 3 trace |
| --- | --- | --- | --- |
| Rules that break a product property | **finds** | no (the code conforms to wrong rules) | finds, when the trace holds what the property needs |
| Code that departs from the rules on some input within the bounds | no | **finds** | finds if production took that path |
| A read-then-write race between two commands | no | **finds** (one preemption, at every outside call) | no: a trace is serial |
| Three-command races, database isolation anomalies | no | no | sometimes, after the fact |
| Paths outside the bounds | no | no | **finds**, for what production did |
| Logs, metrics, latency, a call to a port nobody wrapped | no | no | no |
| Effects missing or duplicated | property `effect max` | **finds** (outbox as a multiset) | only if the outbox is in the trace |
| State `observe()` hides | no | partly: `fingerprint()` | no |
| Whether the specification is the one the business wants | no | no | no |
| A rule no row holds | no | no | no; `gaps` finds it |


## Limits

Every limit below is true of this tree.

1. **Bounds.** A verdict holds within 3 instances (cancel: 1), the listed contacts, clock and values, the depth and the prefix/suffix; `gaps` survivors and kills too (gap bounds are smaller: signup 2 instances, depth 6).
2. **Snapshot.** A field a row does not list is unconstrained; keys must be `1..n`; the header must list every machine of the program (else `TraceError`); a value outside the bounds, or a search cut by `bounds.depth`, is exit 2 "not decided", never a violation. Non-input fields are checked against the clock plus the instance keys only.
3. **`covers: own`** cannot see an overwrite after the flow's last write, assumes unrecorded moves followed the declared env arrows, and says nothing about when they happened.
4. **Partial coverage.** Leaving or entering a state the flow owns is still judged: every legitimate exit must be declared as an env arrow.
5. **Interleaving** is one preemption, at outside calls only. Points never fall inside a transaction or between a port's return and the command's end. Mid-command observation sees uncommitted writes, which the stand-ins do not model. B always runs whole; `advance` is never one of the pair. The world compared is the committed state as another client would read it, so what a held command has not committed is not in the midpoint. **The order of the outbox is not compared**: the outbox is a multiset, in the specification and in the comparison, so two commands that send in an order the code's consumers could tell apart are not told apart by any row.
6. **Reactions** answer only A's effects, with no chains. A reaction is delivered only at a later outside call, so an effect made by A's last call is never tested mid-command.
7. **Faults** happen before the call, or (declared `lost`) after the call took effect with its answer lost, or (declared `late`) timed out before it took effect and landed after the command; only up to the interleaving prefix, never in env writers, never combined with preemption; a lost answer or a late effect is judged only by `retryable` (one retry, same instant), and a stalled call by the label's own `after`, after the code gave it up by a deadline of its own. A fault row that injects none, a declared lost label whose lost answers never left a world other than the failure before the call, a stalled call the adapter could not end, or a conforming interleaved row whose declared reactions never ran, is an error, not a pass.
8. **`aborted` means "did not run".** The adapter decides which give-ups are legal; an env abort must be declared in `aborts`. Nothing checks what the writer's caller does after a lost race (whether it retries).
9. **Trusted code.** `observe()`, `fingerprint()`, `snapshot()` and `restore()` are trusted. The fingerprint probe compares `fingerprint()` against `snapshot()` only; on the stand-ins it is complete by construction, and it cannot see what `restore()` misses.
10. **"Killed" means a verdict line changed** (counts in parentheses ignored; a row that exits 2 on a mutant is "not decided", not a kill). A kill by a row whose baseline already DIFFERS may come from the defect itself. The survivor is pinned with its equivalence argument above.
11. **`Wrap` uses `java.lang.reflect.Proxy`**: interfaces only, no class-based beans, no `Flow` ports; inline-class method names lose the part after `-`. A suspend port that never resumes is a `SchedulerHang` after 10 s, and a continuation resumed twice throws (a suspend port's continuation is now always wrapped, not only when `done` is given, so that a lost answer reaches the caller on resume; `LoseAt` and `LateAt` assume the calls of a command are sequential; a late suspend call is made through `Blocking.run`, 10 s); the `spectron-hop` threads of a hung run are still not tracked by the scheduler, so a hung run can leak a coroutine that writes after the next `restore()`.
12. **Everything runs on stand-ins.** `inter-signup-fixed` does not conform (a planted defect); `signup-fixed2` does not conform under faults (a send whose answer was lost is sent again), `signup-lookup` does not either (a failed send is looked up, and a send still in flight is not found, so it lands after the claim was taken back), `signup-fixed3` does, and `cancel-fixed-env-cas` conforms with limit 8.
13. **`cancel.cue` traps**: `to_shipped` does not set `shipped_at`. `env-declared.jsonl` passes only because the seed puts the row's post-move fields into the pre-move creation; an export from a service whose shipment step writes `shipped_at` would give "not covered" instead of "outside flow". The second line of `inter-cancel-fixed-env-rw` needs such a world too.
14. **Rule 3b** fires where it should not,: under `creation` coverage it judges `r.to`, which that coverage does not make meaningful; under partial coverage a legitimate move out of an owned state that the specification does not model is a VIOLATION; a two-row commit logged without `tx` trips it; bridge commits drop their own property violations (check 1 catches that case). It cannot explain away an overwrite through env arrows that are not declared.
15. **Time and three fields are the adapter's**: the repository records hours (`created_at`), applies the 24 h window (the use case's `since` is ignored) and `trusted` comes from the request. A change to the window's length would change no verdict. `signup`'s state is derived by the adapter from its check: that machine is a definition here.
16. **The tie finding depends on hour-sized time**: with real timestamps "the later save wins" is simply "newest".
17. **The replay does not evaluate properties** (only differences of state, outputs and replies; `cancel_final` is cited by checks 1 and 3, and by the `STAYS` difference of the interleaved row).
18. **Trace check.** The world set is capped at 1,000 (a capped run exits 2); a property is reported only when broken in every consistent world; `covers: all` means every write by anyone. The exporter maps a status column to the specification's states; a service that keeps no status history for signups would export creation rows plus final states. Env arrows and `startIn` in the cancel specification are assumptions about the order's life, not read from code.

20. **`--where` positions** come from a scan of the flow's CUE, not from CUE's own evaluation: a name is placed at its first literal occurrence (a guard or an action, at the last: where it is defined), a list is read when its elements are written out, a name made by a comprehension over a non-literal list is not placed (`spectron where --complete` fails on any name left without a line). A sidecar is bound to the bytes of the files it was made from and is refused when they change. `@code` lines are the adapter's word (docs/adapter-protocol.md, Trust): the tool checks their shape and that the same run gives the same lines, not that they ran. A site is the innermost frame in a declared code file; B's calls have no sites; lines are a set per part of a pair, taken on the report's own rerun (checked for the same reply and world, not for the same lines), and Python's line events vary with the Python version; the JVM host reports lines only as the lines host (`kotlin/adapter-jvm-lines`, below) with JaCoCo's agent, and fault rows get no code lines. The page's code files are read by the tool, between the adapter's `hello` and the point where it gives up reading, and shown only when they match the digest the adapter declared (at most 200 files, 512 KB each, 4 MB in all).

19. **The oracle compares one instance's step, against a translation spectron wrote.** It runs a second translation of the program, generated by spectron, inside pronto's runtime. Pronto decides refusal mechanics, final states, the order of `always` alternatives and the tier; guard truth, `set` values, the absent-value rule (a comparison on an absent value is false), `ignore` and the encoding of alternatives are the generated code's. It therefore catches the kernel's evaluator departing from that reading, and cannot catch an error in the reading, or in the lowering to the program. An arrow that spawns, sends or reads another instance (`exists`, `<read>.<field>`) has no line: pronto's runtime steps one instance (signup's `check_contact`, which spawns and sends, and `verify`, which tells the request, are listed in the report as not comparable, with why). Of the two rows on the flows, signup's compares no guarded arrow, and cancel's two guards are one `>=` and one flag; the guard forms and operators are exercised by `oracle-guards`, a machine written for that. Effects (`effect` steps, the outbox) and properties are not compared, nor are sequences of commands, interleavings, trace checks and the bounds' exploration: those stay with the kernel. A refused or dropped trigger from another machine's send is a refusal here. The table enumerates every combination of the field domains, reachable or not. The `$now` of a line is the step's time in the program's unit (hours), where pronto's own `_time` is milliseconds.

## Where it sits in CI

Measured on one laptop (final run), in-memory stand-ins, one JVM a row:

| Check | When | Time here |
| --- | --- | --- |
| 1 specification | pull requests that touch a specification | 0.2 s (cancel) to 6.9 s (signup v2) |
| 2 replay, sequential | pull requests that touch the service or specification | 0.2 s to 16.2 s (1.78 M commands) |
| 2 replay, interleaved | same | 0.4 s to 5.4 s (10,052 runs) |
| 2 replay, faults | same | 0.3 s to 0.4 s |
| 3 trace, snapshot | nightly against exported history, or on an incident | 0.2 s to 0.5 s for a few rows; not measured on real volumes |
| `gaps` | when a specification or a flow's rows change | 3.5 s (signup), 1.7 s (cancel) |
| `oracle` | when a specification, the kernel's table or the pronto pin changes | 0.3 s (cancel), 0.3 s (signup v2) and 3.5 s (guards) on the binary, the table included |

Against a real service the replay's cost is the database: each command is a transaction and each `snapshot`/`restore` a reset
or savepoint, not measured. At 1 ms a command the largest row would take about 30 minutes, so pull requests would use cut
bounds and the full bounds would run nightly. An estimate, not a result.


## What real services additionally need

Done here: suspend ports (`Wrap`, `Blocking`), a one-call suite (`SpectronSuite`, `HOWTO.md`). Still needed:

- **A real database in CI** at production's isolation level, with a fast reset; real races depend on isolation and locks, which the scheduler does not model.
- **A trace exporter** per table (status history, outbox) into the JSONL format, with keys and states only, no customer data.
- **Owners**: a person who owns each specification, its properties and its adapter's `observe()`.

## What is not settled

- Whether other code has these defects under a database-backed repository.
- Whether the bounds are enough.
- The cost on a real database, and whether `snapshot`/`restore` can be made cheap.
- Who owns a specification when the prose spec and the code disagree.
- The tie finding: nondeterministic reads ("any newest") or a row sequence.
20. **Guards and actions written as rules** are pronto's to decide, with these limits.
    - A rule sees only what it declares. A context field it reads and did not declare is `undefined`, so its answer does not depend on that field (the cache stays sound) and may be wrong; a payload field it did not declare is an error. The oracle row hands the translation the whole state, so a rule that needs a field it did not declare shows there as a difference, when the field's value changes the answer.
    - A rule reads nothing of other instances.
    - `flip-cmp` has nothing to flip in a rule: a wrong comparison inside one is told apart only by the rows that exercise its boundary (put the boundary in `bounds.values`, and a trace on it).
    - A rules file's own `project` and `invariant` never run (a rule is asked of a fragment of a state).
    - The truth is pronto's runtime's, which is only as right as the rule: nothing checks the rule against the business, only the code against the rule. The oracle row of a rules flow checks the kernel and the sidecar's encoding of a question against the whole-machine translation, and not the rule against an independent reading of it: both are pronto evaluating the same rule.
    - The first question of a run pays the sidecar's start (about 0.4 s), and a machine's rules are compiled once, then. A rule that runs away is ended by pronto's fuel; a sidecar that does not answer is ended after 60 s and the run is an error.
- What a team does with a surviving mutant that is not equivalent: the rule is to add the cheapest row, as `trace-signup-denied-v2` did once.

## Layout

```
README.md               the introduction
docs/reference.md       this file
HOWTO.md                adding a flow: specification, overlay, adapter, traces, running, gaps
skills/spectron/        SKILL.md: an agent skill that walks an agent through checking a project's code with spectron (which check, writing a flow, running it, using it as a gate)
LICENSE, NOTICE         GPL-3.0
run.sh                  every check; exits 0 only when every row holds
docs/                   adapter-protocol.md (the contract of the adapter protocol), adapters.md (write an adapter, with the Python adapter as the example), transcripts/ (two worked exchanges, regenerated and vetted by run.sh)
schema/                 adapter.cue (every message of the adapter protocol), flow.cue (a flow: pronto chart plus overlay, and its lowering), program.cue (the lowered program), check.cue (the overlay format), testdata/ (what the schema must refuse; run.sh asserts each refusal; rules/: rules files that are wrong, for run.sh's self-test)
flows/*/*.pos.json     positions of each program's names in its CUE (made by `spectron where`, checked by run.sh; the reports' `--where` reads them)
cue.mod/                the pinned pronto release
ts/                     the binary's sources: positions.ts (the sidecar of `where`), why.ts (`@spec` lines), evidence.ts and html.ts (`--html`), reportopts.ts, adapter.ts's `code`, `sites` and `lines`; replay.ts, replaycmd.ts, adapter.ts, flowcheck.ts (the replay verb, its transport and its check.json reader); deno.json (pronto's and omnishell's released sources, imported by tag), deno.lock; program.ts, kernel.ts, explorer.ts, report.ts, fmt.ts, table.ts, main.ts; rules.ts and engine.ts (a flow's rules in pronto's runtime, and the sidecar's protocol); the oracle: reducer.ts (a lowered machine as a pronto machine), questions.ts (the questions, derived from the program), oracle.ts, collision.ts (a check of the rule names); tests/ (the unit tests, as data)
dist/                   the binary, built by run.sh (git-ignored)
flows/README.md         exports, trace format, what each covers value may conclude
flows/signup/           shared.cue (what both rule sets share), v1-keyed.cue, v2.cue (a `#Flow` each), v1.patch.cue (v1 = v1-keyed with its patch), v1-keyed.json, v1.json, v2.json (all generated), check*.cue, check.json, golden/, traces/
flows/guards/           guards.cue (a `#Flow` for the oracle alone: every guard form), guards.json (generated), check.cue, check.json
flows/cancel/           shared.cue (what the data and the rules spelling share), cancel.cue (a `#Flow`, guards as data), cancel.json (generated), check*.cue, check.json, traces/
flows/cancel-rules/     cancel-rules.cue (a `#Flow`, guards as rules, `// with: ../cancel/shared.cue`), rules.js, cancel-rules.json (generated), check*.cue (the data flow's rows under their own names), check.json
flows/cancel-app/       cancel-app.cue (a `#Flow`, guards and the late cancel's action as rules, `// with: ../cancel/shared.cue`), rules.js, cancel-app.json (generated), check*.cue, check.json
kotlin/kernel/          the JVM reference kernel: Program, Kernel, Rules (the seam and the sidecar's client), Explorer (check 1), TraceCheck and Snapshot (check 3), Mutate, Table (the oracle's table)
adapters/python/      the Python adapter (the library `spectron_adapter`, `host.py`, the cancel stand-ins `standin_cancel`, unit tests in `tests/`); standard library only, Python 3.9 or newer
kotlin/adapter-jvm-lines/  the JVM host with `lines` (opt-in): JaCoCo's agent and a probe that cuts its record into the parts of a command (`java -javaagent:jacocoagent.jar=... -jar spectron-host-lines.jar`)
kotlin/adapter-jvm/     the JVM adapter library (Adapter, Wrap, Blocking, Scheduler, the two adapters over the stand-ins) and its host process (`Host`, `java -jar spectron-host.jar`: the adapter protocol over stdio)
kotlin/spectron/        Replay (check 2, in process: the reference), Gaps, SpectronSuite (rows through the binary), Cli
kotlin/standin-signup/  stand-in use cases, v1 and corrected (flags in Rules)
kotlin/standin-cancel/  stand-in use cases, v1, corrected, suspend
out/                    the last run's reports
```

## Licence

GPL-3.0 (see `LICENSE`). The specification format imports the machine schema (`#Machine`) of mecha, which the [pronto](https://github.com/bonisoft3/pronto) release re-exports (both GPL-3.0); `cue.mod/module.cue` pins them. The binary imports pronto's and omnishell's released sources by tag (`ts/deno.json`) and runs them inside itself; none of their files is copied here. The CUE registry has no lock file: integrity rests on the registry serving the same bytes for a published version.
