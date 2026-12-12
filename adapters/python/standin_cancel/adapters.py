"""The cancel stand-in as adapters of the protocol: how a specification command becomes a call to the code, and the code's rows
become the specification's world. The code is reached through its real entry point (CancelOrderUseCase.handle); only its
repository, the port to the outside, is wrapped."""
from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone

from spectron_adapter import Adapter, GaveUp, Refused, Served, wrap

from . import service as svc

ATOMIC, READ_THEN_WRITE, CONDITIONAL = "atomic", "read-then-write", "conditional"

# Hour 0 of the specification: the code's instants are `BASE + h hours` (shipped_at of an order, canceled_at of a cancel).
BASE = datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
LIFECYCLE = ["pending", "awaiting_payment", "payment_started", "payment_received", "payment_settled", "confirmed", "shipped"]


def at(hours):
    return None if hours is None else BASE + timedelta(hours=hours)


def hours(t):
    return None if t is None else int((t - BASE) / timedelta(hours=1))


def arrow(event):
    """The other writers' arrows (the program's env events): the statuses each moves from, and to."""
    to = event[3:] if event.startswith("to_") else event
    if to == "error":
        return set(LIFECYCLE), svc.ERROR
    if to in LIFECYCLE and LIFECYCLE.index(to) > 0:
        return {LIFECYCLE[LIFECYCLE.index(to) - 1]}, to
    return None


class CancelAdapter(Adapter):
    def __init__(self, guard_transient, env_writer=ATOMIC, suspend=False, deadline=None):
        self.guard_transient = guard_transient
        self.env_writer = env_writer
        self.suspend = suspend
        self.deadline = deadline  # seconds the code gives each call of its port, else none
        self.reset()

    def reset(self):
        self.repo = svc.InMemoryOrderRepository()
        self.keys = []

    def snapshot(self):
        return (self.repo.snapshot(), list(self.keys))

    def restore(self, snap):
        self.repo.restore(snap[0])
        self.keys = list(snap[1])

    def set_clock(self, now):
        pass  # the cancel reads the instants of its commands, not a clock

    async def run(self, cmd, variant):
        kind, body = next(iter(cmd.items()))
        if kind == "advance":
            return None
        if kind == "create":
            self.repo.add(svc.Order(body["key"], body.get("state") or "pending", at(body["input"].get("shipped_at"))))
            self.keys = self.keys + [body["key"]]
            return None
        if kind == "env":
            await self._env(body)
            return None
        await self._cancel(body)
        return None

    async def _env(self, body):
        move = arrow(body["event"])
        if move is None:
            raise Refused("no such arrow")
        sources, to = move
        key = body["key"]
        if self.env_writer == ATOMIC:
            # one step, no outside call: never preempted
            if (await self.repo.findById(key)).status in sources:
                await self.repo.update(key, to)
                return
            raise Refused("not in a status the arrow moves from")
        # read, check, then write through the wrapped repository: it can be held and preempted
        writer = svc.OrderLifecycleWriter(wrap(self.repo, "OrderRepository"), self.env_writer == CONDITIONAL)
        outcome = await writer.move(key, sources, to)
        if outcome == svc.OrderLifecycleWriter.REFUSED:
            raise Refused("not in a status the arrow moves from")
        if outcome == svc.OrderLifecycleWriter.LOST_RACE:
            raise GaveUp("the row changed after it was read: the conditional write lost")  # the writer's legal give-up

    async def _cancel(self, body):
        payload = body["payload"]
        cancel = svc.SellerCancel(payload.get("permanent") is True, at(payload.get("canceled_at")))
        if self.suspend:
            port = wrap(svc.HoppingOrderRepository(self.repo), "SuspendOrderRepository")
        else:
            port = wrap(self.repo, "OrderRepository")
        outcome = await svc.CancelOrderUseCase(port, svc.CancelRecorder(port, self.guard_transient, self.deadline), self.deadline).handle(body["key"], cancel)
        if outcome == svc.NOTHING_TO_WRITE:
            raise Refused("nothing to write")
        if outcome == svc.LOST_RACE:
            raise GaveUp("lost the race twice")

    def world(self):
        rows = {}
        for k in self.keys:
            d = self.repo.rows[k]
            rows["order/%d" % k] = {"state": d.status, "fields": {
                "id": k, "shipped_at": hours(d.shipped_at), "canceled_late_at": hours(d.canceled_late_at)}}
        return {"rows": rows, "outbox": []}

    def fingerprint(self):
        out = []
        for k in self.keys:
            d = self.repo.rows[k]
            out.append("%d:%s:%s:%s" % (k, d.status, hours(d.shipped_at), hours(d.canceled_late_at)))
        return ";".join(out)


CAPABILITIES = ["snapshot", "points", "fault", "lose", "late", "stall", "pause", "fingerprint", "batch", "variants", "changes", "sites", "lines", "test"]
# the code under test: the service, not the adapter that drives it
CODE = [os.path.join(os.path.dirname(os.path.abspath(__file__)), "service.py")]


# The deadline of the stand-in that has one: short, so a stalled call costs a replay little.
DEADLINE = 0.1


def _cancel(guard_transient, env_writer=ATOMIC, suspend=False, deadline=None):
    flags = ["guardTransient"] + ([] if env_writer == ATOMIC else ["conditionalWrite"])

    def make(flip):
        guard = (not guard_transient) if flip == "guardTransient" else guard_transient
        writer = env_writer
        if flip == "conditionalWrite":
            writer = READ_THEN_WRITE if env_writer == CONDITIONAL else CONDITIONAL
        return CancelAdapter(guard, writer, suspend, deadline)
    return flags, make


def served():
    builds = {
        "cancel-v1": _cancel(False),
        "cancel-fixed": _cancel(True),
        "cancel-fixed-env-rw": _cancel(True, READ_THEN_WRITE),   # the other writers read, then write what the row holds
        "cancel-fixed-env-cas": _cancel(True, CONDITIONAL),      # the other writers write only if the row is as they read it
        "cancel-fixed-suspend": _cancel(True, suspend=True),     # the same cancel behind a port that really suspends
        "cancel-fixed-deadline": _cancel(True, suspend=True, deadline=DEADLINE),  # ... and a deadline of its own on each call, given up by cancelling it
    }
    return [Served(name, make, CAPABILITIES, flags, CODE) for name, (flags, make) in sorted(builds.items())]
