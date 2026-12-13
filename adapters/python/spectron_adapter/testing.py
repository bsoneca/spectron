"""What an exported test runs on: one command at a time, on the code of this process, against the worlds the specification allows.

The text an adapter writes for op `test` (#TestScenario, docs/adapter-protocol.md) drives the code through this class, as the replay drove it through the protocol:
`step` for a command of the path, `world` for the world after it, `fault` for a command whose call was made to fail and `pair` for the two commands the replay
interleaved. Every judgement is a `case.fail`, so unittest counts a difference as a failure and not as an error. A build of the code other than the registry the test
names is chosen with SPECTRON_TEST_ADAPTERS, `from=to[,from=to]`: a test exported from `from` runs on the adapter `to` of the same registry.
"""
from __future__ import annotations

import asyncio
import os

from . import ports
from .canon import canonical_text
from .host import normalize, reply_of_exception

RAN = ("applied", "refused")  # the replies of a command that ran: an aborted or a crashed one did not run


def shown(world):
    """A world as a failure says it: the canonical text, indented under its own words."""
    return canonical_text(world).replace("\n", "\n    ")


class Exported:
    """One test's run: the code of one adapter of the registry, freshly built, with nothing of the session's about it."""

    def __init__(self, case, served_list, adapter, mutant=None, exclude=None):
        self.case = case
        self.exclude = {m: set(fs) for m, fs in (exclude or {}).items()}
        served, substituted = self._registry(case, served_list, adapter)
        # a substituted build is the fixed code, whole: the mutant of the build the test was exported from is not applied to it
        self.inst = served.factory(None if substituted else mutant)
        self.inst.reset()

    def _world(self):
        return normalize(self.inst.world())

    @staticmethod
    def _registry(case, served_list, adapter):
        """The adapter a test runs on, and whether it is a substitute: the name itself, or the one SPECTRON_TEST_ADAPTERS substitutes for the bare adapter name (`from=to`)."""
        name = adapter
        for entry in os.environ.get("SPECTRON_TEST_ADAPTERS", "").split(","):
            src, _, dst = entry.strip().partition("=")
            if src == adapter and dst.strip():
                name = dst.strip()
        for s in served_list:
            if s.name == name:
                return s, name != adapter
        case.fail("no adapter %s in the registry" % name)

    # ---- one command

    def _execute(self, cmd, variant, now, make=None):
        """One command, on a loop of its own: `make()` builds the Run it runs with, inside that loop. Returns the reply and the Run."""
        async def go():
            self.inst.set_clock(now)
            run = make() if make is not None else None
            token = ports.activate(run)
            try:
                try:
                    r = await self.inst.run(cmd, variant)
                    reply = {"kind": "applied"} if r is None else r
                except Exception as e:
                    reply = reply_of_exception(e)  # the reply the protocol would answer, as the session does
                if run is not None:
                    await run.land()  # a late call is made now: after the command, before the world is read
                return reply, run
            finally:
                ports.deactivate(token)
        try:
            return asyncio.run(go())
        except ports.CannotHold:
            self.case.fail("the command cannot be held: the code makes a synchronous call, so the adapter cannot stop it")

    def _kind(self, cmd, variant, now, make=None):
        reply, run = self._execute(cmd, variant, now, make)
        return reply["kind"], run

    # ---- the judgements

    def _project(self, world):
        """A world as the comparison sees it: the excluded fields left out."""
        rows = {}
        for ref, row in (world.get("rows") or {}).items():
            machine = ref.rsplit("/", 1)[0] if "/" in ref else ref
            ex = self.exclude.get(machine, ())
            rows[ref] = {"state": row["state"], "fields": {n: v for n, v in (row.get("fields") or {}).items() if n not in ex}}
        return {"rows": rows, "outbox": list(world.get("outbox") or [])}

    def _shown(self, world=None):
        return shown(self._project(self._world() if world is None else world))

    def _same(self, want):
        """Whether the code's world is the specification's, once what is not compared is left out."""
        return shown(self._project(self._world())) == shown(self._project(want))

    def _differ(self, what, want):
        self.case.fail("%s is not what the specification allows:\n%s\nspecification allows:\n%s" % (what, self._shown(), shown(self._project(want))))

    # ---- what a test calls

    def step(self, cmd, now=0, variant="", reply="applied"):
        """One command of the path: the code must answer it what the specification did."""
        kind, _ = self._kind(cmd, variant, now)
        if kind != reply:
            self.case.fail("the code answered %s the command, and the specification answers %s" % (kind, reply))

    def world(self, want):
        """The world of the code now is the one the specification leaves."""
        if not self._same(want):
            self._differ("the world of the code", want)

    def fault(self, cmd, now=0, variant="", how="fail", label="", occurrence=1, rule="unchanged", spec_reply="applied", spec_world=None, before=None):
        """The command whose call was made to fail, from the world the steps left: the dry run finds the call, the call is made to fail, and what the code does
        after it is what the label's rule allows."""
        k = self._which(cmd, variant, now, label, occurrence)
        kind, _ = self._kind(cmd, variant, now, lambda: ports.Run(self._world, **{how: k}))
        if kind == "applied":
            # the code says the command took effect: the specification applies it too, and the world is the one it leaves
            if spec_reply != "applied":
                self.case.fail("the code applied the command and the specification refuses it")
            if not self._same(spec_world):
                self._differ("the world after the command the code applied", spec_world)
        elif rule == "unchanged":
            if not self._same(before):
                self._differ("the world after the call %s of the command" % how, before)
        else:
            # retryable: the command is run again, and it must then leave the specification's world
            again, _ = self._kind(cmd, variant, now)
            if again != spec_reply:
                self.case.fail("the command run again after the call %s answered %s, and the specification answers %s" % (how, again, spec_reply))
            if not self._same(spec_world):
                self._differ("the world after the command run again", spec_world)

    def _which(self, cmd, variant, now, label, occurrence):
        """Which call of the command it is: the occurrence-th of the label, as the command's dry run makes them. The dry run leaves the code where it found it:
        the call is made to fail from the same state."""
        snap = self.inst.snapshot()
        try:
            _, run = self._kind(cmd, variant, now, lambda: ports.Run(self._world, record=True))
        finally:
            self.inst.restore(snap)
        seen = 0
        for i, c in enumerate(run.calls, 1):
            if c["label"] == label:
                seen += 1
                if seen == occurrence:
                    return i
        self.case.fail("the code no longer makes call %d to %s: this test no longer applies; delete it" % (occurrence, label))

    def pair(self, a, a_variant="", a_may_abort=False, b=None, b_variant="", b_may_abort=False, now=0, park=1, causal=False, hang_ms=2000, outcomes=()):
        """A is held before its park-th outside call, B runs beside it, then A resumes: what the code answers, and the world it leaves, must be one of the outcomes
        the specification allows (each is one case of which commands ran)."""
        try:
            ra, rb, blocked = asyncio.run(self._pair(a, a_variant, b, b_variant, now, park, hang_ms))
        except ports.CannotHold:
            self.case.fail("the command cannot be held: the code makes a synchronous call, so the adapter cannot stop it")
        except _Hung as e:
            self.case.fail("%s made no progress for %d ms" % (e.who, hang_ms))
        # B waited for what A held: it ended after A, so B;A was not what ran
        allowed = [o for o in outcomes if not (blocked and o[0] == "B;A")]
        for name, kind_a, kind_b, expected in allowed:
            if (kind_a, kind_b) == (ra, rb) and shown(self._project(self._world())) == shown(self._project(expected)):
                return
        self._pair_failed(allowed, a, b, causal, a_may_abort, b_may_abort, ra, rb)

    async def _pair(self, a, a_variant, b, b_variant, now, park, hang_ms):
        hang = hang_ms / 1000.0

        async def task(cmd, variant, run):
            token = ports.activate(run)
            try:
                r = await self.inst.run(cmd, variant)
                return {"kind": "applied"} if r is None else r
            except Exception as e:
                return reply_of_exception(e)
            finally:
                ports.deactivate(token)

        async def ended(t, who):
            """The reply of one of the two; a command that made no progress for the wait is a failure, and is cancelled."""
            if not t.done():
                t.cancel()
                await asyncio.wait([t], timeout=1.0)
                raise _Hung(who)
            return t.result()["kind"]

        self.inst.set_clock(now)
        held = ports.Run(self._world, park=park)
        ta = asyncio.ensure_future(task(a, a_variant, held))
        await asyncio.wait([ta, held.parked_future], timeout=hang, return_when=asyncio.FIRST_COMPLETED)
        if not ta.done() and not held.parked_future.done():
            await ended(ta, "A")
        if ta.done():
            # A never reached the call it was to be held before: it ran to the end, and B runs after it
            ra = await ended(ta, "A")
            tb = asyncio.ensure_future(task(b, b_variant, None))
            await asyncio.wait([tb], timeout=hang)
            return ra, await ended(tb, "B"), False
        tb = asyncio.ensure_future(task(b, b_variant, None))
        await asyncio.wait([tb], timeout=hang)  # B runs while A is held: it may be blocked by what A holds
        blocked = not tb.done()
        held.resume_future.set_result(None)
        await asyncio.wait([ta], timeout=hang)
        ra = await ended(ta, "A")
        if blocked:
            await asyncio.wait([tb], timeout=hang)  # a B that was blocked ends after A
        return ra, await ended(tb, "B"), blocked

    def _pair_failed(self, outcomes, a, b, causal, a_may_abort, b_may_abort, ra, rb):
        """Why the run of the pair is not one the specification allows."""
        why = []
        if ra not in RAN and not a_may_abort:
            why.append("the command %r answered %s, which is not declared to be given up on" % (a, ra))
        if rb not in RAN and not b_may_abort:
            why.append("the command %r answered %s, which is not declared to be given up on" % (b, rb))
        if not why:
            why.append("what the two commands left is not one the specification allows%s" % (" (its pair is causal, so only the order A;B is)" if causal else ""))
        self.case.fail("%s:\n%s\nspecification allows:\n%s" % ("; ".join(why), self._shown(),
                                                                "\n".join("%s: %s, %s,\n%s" % (o[0], o[1], o[2], shown(self._project(o[3]))) for o in outcomes)))


class _Hung(Exception):
    """A command of a pair made no progress for the wait."""

    def __init__(self, who):
        super().__init__(who)
        self.who = who