# spectron

**Check that code does what its specification says, without changing the code.**

You write the rules of a business flow once, as data: its states, what moves it from one to the next, and the
properties that must always hold ("a canceled order stays canceled"). Spectron then checks three things against
those rules:

- **The rules themselves.** Can any sequence of commands break a property? If so, you get the shortest one.
- **The code.** Spectron drives your code through a small adapter, command by command. It also runs two commands
  at once, with one paused mid-way, and makes outside calls fail. It reports the shortest case where the code and
  the rules disagree.
- **What already happened.** Give it a log or a database table, and it tells you which recorded steps the rules
  do not allow.

> **Status: experimental.** Spectron has been exercised on two small example services written for this
> repository, not on a production system. Its verdicts hold only inside the bounds you give it (how many
> instances, which values, how many steps).

## Why

Tests check the cases someone thought of. Spectron checks every case within its bounds, including the ones
nobody thought of: two requests racing on the same row, a payment provider that times out halfway, a log entry
that should not be possible. A finding is always a short, concrete example you can turn into an ordinary test.

## What a finding looks like

A recorded history in which a canceled order came back, which the rules forbid:

```
Verdict: VIOLATION at step 2 (line 3): order/7 canceled -> canceling
  property cancel_final
  order/7 left canceled for canceling, and cancel_final says a canceled or canceled_after_shipment instance stays
```

Two signups ran at the same time and the code sent the verification code twice (from the signup example,
`flows/signup/`; the outbox holds the messages the code sent):

```
A: send signup/1 check_contact
B: send signup/1 check_contact
A was parked before its 3rd outside call (ContactCheckRepository.findLatestByContactAndStatusSince); B ran to completion; then A resumed.
The observed outcome matches no serial order.
Difference: outbox contact_check/1 send_code: specification 1, code 2
```

## Quick start

You need a JDK 21, `jq` and Python 3.9 or newer. Then:

```bash
git clone https://github.com/bsoneca/spectron && cd spectron
./run.sh
```

You don't need [CUE](https://cuelang.org) or Deno: when no `cue` v0.18.0 or Deno 2.9.7 is on your `PATH` and none is cached,
`run.sh` downloads whichever is missing (CUE v0.18.0, Deno 2.9.7) and checks it against a pinned hash (this needs `curl`, `tar` for CUE,
`unzip` for Deno, and `shasum` or `sha256sum`). To use your own, set `CUE` to a cue v0.18.0 binary (it must be exactly
v0.18.0) and `DENO` to a Deno 2.9.7 binary; `run.sh` checks both versions either way. The CUE module cache (pronto, from
the CUE registry) is still downloaded on the first run, as before.

