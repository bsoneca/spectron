---
name: spectron
description: "Check code against a machine-readable specification with spectron: write a flow's rules once as data (CUE), then check the rules alone, the code's recorded history (a log or table), and the code itself through an adapter, one command at a time, interleaved and under failures. Use when the user asks to validate, verify or gate code against its specification or business rules, to check a change to existing code keeps its behaviour, to write a spec or adapter for spectron, or says /spectron."
---

# Validate code with spectron

Spectron decides whether code does what a specification says, without changing the code. You write the
rules of one **flow** (one slice of an app: state machines, guards, properties, bounds) once, as data. Then:

| Check | Needs | Verb | Tells you |
| --- | --- | --- | --- |
| 1. rules alone | the spec | `spectron spec` | a property the rules themselves break, with the shortest commands |
| 3. history | the spec + a trace (JSON lines from a log or a table) | `spectron trace` | a recorded write the rules do not allow; any language, no adapter |
| 2. the code | the spec + an adapter | `spectron replay --mode seq\|fault\|inter` | the shortest command sequence where the code differs from the rules |
| self-check | the spec + rows | `gaps` (JVM only) | a rule no row would notice breaking |

Read the repository's own docs for detail; this skill is the route through them. `$SPECTRON_HOME` is a
clone of the spectron repository (`git clone https://github.com/bsoneca/spectron`); paths below are in it:
`HOWTO.md` (writing a flow, rows, traces, running),
`docs/adapter-protocol.md` and `docs/adapters.md` (writing an adapter, any language),
`flows/README.md` (export commands, what `cue vet` catches). Worked examples: `flows/cancel/` (one machine,
other writers), `flows/signup/` (two machines), `adapters/python/standin_cancel/` (a Python adapter).

## 0. Install

This file is an agent skill: copy or link `skills/spectron/` into the skills directory your agent reads,
and set `SPECTRON_HOME` to the clone.

```bash
spectron --version || ls "$SPECTRON_HOME/dist/spectron"
```

The binary is `dist/spectron`, built by `"$SPECTRON_HOME/run.sh"`, which also runs the whole suite
(about 20 minutes) and needs a JDK 21, jq and python3 3.9 or newer. It fetches CUE v0.18.0 and Deno 2.9.7 itself when they are not found (each checked against a pinned hash; the fetch needs curl, tar, unzip, and shasum or sha256sum), unless `CUE` and `DENO` name your own: cue must be v0.18.0 exactly, and deno 2.9.7 exactly
(README.md, "Quick start"). Put the binary on the `PATH` as `spectron`, and rebuild it when you update the
clone. A run of the binary needs no JVM, no Deno and no network; writing a flow needs cue v0.18.0 (`tools/cue.sh` prints the path of the fetched one, or use `CUE`). Never change spectron from the
project you are checking: a defect in the tool is reported, not worked around.

## 1. Pick the cheapest check that answers the question

- **"Is this change right?" on code with an audit/history table or a log of state changes** → a trace
  (check 3). No adapter, any language, can read production history exported by a query. After `spec`, start here when you can.
- **"Does the code follow the rules for every input within bounds, also racing and with failing calls?"**
  → replay (check 2) through an adapter.
- **"Are the rules themselves consistent?"** → `spec` (check 1). Always run it first: a spec that breaks
  its own properties makes every other verdict meaningless.

## 2. Write the flow (in the project under test, not in spectron)

Keep it in the project, e.g. `spectron/<flow>/`: `<flow>.cue`, `check.cue`, the exported JSON beside them,
`traces/`, and the adapter. Copy the closest worked example and change it; follow HOWTO.md §1–2.

- Write the rules from the specification (the ticket, the product document, what the user said), **not by
  reading the code you are checking**. A spec transcribed from the code agrees with it by construction.
  Where the source is silent, ask the user; do not guess from the code.
- Put the boundary of every comparison in `bounds.values` (before, at, after), or a `>=` written as `>`
  cannot be told apart.
- A flow file is `package spectron` (or has no package line); copy the example's `// with:` files
  (`shared.cue`) with it and pass them to `cue` too: only `run.sh` follows that line.
- A machine with guards or reducers written as rules names its rules file by a path relative to the
  directory spectron runs in (no leading `/`): run every verb from that directory.
- A minimal `check.cue`: `package spectron` and
  `check: #Check & {flow: "<flow>", spec: "<flow>.json", replay: {depth: 8}, expect: {}}`; add `faults`
  for `fault` rows and `aborts` for give-ups the code may make (HOWTO.md §2).
- The rows under `expect` (with their `contains` pins) are run only by spectron's own `run.sh` and a JVM
  `SpectronSuite`; the binary has no verb that runs them. With the binary, read each report yourself:
  every property `: HOLDS`, the verdict line, the counts.

Export and vet **from the spectron root** (its CUE module holds the schema), with absolute paths to the flow:

