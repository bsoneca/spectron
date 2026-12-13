# Write an adapter

An adapter is a process that speaks [the adapter protocol](adapter-protocol.md) and stands between `spectron replay` and the code under test. This guide builds one in Python, the language of the second
reference adapter in [adapters/python](../adapters/python) (the first is the JVM host in [kotlin/adapter-jvm](../kotlin/adapter-jvm)). It is standard library only, needs Python 3.9 or newer, and was written
from the protocol document alone: where the document was not enough, the document was fixed.

The tool decides; the adapter reports. The adapter is trusted code (see Trust in the protocol document): it is reviewed and pinned like the specification, and it is not written by the party whose code is gated.

## The pieces

```
adapters/python/
  host.py                  the entry point: `python3 -B adapters/python/host.py`
  spectron_adapter/        the library: the protocol loop, the ports wrapper, the digest, the channel
  standin_cancel/          the code under test (a stand-in service) and its adapters
  tests/                   unit tests of the library (stdlib unittest)
```

An adapter author writes two things: a class that drives the code under test (`Adapter`), and a registry of the names it serves (`Served`). The library does the rest.

## The minimum: sequential and fault rows

A `seq` row needs the capability `snapshot`; a `fault` row also `points` and `fault`, also `lose` when its check declares a call `lost` (an answer lost after the call took effect), also `late` when it declares a call `late` (a call that times out before it takes effect and is made after the command), and also `stall` when it declares a call `stall` (a call that never answers: the code must give it up). This is all the adapter has to do for them.

**1. The channel.** Read requests from the file named by `SPECTRON_ADAPTER_REQUESTS` and write replies to the one named by `SPECTRON_ADAPTER_REPLIES`; where they are not set, use stdin and stdout. One line in, one
line out, flushed. Nothing else goes on the channel. The library opens the pipes in `channel.py`; on stdio it keeps its own copy of the descriptor and points the process's stdout at stderr, so a `print` in the code under
test cannot corrupt a reply.

**2. End with the tool.** Exit within two seconds of replying to `bye`, and when the input closes. Also exit when the process that started the adapter is gone while the pipes are still open (the tool was killed): a
thread that polls the parent's pid does it even when the code under test blocks everything else. The library starts that thread (`Channel.watch_parent`).

**3. `hello`.** Answer with the protocol (`spectron-adapter/1`), an implementation name, and for each name served: its `capabilities`, its `mutants` (flags that switch a defect on, for `gaps`), and `sources`, the
SHA-256 of each file the adapter is made of (the report prints their digest, so a changed adapter is a changed report). Echo `program` as you were given it. Declare only what you do.

```python
Served("cancel-fixed", make, ["snapshot", "points", "fault", "fingerprint", "batch"], mutants=["guardTransient"])
```

**4. `open`, `reset`.** `open` selects a name (and a mutant) and builds a fresh instance of the code. `reset` rebuilds it and answers a snapshot handle, a fingerprint and the initial world: no rows, no outbox.

**5. A class that drives the code.** `Adapter` has six methods; `standin_cancel/adapters.py` is a worked one.

```python
class CancelAdapter(Adapter):
    def reset(self): ...                  # a fresh instance
    def snapshot(self): ...               # any value the state can be restored from
    def restore(self, snap): ...
    def set_clock(self, now): ...         # the code's clock reads `now`
    async def run(self, cmd, variant): ...   # the command, through the code's real entry point
    def world(self): ...                  # what the code holds, as the specification's rows and outbox
```

`run` turns a specification command (`{"create": {...}}`, `{"send": {...}}`, `{"env": {...}}`, `{"advance": ...}`) into the call a client of the code would make (`CancelOrderUseCase.handle`), and its outcome into a
reply: return normally for `applied`, raise `Refused("why")` for `refused`, `GaveUp("why")` for `aborted` (a give-up the code makes on its own, which `check.cue` must declare), and let any other exception be
`crashed`. `world` reads the code's state back as rows `{"order/1": {"state": s, "fields": {...}}}` and an outbox. A field that is absent is `None` and is left out of the message; an integer or a boolean is
all that may be observed. The library checks this and turns anything else into an `internal` error.

**6. `steps`.** The tool sends a window of items; for each item the library restores `from` (a handle, or `"current"` for where the last item left off), sets the clock to `now`, runs the command, and answers
`reply` and, as asked, `observe`, `fingerprint` and a new handle (`keep`). Handles are integers the library chooses, unique while live; `release` drops them. A handle that is not held is ignored on release and is
`not-found` in `from`. `maxItems` in `hello` bounds a window.

**7. Fail an outside call, lose its answer, make it late, or stall it.** Wrap each port of the code that reaches the outside:

