# spectron

Spectron checks existing code against a machine-readable specification, without changing the code. **Status: experimental.**
It was built and exercised on two small stand-in use cases (below), not on a production service; treat its verdicts as
valid only inside the bounds you give it.

You write the rules of a flow once, as data (state machines, guards, properties, bounds). Spectron then:

1. explores the rules alone and finds the shortest command sequence that breaks a property;
2. replays the code through an adapter, one command at a time, with one command parked at an outside call while another runs,
   and with outside calls failing, and shows the shortest difference from what the rules predict;
3. checks a recorded trace (a log, or a table) against the rules;
4. checks itself by mutation: if one rule or one choice of the code were wrong, would some row notice?
5. asks pronto's own released runtime the same questions as its kernel, for every arrow that moves one instance alone (the oracle).

**The examples are stand-in use cases written for this repository.** `kotlin/standin-signup/` (a signup whose contact must be
proven by a one-time code) and `kotlin/standin-cancel/` (cancelling an order that other writers also move) carry planted
defects and corrected variants. They show that the tool finds defects of this shape and passes the corrected code. They say
nothing about any real service. All ids and numbers are made up.

## Quick start

```bash
./run.sh
```

Needs `cue` v0.18.0 exactly (`run.sh` checks: the committed JSON is compared byte for byte with an export, and the key order of an export belongs to the CUE evaluator), `deno` 2.9.7 exactly (the version pronto pins; `run.sh` checks it, and `DENO=<binary>` names a copy that is not first on `PATH`), `jq`, and a JDK 21 (`JAVA_HOME`, or `java` on `PATH`). The first run fetches the pinned [pronto](https://github.com/bonisoft3/pronto) release (v1.37.1) and the modules it needs from the CUE registry, no login (about 20 MB of archives, about 65 MB extracted in the CUE cache, which keeps them for the next run; a cold `cue vet` takes about 9 s, a warm one 0.1 s). The first oracle row has Deno fetch pronto's and omnishell's released sources by tag from raw.githubusercontent.com (a few hundred KB, checked against the committed `deno/deno.lock`) and five npm packages (acorn, acorn-walk, @bufbuild/cel and its two dependencies; about 17 MB in all once unpacked in Deno's cache, `~/Library/Caches/deno` on macOS, `~/.cache/deno` on Linux, or `DENO_DIR`); later runs need no network. Gradle
comes from the wrapper in `kotlin/`; it runs with no daemon and `run.sh` never stops any. `run.sh` exits 0 only when all 47 rows
hold with their key content (exit status, lines, regular expressions) and all 141 unit tests pass. Reports land in `out/`.
Last run: exit 0, 198 s from the build to the last row (on a busy machine), all 141 tests included.

## The four checks

One specification per flow drives all of them.

| # | Check | Needs | Answers |
| --- | --- | --- | --- |
| 1 | Specification | the specification only | Do the rules break a property? Shortest command sequence that does. |
| 2 | Replay | the code, through an adapter | Does the code do what the specification says? **Sequential**: every command sequence within the bounds. **Interleaved**: one command parked at an outside call while another runs (and events the outside world sends only in answer to an effect). **Faults**: each declared outside call failing before it reaches the outside. Shortest difference. |
| 3 | Trace | a recorded list of state changes, or a table | Does the specification allow each step (`covers: all`, `own`, `creation`)? Is the table some reachable world (`snapshot`)? |
| - | `gaps` (self-check) | the flow's rows | If one rule of the specification or one choice of the code were wrong, would some row notice? Mutants nobody kills are listed. |
| - | `oracle` (second implementation) | the specification, and Deno | Does pronto's own released runtime take the same move as the kernel, for every arrow that moves one instance alone, from every state, field value and payload within the bounds? A difference is a finding about the kernel or about pronto. |

### The oracle: pronto's runtime as a second implementation

The kernel is one implementation of the chart's semantics, and pronto's runtime is another. For each machine whose arrows need no other instance, `kernel table`
enumerates every single-instance commit within the bounds (every state, field values, event and payload) with the kernel's answer, a move or a refusal.
`deno/reducer.ts` turns the lowered machine into what pronto's reducer compiler takes: guards generated from the data specs, `set` steps as one reduce, an
absent `int?` as a sentinel (the smallest safe integer), and an event's ordered guarded alternatives as one arrow into a transit state whose `always` list carries
them in order (pronto's own `#App` takes one arrow per event; XState takes the first `always` arrow whose guard holds). `deno/oracle.ts` compiles it with pronto's released
`compileMechaReducer`, steps every line with omnishell's released `mechaExecutor` (the compiled script in SES, as PLV8 runs it) and compares. Nothing of pronto's,
omnishell's or mecha's is copied: `deno/deno.json` imports their sources by tag, `deno/deno.lock` pins their hashes, and `run.sh` checks that the tags are the versions the
CUE pins resolve. The process runs with `--frozen`, `--allow-import=raw.githubusercontent.com`, `--allow-env=LOCKDOWN_*` (SES reads its own settings), read of the table and the program, write of the report.
A planted difference is reported (a self-test in `run.sh` changes one answer of the table and expects exit 1 and that line named).

## Results

All 47 rows of the final run. Seconds are per row, one run; replay, gaps and oracle rows run three times and must print the same report.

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
| signup | `fault-signup-v1-keytie` | conforms: 162 faults injected | 0.4 |
| signup | `fault-signup-fixed` | differs: a failed send leaves a claim and no code | 0.3 |
| signup | `seq-signup-fixed2` | conforms to depth 8: 68,295 states | 2.5 |
| signup | `inter-signup-fixed2` | conforms: 2,824 pairs, 664 reaction runs | 3.2 |
| signup | `fault-signup-fixed2` | conforms: 332 faults injected, 332 retries | 0.5 |
| signup | `trace-signup-good` | no violation | 0.3 |
| signup | `trace-signup-reuse-chain` | PROPERTY BROKEN at step 7 (`proof_fresh`) | 0.3 |
| signup | `trace-signup-reuse-chain-v2` | VIOLATION at step 6 | 0.3 |
| signup | `trace-signup-snapshot-reuse` | reachable, witness of 6 commands | 0.4 |
| signup | `trace-signup-snapshot-reuse-v2` | VIOLATION: no world shows `contact_check/2 completed` | 0.6 |
| signup | `trace-signup-snapshot-stale` | VIOLATION: each row reachable, not together | 0.6 |
| signup | `trace-signup-denied-v2` | no violation (3 steps), kills a mutant without code | 0.3 |
| signup | `oracle-signup-v2` | pronto's runtime agrees on 1,124 single-instance commits (44 of `signup`, 1,080 of `contact_check`); 2 (state, event) pairs not comparable (`check_contact`: spawn and send; `verify`: send) | 0.5 |
| signup | `gaps-signup` | 13 mutants, 12 killed without the code, 1 equivalent survivor; 5 of 5 code flags killed | 3.5 |
| cancel | `spec-cancel` | `cancel_final` holds | 0.2 |
| cancel | `seq-cancel-v1` | conforms: 25 states, 384 commands | 0.2 |
| cancel | `inter-cancel-v1` | differs: `canceled` becomes `canceling` (192 of 440 differing runs) | 1.9 |
| cancel | `seq-cancel-fixed` | conforms | 0.3 |
| cancel | `inter-cancel-fixed` | conforms: 2,880 pairs, 4,740 runs | 1.6 |
| cancel | `seq-cancel-fixed-suspend` | conforms (suspend use case, same counts) | 0.3 |
| cancel | `inter-cancel-fixed-suspend` | conforms (same counts) | 2.5 |
| cancel | `inter-cancel-fixed-env-rw` | differs: another writer overwrites `canceled` (234 differing runs) | 1.8 |
| cancel | `inter-cancel-fixed-env-cas` | conforms with the writer's lost race declared: 5,400 pairs | 2.5 |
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
| cancel | `oracle-cancel` | pronto's runtime agrees on all 360 single-instance commits (150 applied, 210 refused); none not comparable | 0.4 |
| cancel | `gaps-cancel` | 54 mutants, 19 killed without the code, 54 killed, 0 survive; 2 of 2 code flags killed | 1.7 |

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
  over event fields, own fields, reads, `$now` or an int (no arithmetic; an absent `int?` operand makes it false);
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
| `check.faults` | Outside calls that may fail before they reach the outside; `after: unchanged` or `retryable`. |
| `check.reactions` | An event the outside world sends only in answer to an effect of the same instance. |
| `check.aborts` | Env events whose writer may give up on a lost race (default none). |
| trace `covers` | `all`, `own` (only the flow's writes; gaps bridged by declared env arrows, else judged), `creation`, `snapshot` (each row once, no history). |
| `check.gaps` | The mutation self-check: bounds, rows skipped, code base, fingerprint probe, pinned survivors. |

`KernelGoldenTest` pins the explorer's counts for the signup rules (108,321 worlds, 185,637 commits) and its two shortest ledgers
against recorded reports in `flows/signup/golden/`.

What cannot be expressed:

- **"Any of the newest."** A read is deterministic; the code's tie order is the database's.
- **A verdict keyed by verification id.** The specification's `verify` is keyed by request, so the stand-in's lookup by
  verification id is only reached through the reaction pair.
- **A lost race as a specified outcome.** It is a declared give-up of one env writer; what the writer does after losing is not modelled.
- **A failure after the remote call ran** (a lost response): faults are injected before the call only.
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
5. **Interleaving** is one preemption, at outside calls only. Points never fall inside a transaction or between a port's return and the command's end. Mid-command observation sees uncommitted writes, which the stand-ins do not model. B always runs whole; `advance` is never one of the pair.
6. **Reactions** answer only A's effects, with no chains. A reaction is delivered only at a later outside call, so an effect made by A's last call is never tested mid-command.
7. **Faults** happen only before the call (no lost response), only up to the interleaving prefix, never in env writers, and never combined with preemption. A fault row that injects none, or a conforming interleaved row whose declared reactions never ran, is an error, not a pass.
8. **`aborted` means "did not run".** The adapter decides which give-ups are legal; an env abort must be declared in `aborts`. Nothing checks what the writer's caller does after a lost race (whether it retries).
9. **Trusted code.** `observe()`, `fingerprint()`, `snapshot()` and `restore()` are trusted. The fingerprint probe compares `fingerprint()` against `snapshot()` only; on the stand-ins it is complete by construction, and it cannot see what `restore()` misses.
10. **"Killed" means a verdict line changed** (counts in parentheses ignored; a row that exits 2 on a mutant is "not decided", not a kill). A kill by a row whose baseline already DIFFERS may come from the defect itself. The survivor is pinned with its equivalence argument above.
11. **`Wrap` uses `java.lang.reflect.Proxy`**: interfaces only, no class-based beans, no `Flow` ports; inline-class method names lose the part after `-`. A suspend port that never resumes is a `SchedulerHang` after 10 s, and a continuation resumed twice throws; the `spectron-hop` threads of a hung run are still not tracked by the scheduler, so a hung run can leak a coroutine that writes after the next `restore()`.
12. **Everything runs on stand-ins.** `inter-signup-fixed` does not conform (a planted defect); `signup-fixed2` conforms, and `cancel-fixed-env-cas` conforms with limit 8.
13. **`cancel.cue` traps**: `to_shipped` does not set `shipped_at`. `env-declared.jsonl` passes only because the seed puts the row's post-move fields into the pre-move creation; an export from a service whose shipment step writes `shipped_at` would give "not covered" instead of "outside flow". The second line of `inter-cancel-fixed-env-rw` needs such a world too.
14. **Rule 3b** fires where it should not,: under `creation` coverage it judges `r.to`, which that coverage does not make meaningful; under partial coverage a legitimate move out of an owned state that the specification does not model is a VIOLATION; a two-row commit logged without `tx` trips it; bridge commits drop their own property violations (check 1 catches that case). It cannot explain away an overwrite through env arrows that are not declared.
15. **Time and three fields are the adapter's**: the repository records hours (`created_at`), applies the 24 h window (the use case's `since` is ignored) and `trusted` comes from the request. A change to the window's length would change no verdict. `signup`'s state is derived by the adapter from its check: that machine is a definition here.
16. **The tie finding depends on hour-sized time**: with real timestamps "the later save wins" is simply "newest".
17. **The replay does not evaluate properties** (only differences of state, outputs and replies; `cancel_final` is cited by checks 1 and 3, and by the `STAYS` difference of the interleaved row).
18. **Trace check.** The world set is capped at 1,000 (a capped run exits 2); a property is reported only when broken in every consistent world; `covers: all` means every write by anyone. The exporter maps a status column to the specification's states; a service that keeps no status history for signups would export creation rows plus final states. Env arrows and `startIn` in the cancel specification are assumptions about the order's life, not read from code.

19. **The oracle compares one instance's step.** An arrow that spawns, sends or reads another instance (`exists`, `<read>.<field>`) has no line: pronto's runtime steps one instance, so it cannot answer for them (signup's `check_contact`, which spawns and sends, and `verify`, which tells the request, are listed in the report as not comparable, with why). Effects (`effect` steps, the outbox) and properties are not compared, nor are sequences of commands, interleavings, trace checks and the bounds' exploration: those stay with the kernel. The `int?` rule (a comparison on an absent value is false) is spectron's, written into the generated guards, so the row checks pronto's machinery (arrows, ordered alternatives, tiers, refusals, writes under a contract) and not that rule; the sentinel is a value no bound uses. The table enumerates every combination of the field domains, reachable or not (a state with a field no flow could put there is still a question). The `$now` of a line is the step's time in the program's unit (hours), where pronto's own `_time` is milliseconds.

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
| `oracle` | when a specification, the kernel's table or the pronto pin changes | 0.4 s (cancel) and 0.5 s (signup v2) once Deno's cache is warm; the first run adds the fetch (a second or two on a fast link) |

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
- What a team does with a surviving mutant that is not equivalent: the rule is to add the cheapest row, as `trace-signup-denied-v2` did once.

## Layout

```
README.md               this file
HOWTO.md                adding a flow: specification, overlay, adapter, traces, running, gaps
LICENSE, NOTICE         GPL-3.0
run.sh                  every check; exits 0 only when every row holds
schema/                 flow.cue (a flow: pronto chart plus overlay, and its lowering), program.cue (the lowered program), check.cue (the overlay format), testdata/ (what the schema must refuse; run.sh asserts each refusal)
cue.mod/                the pinned pronto release
deno/                   the oracle: deno.json (pronto's and omnishell's released sources, imported by tag), deno.lock, reducer.ts (a lowered machine as a pronto machine), oracle.ts
flows/README.md         exports, trace format, what each covers value may conclude
flows/signup/           shared.cue (what both rule sets share), v1-keyed.cue, v2.cue (a `#Flow` each), v1.patch.cue (v1 = v1-keyed with its patch), v1-keyed.json, v1.json, v2.json (all generated), check*.cue, check.json, golden/, traces/
flows/cancel/           cancel.cue (a `#Flow`), cancel.json (generated), check*.cue, check.json, traces/
kotlin/kernel/          Program, Kernel, Explorer (check 1), TraceCheck and Snapshot (check 3), Mutate, Table (the oracle's table)
kotlin/spectron/        Adapter, Wrap, Blocking, Scheduler, Replay (check 2), Gaps, SpectronSuite, Cli, the two adapters
kotlin/standin-signup/  stand-in use cases, v1 and corrected (flags in Rules)
kotlin/standin-cancel/  stand-in use cases, v1, corrected, suspend
out/                    the last run's reports
```

## Licence

GPL-3.0 (see `LICENSE`). The specification format imports the machine schema (`#Machine`) of mecha, which the [pronto](https://github.com/bonisoft3/pronto) release re-exports (both GPL-3.0); `cue.mod/module.cue` pins them. The oracle imports pronto's and omnishell's released sources by tag (`deno/deno.json`) and runs them in Deno; none of their files is copied here. The CUE registry has no lock file: integrity rests on the registry serving the same bytes for a published version.