```bash
F=/abs/path/to/project/spectron/<flow>
cd "$SPECTRON_HOME"
cue vet -c schema/program.cue schema/flow.cue $F/shared.cue $F/<flow>.cue      # every `// with:` file, then the flow
cue export schema/program.cue schema/flow.cue $F/shared.cue $F/<flow>.cue -e lowered --out json -f -o $F/<flow>.json
cue export schema/program.cue schema/check.cue $F/check*.cue -e check --out json -f -o $F/check.json
```

The JSON is generated: never edit it by hand; commit it with its source.

A trace is JSON lines: an optional header `{"spec": "<flow>.json", "covers": {"<machine>": "all"}}`, then one
row per write, `{"machine": "order", "key": 1, "from": "pending", "to": "canceled", "at": 0, "event": "cancel"}`
(HOWTO.md §4). `covers: own`, `creation` or partial coverage conclude less than `all`: choose the weakest
your export can honestly give, and say which in the result.

## 3. Run

```bash
spectron spec $F/<flow>.json --out $F/out/spec.txt                                   # exit 0 holds, 1 violated
spectron trace $F/traces/<t>.jsonl --spec $F/<flow>.json --out $F/out/trace.txt --strict
spectron adapter-test --adapter-cmd "<adapter command>" --adapter <name> --program $F/<flow>.json   # the adapter itself, first
spectron replay --spec $F/<flow>.json --check $F/check.json --mode seq   --adapter <name> --adapter-cmd "<adapter command>" --out $F/out/seq.txt
spectron replay --spec $F/<flow>.json --check $F/check.json --mode fault --adapter <name> --adapter-cmd "<adapter command>" --out $F/out/fault.txt
spectron replay --spec $F/<flow>.json --check $F/check.json --mode inter --adapter <name> --adapter-cmd "<adapter command>" --out $F/out/inter.txt
```

- `seq` alone misses races: the stand-in `cancel-v1` conforms on `seq` and differs on `inter` (a lost
  update when two cancels interleave). Run `inter` whenever the code has concurrent writers.
- `fault` needs a `faults` section in `check.cue` (which outside calls may fail, `unchanged` or
  `retryable`); without one it is exit 2, not a pass. `inter` needs an adapter that declares
  `snapshot`, `points` and `pause` (`replay.interleave` is optional: prefix 3, suffix 2).

- To see why the rules predict what they do, add `--where` to `trace` or `replay`: `@spec` lines name the guard, the values it read and the `file:line` in the flow's CUE (needs the `<name>.pos.json` beside the program: `spectron where --program <flow>.json --out <flow>.pos.json --complete <the flow's .cue files>`); an adapter that declares `sites` adds `@code` lines with where in the code each call was made. Strip them with `sed '/^ *@spec /d; /^ *@code /d'`. `--html <file>` writes the same evidence as one self-contained page (a human reads it; it points, it does not judge which side is wrong).

Exit codes: **0** conforms/holds, **1** a difference or violation (the report shows the shortest command
sequence, what the rules predict and what the code did), **2** not decided or an error, **3** skipped on
request. Only 0 is a pass.

## 4. The adapter (replay only)

The adapter is the only code that touches the code under test: it builds the real use case with its ports
wrapped, runs one specification command through the real entry point, and reads the state back in the
spec's vocabulary. Python: reuse `adapters/python/spectron_adapter/` (docs/adapters.md). JVM: depend on
`kotlin/adapter-jvm` (`Adapter`, `Wrap.port`, `Host`; HOWTO.md §3). Other languages: the protocol doc.

- **The adapter is trusted.** Write it before you change the code it checks, keep it apart from that
  change, and do not edit it to make a red row green. An adapter that models the spec instead of running
  the code passes everything; `observe()` that hides a column hides every difference in it.
- Run `spectron adapter-test` on it before trusting any replay verdict; every check must be `ok` or `n/a`
  for a capability you did not declare.
- Prefer reading the real tables for `observe()`; put state that changes behaviour into `fingerprint()`.

To keep a finding as a regression test, add `--test <file>` to the `replay`: an adapter that declares `test` writes the failing test of the difference into `<file>`, in the project's own harness (empty file: none exported, stderr says why). It fails on the
code as found and passes once the code is fixed. The tool never runs it; run it in the project's build. Do not hand-write the test of a difference the tool can export.

## 5. Use it as a gate while coding elsewhere

1. Before touching the code: write the flow and the adapter, run every check on the **current** code and
   record the result. A red row on untouched code is a finding about the code (or the spec): show it to
   the user before going on; never "fix" it by loosening the spec.
2. Change the code. Re-run the same checks after each meaningful step; keep `out/` reports to compare.
3. Done means every check exits 0, and the report says nothing you have not read: no `not covered` steps
   you cannot explain, no `not decided`, no points pruned, no undeclared give-ups. A green exit alone is
   not the evidence; quote the verdict lines in the PR.
4. Say what was proven and no more: conformance is exhaustive **within the bounds**, not a proof for all
   inputs, and only as good as the adapter's `observe()`.

## Never

- Change the spec, the bounds or the adapter to turn a red row green without the user's word that the
  spec was wrong (then say so in the PR).
- Treat exit 2 as a pass, or `--skip-unsupported` / `--allow-empty` as a way round a check.
- Put real customer data in a spec, a trace or a report: export traces with made-up keys, or keep them
  out of the repository.
- Change spectron itself from the project you are checking; report the defect instead.