```python
port = wrap(self.repo, "OrderRepository")
```

The wrapper reports each call as a label `OrderRepository.findById` and, when the item says `{"fail": k}`, raises inside the k-th call, before the call has an effect. `points: "record"` answers the labels of
every call a command made (a dry run); `{"fail": k}` answers the first k, and `injected` is the k-th. The library counts, records and fails; the adapter only wraps.

With the capability `lose` (declare it, and answer `hello` with `spectron-adapter/1.1`) the item may say `{"lose": k}`: the k-th call is made whole, so its effect lands, and when it returns the wrapper raises
`ResponseLost` (a `TimeoutError`) in place of the result, and the command runs on. A port whose client has a timeout of its own passes it: `wrap(self.provider, "VerificationPort", lost=ClientTimeout)`
(an exception class, or a function from the label to an exception). The calls and `injected` are the same as for `fail`. A fault row whose check declares a call `lost` also needs this.

With the capability `late` (declare it, and answer `hello` with `spectron-adapter/1.1`) the item may say `{"late": k}`: the k-th call is not made; the wrapper raises the same timeout (`ResponseLost`, or
what `lost=` gives) before the call, and the command runs on. After the command the adapter makes the call it kept, and only then observes: `await run.land()`, before it reads the state back. A call that
fails when it lands is swallowed (nothing landed). The calls and `injected` are those of `lose`. A fault row whose check declares a call `late` also needs this.

With the capability `stall` (declare it, and answer `hello` with `spectron-adapter/1.1`) the item may say `{"stall": k, "hangMs": t}`: the k-th call never answers. The wrapper holds it (asyncio: `async` methods only; a
synchronous port cannot be stalled, and the host answers `unsupported`) until the code's own deadline cancels it (`asyncio.wait_for` or a timeout that cancels the task: `stall: "cancelled"`), or the command returns
with the call left waiting (`"abandoned"`: `await run.end_stall()` ends it), or `t` milliseconds pass (`"hung"`: the code has no deadline within the time it is given). The host answers `stall`, and `leaked: true` when
a task of the command did not leave. The calls and `injected` are those of `fail`. A fault row whose check declares a call `stall` also needs this. `cancel-fixed-deadline` is the stand-in that gives each call 100 ms.

**8. Errors.** A request that cannot be served is `{"id": n, "error": {"kind": ..., "message": ...}}`: `bad-request` (unreadable, out of range, out of order), `unsupported` (an op or a capability not declared), `not-found`
(a name or a handle not held). A line that is not a request is answered with `id: null`. The adapter goes on after each.

That is a conforming adapter for `seq` and `fault` rows. Run the kit on it:

```
spectron adapter-test --adapter-cmd "python3 -B adapters/python/host.py" --adapter cancel-fixed --program flows/cancel/cancel.json
```

## What `pause` adds: interleavings

An `inter` row holds a command A before one of its outside calls, runs B beside it, and resumes A. The adapter declares `pause` and answers `start`, `resume` and `abort`.

The port wrapper is the same one. When the item says `park: k`, the k-th call of A does not return: it awaits a future the library holds, after reporting its label and the world just before it. In Python the hold is
an `await`, so a command is held only at calls the code awaits; a call made synchronously is reported with `"pausable": false` and the tool does not count it as a point it ran (a row declares such labels
`unpausable` in `check.cue`, and the report says so). One event loop runs A and B, which is why a held A and B's step can both make progress: B is an ordinary `steps` from `"current"`, run while A waits.

- `start` runs A until it is held, and answers `parked` (label and call number) and the world at that point. If A ends first, it answers `finished`.
- `steps` with one item from `"current"` runs B beside it and answers its result, or `blocked` when B makes no progress for `hangMs` (it waits for what A holds). A blocked B is left waiting.
- `resume` releases A; it runs to its end; with `observeCalls` the result carries the calls from the held one on, each with the world before it, and, if B was blocked, B's reply as `b`.
- `abort` gives A up: the library cancels it at its call with `CancelledError`, which the code's own `except Exception` does not catch, and answers `{"run": n, "ok": true}`. If A does not unwind, the answer says `leaked`.
- `hung`: A or B makes no progress for `hangMs` after a resume. A command that blocks the event loop inside a synchronous call cannot be answered at all by a single-threaded runtime; the parent watch ends the
  adapter and the tool reports exit 2.

While a run is held `reset`, `open`, a second `start`, a `steps` of anything but B, and a `release` of the handle A was started from are `bad-request`. The library enforces this in one place.

## What the library does