`run.sh` builds the `spectron` binary into `dist/`, runs every example and every test, and exits 0 only when all
of them pass. The first run downloads the pinned dependencies (CUE modules, Deno packages, and Gradle with the Kotlin
build's dependencies) and takes several minutes; later runs work offline. Reports land in `out/`.

The binary is one self-contained file: running it needs no JVM, no Deno and no network. Copy it onto your `PATH` (or call it as `dist/spectron`):

```bash
cp dist/spectron ~/.local/bin/
```

## Try it on the example

The `flows/cancel/` example is an order that can be canceled while other parts of the system move it along.

```bash
# 1. Do the rules hold?
spectron spec flows/cancel/cancel.json --out cancel-spec.txt

# 2. Does a recorded history follow the rules? (one good log, one bad)
spectron trace flows/cancel/traces/good.jsonl --out good.txt
spectron trace flows/cancel/traces/bad.jsonl --out bad.txt

# 3. Does the code follow the rules? Here the code is a Python example, run in two ways:
#    one command at a time, then two at once.
spectron replay --spec flows/cancel/cancel.json --check flows/cancel/check.json --mode seq \
  --adapter cancel-v1 --adapter-cmd "python3 -B adapters/python/host.py" --out seq.txt
spectron replay --spec flows/cancel/cancel.json --check flows/cancel/check.json --mode inter \
  --adapter cancel-v1 --adapter-cmd "python3 -B adapters/python/host.py" --out inter.txt
```

`cancel-v1` has a planted bug: it reads an order, then writes `canceling` without checking that the order is
still in the status it read, so it can overwrite another writer's cancel. The one-at-a-time run passes. The
two-at-once run finds the bug. `cancel-fixed` is the corrected version and passes both.

`--out f.txt` writes the report to `f.txt` and a JSON copy to `f.txt.json`.

Every command exits **0** when everything holds, **1** when it finds a difference, and **2** when it cannot
decide (a bad input, or an adapter that misbehaves). The same input always gives the same report, byte for byte.

## Using it on your own code

1. **Write the flow** in CUE: the states, the events, the guards (the conditions an event needs) and the
   properties. Copy `flows/cancel/` as a start. [HOWTO.md](HOWTO.md) walks through each part.
2. **Export it to JSON**, which is what spectron reads. From the spectron folder:

   ```bash
   cue export schema/program.cue schema/flow.cue flows/<flow>/<name>.cue -e lowered --out json -f -o flows/<flow>/<name>.json
   ```

   (name every file of the flow, such as a shared one, in that command.)
3. **Check the rules** with `spectron spec`. Fix the rules until the properties hold.
4. **Write an adapter**: a small program that runs your code's commands and reports the resulting state.
   Adapters talk to spectron over a simple JSON protocol, so they can be written in any language. There are
   reference adapters for the JVM (`kotlin/adapter-jvm`, and `kotlin/adapter-jvm-lines` for the lines the code ran, with JaCoCo) and Python (`adapters/python`).
   [docs/adapters.md](docs/adapters.md) shows how to write one, and `spectron adapter-test` checks that your
   adapter speaks the protocol correctly.
5. **Check the code** with `spectron replay`: `seq` (one command at a time), `inter` (two at once, one paused)
   and `fault` (outside calls fail, lose their answer, take effect late, or never answer). The rows to run go in a `check.cue`, exported to `check.json`
   (HOWTO.md, "The overlay").
6. **Check what production did** (optional): export a log or a table to JSON lines and run `spectron trace`
   (HOWTO.md, "Traces").
7. **Gate on it.** Run it in CI when the code or the rules change; a non-zero exit fails the build.

A difference can be exported as a test: `spectron replay ... --test <file>` writes into `<file>` the failing test the adapter writes for it (in the code's own language and harness: Python's unittest, a Kotlin test), which fails on the
code it was found on and passes once the code does what the specification says on that path. It is the adapter's text; the tool never runs it. Sequential, fault and interleaved differences are exported; a hang, a stalled call and two others are
not yet, and the file is then empty. See [docs/reference.md](docs/reference.md).

## With an AI coding agent

[skills/spectron/SKILL.md](skills/spectron/SKILL.md) is an agent skill: instructions an AI coding agent (such as
Claude Code) loads when you ask it to check code against its rules. It walks the agent through the steps above
and holds it to the same discipline a person would keep:

- it picks the cheapest check that answers the question: `spec` first, then a trace when the code keeps a
  history, then replay through an adapter;
- it writes the rules from the specification (the ticket, the product document, what you said), never by
  reading the code it checks, and asks you where the specification is silent;
- it keeps the flow, the adapter and the reports in your project, not in spectron;
- it never loosens the rules, the bounds or the adapter to turn a red check green without your word that
  they were wrong, treats only exit 0 as a pass, and quotes the verdict lines as its evidence.

To install it, link the folder into the directory your agent reads skills from, and tell it where the clone is
(put the `export` in your shell profile so later sessions see it). The agent also needs `spectron` on your
`PATH` (see Quick start).

```bash
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/spectron" ~/.claude/skills/spectron   # Claude Code; a project's .claude/skills/ works too
export SPECTRON_HOME="$PWD"
```

Then ask in plain words ("check that the cancel flow keeps its rules when two requests race") or type
`/spectron`. A useful way to work: have the agent write the flow and the adapter and run every check on the
current code before it changes anything, then re-run the same checks after each step of the change.

## What it cannot do

- It only checks inside the bounds you set. A bug that needs four instances is invisible with three.
- Races are tested with one pause per run, at outside calls only. Three-way races and database isolation
  anomalies are out of reach.
- The adapter is trusted. Spectron cannot tell an adapter that really runs your code from one that fakes it, so
  the adapter must be reviewed like the rules, and not written by the people whose code it gates.
- It checks the code against the rules, not the rules against what the business wants. A person who owns the
  flow should review the properties.

- The mutation self-check (`gaps`: would some test notice if a rule were wrong?) still needs the JVM; the binary
  refuses that command and says so.

A rules file's code runs sandboxed, with no access to your files or processes, and the binary itself drops its
rights to read, write and start processes before it starts checking; `--permissions` shows what it may still
do. With `--test`, `replay` opens that file with its report files, before it gives up writing, and writes into it
the test the adapter returns; an empty file means none was exported.
[docs/reference.md](docs/reference.md)
lists every limit in detail.

## Learn more

| Document | What is in it |
| --- | --- |
| [HOWTO.md](HOWTO.md) | Adding a flow: the specification, the check file, the adapter, traces, running |
| [docs/adapters.md](docs/adapters.md) | Writing an adapter, with the Python adapter as the example |
| [docs/adapter-protocol.md](docs/adapter-protocol.md) | The adapter protocol, message by message |
| [skills/spectron/SKILL.md](skills/spectron/SKILL.md) | The agent skill: how an AI coding agent uses spectron on your project |
| [flows/README.md](flows/README.md) | Exporting flows from CUE, and the trace format |
| [docs/reference.md](docs/reference.md) | The full reference: every verb and option, the formats, measurements, limits, and the repository layout |

## Licence

GPL-3.0 (see [LICENSE](LICENSE)). Spectron builds on the released [pronto](https://github.com/bonisoft3/pronto)
framework (also GPL-3.0), which it pins by version and does not copy.
