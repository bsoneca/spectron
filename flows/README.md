# flows

Each flow is a `#Flow` (`schema/flow.cue`: a pronto machine chart plus spectron's overlay) lowered to a program (`#Program`, `schema/program.cue`, the internal form the kernel reads) and exported to committed JSON: every program is generated, none is written by hand. `run.sh`
re-exports each one and fails when the committed file differs. Run from the repository root.

A source is a file `flows/<flow>/<name>.cue` with a line `flow: #Flow & {...}`; it lowers to `flows/<flow>/<name>.json`. What several sources share goes in a file of its own that holds a partial `flow: {...}` (signup: `shared.cue`); each source names it in a `// with: shared.cue` line and is unified with it. A patch is `flows/<flow>/<name>.patch.cue`, whose first line is `// patches: <source>.cue`: it is exported together with that source and lowers to `<name>.json`. `run.sh` finds them by that shape, so a new flow needs no edit of it, and it fails for a JSON in a flow folder (other than `check.json`) that no source or patch produces, and for a file that mentions `#Flow` but is none of the three.

```sh
# a source (cancel; signup rules v1 with the read by highest key; signup rules v2)
cue export schema/program.cue schema/flow.cue flows/cancel/cancel.cue -e lowered --out json -f -o flows/cancel/cancel.json
cue export schema/program.cue schema/flow.cue flows/signup/shared.cue flows/signup/v1-keyed.cue -e lowered --out json -f -o flows/signup/v1-keyed.json
cue export schema/program.cue schema/flow.cue flows/signup/shared.cue flows/signup/v2.cue -e lowered --out json -f -o flows/signup/v2.json

# a source with its patch (signup v1: the read takes the newest by creation time)
cue export schema/program.cue schema/flow.cue flows/signup/shared.cue flows/signup/v1-keyed.cue flows/signup/v1.patch.cue -e lowered --out json -f -o flows/signup/v1.json

# every exported file must satisfy the schema
cue vet -c -d '#Program' schema/program.cue flows/signup/v1.json

# vet a source (with the files it is unified with): see below for what that catches
cue vet -c schema/program.cue schema/flow.cue flows/cancel/cancel.cue
```

The first `cue` command fetches the pinned pronto release from the CUE registry (`cue.mod/module.cue`); `cue` v0.18.0 exactly.
The oracle rows (`check: "oracle"`) take a program from here to `deno/`: the kernel writes the table of its single-instance arrows (`kernel table <program>.json --out <file>`, one JSON line each), and `deno/oracle.ts` asks pronto's released runtime the same questions. `deno/deno.json` imports pronto's and omnishell's released sources by tag, and `run.sh` checks the tags are the ones the pins above resolve.
What `cue vet` catches in a source: a chart that pronto's schema refuses; in each machine, a transition, guard, action, start state, `initial`, `ignore`, `env` or `optional` name that does not resolve within that machine; across the machines, a spawn or send to a machine the flow does not have, a send of an event the target does not have or only an outside caller may deliver, a read of a machine the flow does not have, or one whose `orderBy`, `within` or `match` field or whose states the machine read does not have, and a property about a machine the flow does not have. What it does not look at: the expressions in `key`, `set`, `payload` and `cmp`, the input of a spawn, and which reads a guard names. Which reads a guard names, and the action names a transition uses, are also checked by the kernel's chart checks when a spec row loads the program; the expressions are only exercised by the rows.
`schema/testdata/` holds what the schema must refuse (a field pronto's schema forbids, a shape that is not an integer or boolean, an `env` or `optional` name that does not fit the chart, a guard or action with no overlay entry, a bad `startIn`, `initial` or `ignore`, and for the cross-machine checks a flow of two machines, `flowbase.cue`, with the name each `bad-flow-*.cue` breaks): `run.sh` loads `base.cue` (`flowbase.cue`) with each `bad-*.cue` and asserts the refusal names the field.

To check an export is current without overwriting: `cue export ... --out json | diff - <file>`.

A flow's check rows may be split over several files, `flows/<flow>/check*.cue` (e.g. `check.cue`, `check.trace.cue`); `run.sh` loads them all together.
Their export, `flows/<flow>/check.json`, is committed (it is what `SpectronSuite` reads from a service's JUnit suite, which has no `cue`); `run.sh` fails when it differs from the export:

```sh
cue export schema/program.cue schema/check.cue flows/<flow>/check*.cue -e check --out json -f -o flows/<flow>/check.json
```

See HOWTO.md, "Adding a flow".

Traces (`flows/*/traces/*.jsonl`): the first line is a header (`spec` relative to the trace file,
`covers`); each other line is a row `{machine, key, from, to, at, event?, payload?, fields?, tx?}`.
Rows that share a `tx` are one transaction (one commit of the specification moves several rows). For
a key first seen with a `from` state, the machine's `startIn` says the row was already there in that
state.

## What the trace check decides (check 3)

A step is `allowed` (a flow command explains it), `outside flow` (only an env arrow does), `not
covered`, or a `VIOLATION`. In order, when no command explains a step:

1. its `from` is not the state tracked in any consistent world: VIOLATION (a write the trace did not
   record). `stays` is judged against the tracked state, not the row's own `from`;
2. a row that names an event is taken to say the code moved it by that event: the rules, with the
   row's payload (unnamed payload fields over their domains), must give its `to`, else VIOLATION;
3. a state that a flow arrow (tier outside or inside) leads into is OWNED by the flow: a row entering
   an owned state by a (from, to) that no declared arrow of any tier makes is a VIOLATION, under partial
   coverage too;
3b. a row that LEAVES a state the flow owns (the tracked state; the row's `from` when worlds disagree)
   by an arrow nobody declared is a VIOLATION (`canceling` -> `shipped`: another writer overwrote the
   flow's write). Declared env arrows are not affected: they explain the step before this rule is reached;
4. coverage `complete` (the default): VIOLATION;
5. otherwise `not covered`: a move into a state the flow does not own (an env-only or unknown state,
   e.g. error -> pending); the observed rows are taken as they are and the check goes on.

### What each `covers` value may conclude

`covers` is in the trace's header, one value per machine; the parser accepts `all`, `own`, `creation`
and `snapshot`. `snapshot` must be the value of every machine of the header, else `TraceError`.

| covers | the trace holds | may conclude | may not conclude |
| --- | --- | --- | --- |
| `all` | every write by anyone | as above, rule 3b included | - |
| `own` | every write by an outside or inside command; none by others | A row whose `from` is not the tracked state is a gap (others' unrecorded writes). The gap is bridged by declared env commands on that ref (BFS, at most as many steps as the machine has states): the step is judged from the bridged worlds, and the report says "after k unrecorded moves assumed: env ...". With no env path: VIOLATION if the tracked state is a `stays` state (property named), or if it is owned (an overwrite), or under complete coverage; otherwise the row's tracked state is set to its `from` (the step says "taken to have been in <from>") and the row is judged as a normal step: candidates, contradiction, the rules for the event it names. Flow steps and properties are judged as under `all`. | That others' writes followed the env arrows, except where a later flow row shows the gap. An overwrite after the flow's last write is invisible. Nothing about when the unrecorded moves happened. |
| `creation` | unchanged: only that each instance exists with its input fields | unchanged | unchanged |
| `snapshot` | each instance once: its fields (a field that is not listed is unconstrained; `null` constrains it to absent) and its current state, no history | Reachable (exit 0, with a shortest witness) or unreachable within the bounds (exit 1, VIOLATION, listing the rows no reached world shows even on their own). A snapshot needing more instances than the bounds allow, keys the specification does not create in order, a field value outside the bounds (an input field takes its domain; any other int the clock or an instance key), or a search cut by `bounds.depth`: exit 2, "not decided". A header that does not list every machine of the program is a `TraceError` (exit 2). | Order, path, outbox, properties (never PROPERTY BROKEN: that is check 1's job), anything beyond the bounds. Real tables must be split by the exporter into independent groups (e.g. by the read's match field). |

Cancel cannot show a bridged `own` gap: no declared arrow leaves `canceling`, `canceled` or
`canceled_after_shipment`, so every `own` gap there is judged, never bridged. The bridge is tested on a
program built in the unit test (`TraceCoversTest`: flow `opened`->`sent`, env `sent`->`delivered`, flow
`delivered`->`acked`).

Properties are evaluated on every accepted step: one broken in EVERY world the trace so far leaves
ends the check as `PROPERTY BROKEN at step n (<property>)`, exit 1; the first problem in step order
wins. When the 1,000-world cap dropped worlds before a finding, the finding may be false: the verdict
line says so and the exit status is 2.