| file | what it is for |
| --- | --- |
| `spectron_adapter/host.py` | the protocol loop: the ops, the validation of each request, the handle store, the held run, the changes between two worlds |
| `spectron_adapter/ports.py` | `wrap`: the label of each call, the k-th call's failure, the hold of the k-th call |
| `spectron_adapter/lines.py` | the lines of the declared files that ran while a command was answered (`sys.settrace`, per task, per part of a held run) |
| `spectron_adapter/canon.py` | the canonical text of a world and its SHA-256 (the `digest` of `observe: "changes"`) |
| `spectron_adapter/channel.py` | the pipes or stdio, the reader thread, the parent watch |
| `spectron_adapter/api.py` | `Adapter`, `Served`, `ProtocolError` |

The optional capabilities are `fingerprint` (a text that tells two states apart, so the tool does not revisit them), `batch`, `variants` (several ways to give the same command) and `changes` (the answer to
`observe: "changes"` is what differs from the world the item started from, with the digest of the whole world; the library computes both from `world`).

## Pointing a report at the code: `code`, `sites`, `lines`

A report run with `--where` or `--html` can say where in the code under test each outside call was made, and which of its lines ran. An adapter opts in by naming the files of the code under test and declaring the capabilities:
`Served(name, factory, capabilities + ["sites", "lines"], mutants, code=[<absolute path of service.py>])`. The library computes the paths relative to the directory the tool runs in (the adapter's working directory), hashes the files for
`hello`, and replies `spectron-adapter/1.2`; a file outside that directory is not declared (one line on stderr), and with no `code` the capabilities are left out of `hello`. `sites`: `wrap` reads the frame that made the call
(the innermost frame in a declared file, and its function) when the item asks with `"sites": true`. `lines`: `spectron_adapter/lines.py` follows the declared files with `sys.settrace` while a command runs, when the item,
`start`, B's step or `resume` asks with `"lines": true`, and keeps a held run's lines in separate parts (up to the park, after the resume, and B's). It uses nothing but the standard library, and it is off unless asked for.
The files are read by the tool, which checks them against the hash the adapter declared, so a page never shows code that is not the code that ran.

### JVM: lines with JaCoCo (opt-in)

The JVM host declares `sites` from `-Dspectron.code`, and `lines` only as the lines host, `kotlin/adapter-jvm-lines` (`./gradlew :adapter-jvm-lines:linesHostJar` builds `build/libs/spectron-host-lines.jar` and
copies JaCoCo's agent to `build/libs/jacocoagent.jar`; the first build fetches JaCoCo 0.8.12, and later builds work offline):

```
java -Xmx2g -javaagent:kotlin/adapter-jvm-lines/build/libs/jacocoagent.jar=includes=standin.*,output=none \
     -Dspectron.code=<source roots> -jar kotlin/adapter-jvm-lines/build/libs/spectron-host-lines.jar
```

`includes=` must name the packages of the code under test, and `output=none` keeps the agent from writing `jacoco.exec`. JaCoCo is licensed EPL-2.0, with no GPL secondary-license designation, so the
lines host jar (and any host built with `JacocoProbe` that bundles JaCoCo) is for local use and must not be redistributed. The host checks that the agent instruments each package of the declared code, and
declares no `lines` (one line on stderr says why) when it does not: a package with no class of the declared code on the host's classpath, or with no class carrying the agent's `$jacocoInit`, is not
accepted. The agent's record is global, so the host cuts it by time: it takes it at the start and end of each part of a command (a step, A up to
the park, B, A after the resume) and drops what its own reading of the code's state ran. Only the classes that build themselves when they are first used — a Kotlin `object`, a companion holder, an enum —
are initialised once when the host starts, so the lines of an `object` or an enum are not those of whichever part ran first; when one of them cannot be initialised the host says so on stderr and declares
no `lines`. To use it with your own host, `hostMain { code -> JacocoProbe.connect(code) }` (see `LinesHost.kt`), or implement `LineProbe` (`kotlin/adapter-jvm/.../Lines.kt`).

## Exporting a failing test: `test`

`spectron replay --test <file>` asks the adapter for a test of the difference it found, in the code's own language and harness (the capability `test`, protocol 1.3, [adapter-protocol.md](adapter-protocol.md)): a test that fails while the code differs from the specification on that path, and passes once it does not. The tool writes the text as given and never runs it.

- **Python:** `serve(..., test_import="standin_cancel:served")` names the registry the test imports (`module:function`, a function that returns the `Served` list); with it the library declares `test` and answers the op. The text is made by `spectron_adapter/export.py`
  and runs on `spectron_adapter/testing.py` (`Exported`: `step`, `world`, `fault`, `pair`), which drives the code through the adapter's own pause and fault points, as the replay did. Failures are `case.fail`, so unittest counts a difference as a failure and not as an error.
  `SPECTRON_TEST_ADAPTERS="from=to[,from=to]"` runs a test exported from the bare adapter name `from` on the adapter `to` of the same registry; a substituted build is whole, so the mutant is dropped.
- **JVM:** `Host(..., exporter = TestExport("spectron.adapterByName"))` (`hostMain` in `Host.kt` does it, so the lines host too): `TestExport(factory)` takes the fully qualified name of a `(String) -> Adapter` and renders a Kotlin test of `spectron.exported`, which runs on `Exported`.
  `-Dspectron.test.adapters=from=to[,from=to]` substitutes a build for the bare adapter name `from` (the mutant is dropped); `-Pspectron.exported=<folder>` makes `:adapter-jvm:exportedAsFound` and `:adapter-jvm:exportedFixed` (with `-Pspectron.exported.builds=from=to,...`) compile and run the tests of that folder, as `run.sh` does.
- **Your own language:** write a generator of the same three kinds (`seq`, `fault`, `inter`) from the scenario of the protocol: the same rules as the two libraries (the comparison on the canonical world, the reply kind only; the dry run that finds the call; the pause at `park`), a file name that is a name,
  and the same text for the same scenario. A kind you do not export is answered `unsupported`. Run `spectron adapter-test`: its `test` check asks for each kind you export, twice, and checks the file name and that the text is the same.

## Check it: `spectron adapter-test`

```
spectron adapter-test --adapter-cmd "<command>" [--adapter <name>] [--program <program.json>] [--adapter-channel pipes|stdio] [--adapter-timeout <ms>] [--hang-ms <ms>] [--only <check>,<check>]
```

The kit starts the adapter and runs a scripted session over a program (the built-in one, a four-state chain, or `--program`): the handshake and versions, whether the declared capabilities are honest (what is
not declared is answered `unsupported`), reset determinism, the typing of every observation and the digest test vectors, batching and `maxItems`, `keep` and `release`, the calls of a dry run and of a failed run,
a held run (`start`, B beside it, `resume`, `abort`) where `pause` is declared, the errors of bad requests, and the ends: after `bye`, when the input closes, and when the tool that started the adapter is killed. It
prints one line per check:

```
ok   fault                  {fail:k}: calls are the dry run's first k and injected the k-th; ...
ok   lose                   {lose:k}: the k-th call is made and takes its effect, then the code sees it fail: ...
ok   late                   {late:k}: the k-th call times out before it takes effect and is made after the command, before the world is observed: ...
ok   stall                  {stall:k,hangMs:t}: the k-th call never answers until the code gives it up: ... (cancelled 3, abandoned 0, hung 0)
n/a  undeclared             what the adapter does not declare is refused with `unsupported`: ... (every capability the kit probes is declared)
FAIL observation-typing     every observation is typed: ...: null in row order/1.shipped_at ...
```

`n/a` is only for a capability the adapter does not declare. A capability it declares and the kit cannot exercise is a `FAIL`: `points` when no command of the program makes an outside call, `pause`
when every call says `pausable: false`, `snapshot` when no two commands take effect one after the other. An adapter that skips the code under test looks like that, and must not pass with its checks n/a.
A `hung` reply is a `FAIL` too: the kit's commands take no lock, so a pair of them cannot deadlock.

`--only` runs the checks it names, by the ids the output prints, and always `hello`, `open`, `reset` and `steps`, which the others stand on. An id the kit does not have is exit 2.

Exit 0: every check passed. Exit 1: one failed. Exit 2: the kit could not run, or ran no check.

**What it cannot establish.** The kit compares the adapter with itself, not with the code. It cannot tell that the adapter really calls the code under test: an adapter that answers from a recording, skips
a command, or reports a dry run's calls for a failed run is consistent with itself and passes. It cannot tell that what is observed is the code's state, that a held command is really held at an outside call, or
that a `blocked`, a `hung` or a leak is told when it happens. It says so in its output. What closes that gap is the adapter's own review and pinning, and rows that must differ (the repository's `inter-cancel-v1`,
`inter-cancel-fixed-env-rw`): a replay that cannot tell a defect that is there has been given an adapter that hides it.

Both reference adapters pass the kit on every run of `run.sh`, over the same programs the rows use, and so does the scripted adapter in `ts/tests/fake_adapter.ts` when it is told no lie. Each lie of that adapter
that a data case can show (a wrong digest, a `null` in a world, a failed run with the wrong calls, a held run parked after its call ran, ...) fails the kit, and `ts/tests/cases/adapter_test.json` holds the cases.
