"""Unit tests of the adapter library: the digest vectors of docs/adapter-protocol.md, the typing of a world, the changes between two worlds, the ports wrapper,
the answers to single requests (before open, a blank line, a held run) and the failing test op `test` renders and runs.

Run: python3 -B -m unittest discover -s adapters/python/tests
"""
import asyncio
import io
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from spectron_adapter import canon, export, ports  # noqa: E402
from spectron_adapter.api import Adapter, ProtocolError, Served  # noqa: E402
from spectron_adapter.host import Session, changes_between, normalize  # noqa: E402

VECTOR = {
    "rows": {"m/2": {"state": "b", "fields": {"n": 5}}, "m/10": {"state": "a", "fields": {"ok": True, "n": -3, "x": None}}},
    "outbox": [
        {"ref": "m/2", "effect": "charge", "payload": {"amount": 7}},
        {"ref": "m/10", "effect": "charge", "payload": {}},
        {"ref": "m/2", "effect": "charge", "payload": {"amount": 7}},
    ],
}


class Canon(unittest.TestCase):
    def test_vector(self):
        self.assertEqual(canon.digest(VECTOR), "970baf354f3b5da1cccdfb077a4a313d29042e12690476921e763878da752d84")

    def test_empty_world(self):
        self.assertEqual(canon.digest({"rows": {}, "outbox": []}), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")

    def test_outbox_order_does_not_matter(self):
        flipped = dict(VECTOR, outbox=list(reversed(VECTOR["outbox"])))
        self.assertEqual(canon.digest(flipped), canon.digest(VECTOR))


class Typing(unittest.TestCase):
    def test_absent_fields_are_left_out(self):
        w = normalize(VECTOR)
        self.assertNotIn("x", w["rows"]["m/10"]["fields"])

    def test_a_float_is_refused(self):
        with self.assertRaises(ProtocolError):
            normalize({"rows": {"m/1": {"state": "a", "fields": {"n": 7.0}}}, "outbox": []})

    def test_a_string_is_refused(self):
        with self.assertRaises(ProtocolError):
            normalize({"rows": {"m/1": {"state": "a", "fields": {"n": "7"}}}, "outbox": []})


class Changes(unittest.TestCase):
    def test_changes(self):
        old = normalize(VECTOR)
        new = normalize(VECTOR)
        new["rows"]["m/2"] = {"state": "c", "fields": {"n": 5}}
        del new["rows"]["m/10"]
        new["outbox"].append({"ref": "m/2", "effect": "mail", "payload": {}})
        c = changes_between(old, new)
        self.assertEqual(c["rows"], {"m/2": {"state": "c", "fields": {"n": 5}}})
        self.assertEqual(c["removed"], ["m/10"])
        self.assertEqual(c["outboxAdded"], [{"ref": "m/2", "effect": "mail", "payload": {}}])
        self.assertEqual(c["outboxRemoved"], [])

    def test_no_change(self):
        w = normalize(VECTOR)
        self.assertEqual(changes_between(w, w), {"rows": {}, "removed": [], "outboxAdded": [], "outboxRemoved": []})

    def test_a_boolean_is_not_an_integer_in_a_row(self):
        # in Python True == 1 and False == 0: a field that goes from 1 to true, or from 0 to false, is a change
        for before, after in ((1, True), (0, False), (True, 1)):
            old = {"rows": {"m/1": {"state": "a", "fields": {"n": before}}}, "outbox": []}
            new = {"rows": {"m/1": {"state": "a", "fields": {"n": after}}}, "outbox": []}
            self.assertEqual(changes_between(old, new)["rows"], {"m/1": {"state": "a", "fields": {"n": after}}}, (before, after))

    def test_a_boolean_is_not_an_integer_in_the_outbox(self):
        old = {"rows": {}, "outbox": [{"ref": "m/1", "effect": "charge", "payload": {"n": 1}}]}
        new = {"rows": {}, "outbox": [{"ref": "m/1", "effect": "charge", "payload": {"n": True}}]}
        c = changes_between(old, new)
        self.assertEqual(c["outboxAdded"], new["outbox"])
        self.assertEqual(c["outboxRemoved"], old["outbox"])


class Repo:
    def __init__(self):
        self.found = []

    async def find(self, i):
        self.found.append(i)
        return i

    def sync(self):
        return 1


class Ports(unittest.IsolatedAsyncioTestCase):
    async def test_records_labels(self):
        run = ports.Run(lambda: {}, record=True)
        token = ports.activate(run)
        try:
            p = ports.wrap(Repo(), "Repo")
            self.assertEqual(await p.find(3), 3)
            self.assertEqual(p.sync(), 1)
        finally:
            ports.deactivate(token)
        self.assertEqual([c["label"] for c in run.calls], ["Repo.find", "Repo.sync"])

    async def test_fails_the_kth_call_before_it_has_an_effect(self):
        run = ports.Run(lambda: {}, record=True, fail=2)
        token = ports.activate(run)
        try:
            p = ports.wrap(Repo(), "Repo")
            await p.find(1)
            with self.assertRaises(ports.PortFailure):
                await p.find(2)
        finally:
            ports.deactivate(token)
        self.assertEqual(run.injected, "Repo.find")

    async def test_loses_the_kth_answer_after_its_effect(self):
        run = ports.Run(lambda: {}, record=True, lose=2)
        token = ports.activate(run)
        repo = Repo()
        try:
            p = ports.wrap(repo, "Repo")
            await p.find(1)
            with self.assertRaises(ports.ResponseLost) as caught:
                await p.find(2)
            self.assertIsInstance(caught.exception, TimeoutError)
            await p.find(3)  # the command runs on
        finally:
            ports.deactivate(token)
        self.assertEqual(repo.found, [1, 2, 3])  # the call was made whole: its effect landed
        self.assertEqual(run.injected, "Repo.find")
        self.assertEqual([c["label"] for c in run.calls], ["Repo.find", "Repo.find"])  # the calls up to and including the lost one

    async def test_a_sync_port_loses_its_answer_too_and_a_lost_type_is_the_ports_own(self):
        class MyTimeout(Exception):
            pass

        run = ports.Run(lambda: {}, record=True, lose=1)
        token = ports.activate(run)
        try:
            p = ports.wrap(Repo(), "Repo", lost=MyTimeout)
            with self.assertRaises(MyTimeout):
                p.sync()
        finally:
            ports.deactivate(token)
        self.assertEqual(run.injected, "Repo.sync")
        run = ports.Run(lambda: {}, record=True, lose=1)
        token = ports.activate(run)
        try:
            p = ports.wrap(Repo(), "Repo", lost=lambda label: MyTimeout(label))
            with self.assertRaises(MyTimeout):
                await p.find(1)
        finally:
            ports.deactivate(token)

    async def test_a_late_call_lands_after_the_command_async(self):
        run = ports.Run(lambda: {}, record=True, late=2)
        token = ports.activate(run)
        repo = Repo()
        try:
            p = ports.wrap(repo, "Repo")
            await p.find(1)
            with self.assertRaises(ports.ResponseLost) as caught:
                await p.find(2)
            self.assertIsInstance(caught.exception, TimeoutError)
            self.assertEqual(repo.found, [1])  # the command's own read sees no effect of the call
            await p.find(3)  # the command runs on
        finally:
            ports.deactivate(token)
        self.assertEqual(repo.found, [1, 3])
        await run.land()
        self.assertEqual(repo.found, [1, 3, 2])  # the effect lands after the command
        await run.land()
        self.assertEqual(repo.found, [1, 3, 2])  # once
        self.assertEqual(run.injected, "Repo.find")
        self.assertEqual([c["label"] for c in run.calls], ["Repo.find", "Repo.find"])  # the calls up to and including the late one

    async def test_a_late_sync_call_lands_after_the_command_and_a_timeout_type_is_the_ports_own(self):
        class MyTimeout(Exception):
            pass

        run = ports.Run(lambda: {}, record=True, late=1)
        token = ports.activate(run)
        repo = Repo()
        try:
            p = ports.wrap(repo, "Repo", lost=MyTimeout)
            with self.assertRaises(MyTimeout):
                p.sync()
        finally:
            ports.deactivate(token)
        self.assertEqual(run.injected, "Repo.sync")
        self.assertEqual(repo.found, [])
        await run.land()

    async def test_a_late_call_that_fails_when_it_lands_is_swallowed(self):
        class Refusing:
            async def find(self, x):
                raise ValueError("refused")

        run = ports.Run(lambda: {}, record=True, late=1)
        token = ports.activate(run)
        try:
            with self.assertRaises(ports.ResponseLost):
                await ports.wrap(Refusing(), "R").find(1)
        finally:
            ports.deactivate(token)
        await run.land()  # nothing landed, and that is not an error

    async def test_a_call_that_fails_by_itself_loses_no_answer(self):
        class Broken:
            def boom(self):
                raise ValueError("real")

        run = ports.Run(lambda: {}, record=True, lose=1)
        token = ports.activate(run)
        try:
            with self.assertRaises(ValueError):
                ports.wrap(Broken(), "B").boom()
        finally:
            ports.deactivate(token)
        self.assertIsNone(run.injected)

    async def test_parks_until_resumed(self):
        run = ports.Run(lambda: {"w": 1}, record=True, park=1)
        token = ports.activate(run)
        try:
            p = ports.wrap(Repo(), "Repo")
            task = asyncio.ensure_future(p.find(5))
            await run.parked_future
            self.assertEqual(run.parked, ("Repo.find", 1, {"w": 1}))
            self.assertFalse(task.done())
            run.resume_future.set_result(None)
            self.assertEqual(await task, 5)
        finally:
            ports.deactivate(token)

    async def test_a_sync_port_cannot_be_held(self):
        run = ports.Run(lambda: {}, record=True, park=1)
        token = ports.activate(run)
        try:
            p = ports.wrap(Repo(), "Repo")
            with self.assertRaises(ports.CannotHold):
                p.sync()
        finally:
            ports.deactivate(token)


class Stalls(unittest.IsolatedAsyncioTestCase):
    """`{stall:k}`: the k-th call never answers, until the code gives it up, or the run ends it, or the bound passes."""

    async def stalled(self, port, body, hang=0.1, k=1):
        run = ports.Run(lambda: {}, record=True, stall=k, hang=hang)
        token = ports.activate(run)
        try:
            result = await body(ports.wrap(port, "Repo"))
        finally:
            ports.deactivate(token)
        await run.end_stall()
        return run, result

    async def test_a_deadline_that_cancels_the_call_is_cancelled_and_the_port_is_untouched(self):
        repo = Repo()

        async def body(p):
            with self.assertRaises(asyncio.TimeoutError):
                await asyncio.wait_for(p.find(1), 0.01)
        run, _ = await self.stalled(repo, body)
        self.assertEqual((run.ended, run.stalled, run.injected, run.leaked), ("cancelled", "Repo.find", "Repo.find", False))
        self.assertEqual(repo.found, [])

    async def test_no_deadline_is_hung_after_the_bound_and_no_task_is_left(self):
        repo = Repo()

        async def body(p):
            with self.assertRaises(ports.CallStalled):
                await p.find(1)
        run, _ = await self.stalled(repo, body, hang=0.1)
        self.assertEqual(run.ended, "hung")
        self.assertEqual(repo.found, [])

    async def test_a_wait_that_gives_up_without_cancelling_is_abandoned_and_the_call_raises_when_the_run_ends_it(self):
        repo = Repo()
        seen = []

        async def body(p):
            async def call():
                try:
                    await p.find(1)
                except ports.CallStalled as e:
                    seen.append(e)
                    raise
            task = asyncio.ensure_future(call())
            done, _ = await asyncio.wait([task], timeout=0.01)  # the code stops waiting, and does not cancel
            self.assertFalse(done)
            return task
        run, task = await self.stalled(repo, body, hang=1.0)
        self.assertEqual((run.ended, run.leaked), ("abandoned", False))
        self.assertEqual(len(seen), 1)
        with self.assertRaises(ports.CallStalled):
            await task
        self.assertEqual(repo.found, [])

    async def test_a_synchronous_port_cannot_be_stalled(self):
        run = ports.Run(lambda: {}, record=True, stall=1, hang=0.1)
        token = ports.activate(run)
        try:
            with self.assertRaises(ports.CannotStall):
                ports.wrap(Repo(), "Repo").sync()
        finally:
            ports.deactivate(token)

    async def test_only_the_kth_call_stalls(self):
        repo = Repo()

        async def body(p):
            self.assertEqual(await p.find(1), 1)
            with self.assertRaises(asyncio.TimeoutError):
                await asyncio.wait_for(p.find(2), 0.01)
        run, _ = await self.stalled(repo, body, k=2)
        self.assertEqual(run.ended, "cancelled")
        self.assertEqual(repo.found, [1])
        self.assertEqual([c["label"] for c in run.calls], ["Repo.find", "Repo.find"])


class Requests(unittest.IsolatedAsyncioTestCase):
    """The protocol loop's answers to single requests (no channel: `handle` takes a line and gives the reply)."""

    async def asyncSetUp(self):
        self.session = Session(None, [], "test 0")
        reply, _ = await self.session.handle(b'{"id":1,"op":"hello","protocol":"spectron-adapter/1"}\n')
        self.assertNotIn("error", reply)

    async def test_a_blank_line_is_not_answered(self):
        for line in (b"\n", b"   \n", b"\r\n", b"\t\n"):
            reply, bye = await self.session.handle(line)
            self.assertIsNone(reply, line)
            self.assertFalse(bye)

    async def test_start_resume_and_abort_before_open_are_bad_requests(self):
        for op in ('"start","run":1,"from":"current","cmd":{"advance":1},"now":0,"park":1', '"resume","run":1', '"abort","run":1'):
            reply, _ = await self.session.handle(('{"id":2,"op":%s}\n' % op).encode())
            self.assertEqual(reply["error"]["kind"], "bad-request", op)


class _Port:
    async def call(self):
        return None


class _Locked(Adapter):
    """A holds a lock across its outside call; B writes a row, then waits for that lock (it is blocked while A is held)."""

    def __init__(self):
        self.reset()

    def reset(self):
        self.rows = {}
        self.lock = asyncio.Lock()
        self.port = ports.wrap(_Port(), "Port")

    def snapshot(self):
        return dict(self.rows)

    def restore(self, snap):
        self.rows = dict(snap)

    def set_clock(self, now):
        pass

    async def run(self, cmd, variant):
        if cmd["create"]["key"] == 1:
            async with self.lock:
                await self.port.call()
                self.rows["m/1"] = {"state": "a", "fields": {}}
        else:
            self.rows["m/2"] = {"state": "partial", "fields": {}}
            async with self.lock:
                self.rows["m/2"] = {"state": "b", "fields": {}}

    def world(self):
        return {"rows": dict(self.rows), "outbox": []}


class HeldRuns(unittest.IsolatedAsyncioTestCase):
    A = {"create": {"machine": "m", "key": 1, "input": {}}}
    B = {"create": {"machine": "m", "key": 2, "input": {}}}

    async def asyncSetUp(self):
        self.session = Session(None, [Served("locked", lambda mutant: _Locked(), ["snapshot", "points", "pause"])], "test 0")
        self.next_id = 0
        await self.ok({"op": "hello", "protocol": "spectron-adapter/1"})
        await self.ok({"op": "open", "adapter": "locked"})
        self.h = (await self.ok({"op": "reset"}))["snap"]

    async def call(self, req):
        self.next_id += 1
        reply, _ = await self.session.handle((json.dumps(dict(req, id=self.next_id)) + "\n").encode())
        return reply

    async def ok(self, req):
        reply = await self.call(req)
        self.assertNotIn("error", reply)
        return reply

    async def test_resume_of_a_blocked_pair_reports_the_world_a_was_held_in(self):
        held = await self.ok({"op": "start", "run": 1, "from": self.h, "cmd": self.A, "now": 0, "park": 1, "hangMs": 50})
        b = await self.ok({"op": "steps", "items": [{"from": "current", "cmd": self.B, "now": 0, "points": "none"}]})
        self.assertIn("blocked", b)
        r = await self.ok({"op": "resume", "run": 1, "observeCalls": True})
        # B wrote before it blocked: the first call's world is still the one A was held in (docs/adapter-protocol.md, resume)
        self.assertEqual(r["finished"]["calls"][0]["observe"], held["observe"])
        self.assertEqual(r["finished"]["b"]["reply"], {"kind": "applied"})

    async def lose_session(self, capabilities):
        self.session = Session(None, [Served("locked", lambda mutant: _Locked(), capabilities)], "test 0")
        await self.ok({"op": "hello", "protocol": "spectron-adapter/1.1"})
        await self.ok({"op": "open", "adapter": "locked"})
        self.h = (await self.ok({"op": "reset"}))["snap"]

    def lose_item(self, k):
        return {"op": "steps", "items": [{"from": self.h, "cmd": self.A, "now": 0, "points": {"lose": k}}]}

    async def test_a_lose_item_without_the_capability_is_unsupported_and_lose_0_is_a_bad_request(self):
        await self.lose_session(["snapshot", "points", "fault"])
        self.assertEqual((await self.call(self.lose_item(1)))["error"]["kind"], "unsupported")
        await self.lose_session(["snapshot", "points", "fault", "lose"])
        self.assertEqual((await self.call(self.lose_item(0)))["error"]["kind"], "bad-request")
        self.assertEqual((await self.call(self.lose_item(1.5)))["error"]["kind"], "bad-request")

    def late_item(self, k):
        return {"op": "steps", "items": [{"from": self.h, "cmd": self.A, "now": 0, "points": {"late": k}}]}

    async def test_a_late_item_without_the_capability_is_unsupported_and_late_0_is_a_bad_request(self):
        await self.lose_session(["snapshot", "points", "fault", "lose"])
        self.assertEqual((await self.call(self.late_item(1)))["error"]["kind"], "unsupported")
        await self.lose_session(["snapshot", "points", "fault", "late"])
        self.assertEqual((await self.call(self.late_item(0)))["error"]["kind"], "bad-request")

    async def test_a_late_item_names_the_call_injected_and_reports_the_calls_up_to_it(self):
        await self.lose_session(["snapshot", "points", "fault", "late"])
        r = (await self.ok(self.late_item(1)))["results"][0]
        self.assertEqual(r["injected"], "Port.call")
        self.assertEqual([c["label"] for c in r["calls"]], ["Port.call"])
        self.assertEqual(r["reply"]["kind"], "crashed")

    def stall_item(self, points):
        return {"op": "steps", "items": [{"from": self.h, "cmd": self.A, "now": 0, "points": points}]}

    async def test_a_stall_item_needs_the_capability_and_hangMs(self):
        await self.lose_session(["snapshot", "points", "fault", "late"])
        self.assertEqual((await self.call(self.stall_item({"stall": 1, "hangMs": 10})))["error"]["kind"], "unsupported")
        await self.lose_session(["snapshot", "points", "fault", "stall"])
        for bad in ({"stall": 1}, {"stall": 0, "hangMs": 10}, {"stall": 1, "hangMs": 0}, {"stall": 1, "hangMs": "10"}):
            self.assertEqual((await self.call(self.stall_item(bad)))["error"]["kind"], "bad-request", bad)

    async def test_a_stall_item_with_no_deadline_says_hung_and_names_the_call(self):
        await self.lose_session(["snapshot", "points", "fault", "stall"])
        r = (await self.ok(self.stall_item({"stall": 1, "hangMs": 50})))["results"][0]
        self.assertEqual((r["stall"], r["injected"], r["reply"]["kind"]), ("hung", "Port.call", "crashed"))
        self.assertEqual([c["label"] for c in r["calls"]], ["Port.call"])
        self.assertNotIn("leaked", r)

    async def test_a_lose_item_makes_the_call_and_names_it_injected(self):
        await self.lose_session(["snapshot", "points", "fault", "lose"])
        r = (await self.ok(self.lose_item(1)))["results"][0]
        self.assertEqual(r["injected"], "Port.call")
        self.assertEqual([c["label"] for c in r["calls"]], ["Port.call"])
        self.assertEqual(r["reply"]["kind"], "crashed")
        hello = await self.ok({"op": "hello", "protocol": "spectron-adapter/1"})
        self.assertEqual(hello["protocol"], "spectron-adapter/1.1")

    async def test_resume_does_not_take_observe_changes(self):
        await self.ok({"op": "start", "run": 1, "from": self.h, "cmd": self.A, "now": 0, "park": 1, "hangMs": 50})
        r = await self.call({"op": "resume", "run": 1, "observe": "changes"})
        self.assertEqual(r["error"]["kind"], "bad-request")
        await self.ok({"op": "abort", "run": 1})


ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
SERVICE = "adapters/python/standin_cancel/service.py"


def line_of(text):
    """The line of the stand-in service that holds `text` (the first one): what a site must name."""
    with open(os.path.join(ROOT, SERVICE)) as f:
        for n, line in enumerate(f, 1):
            if text in line:
                return n
    raise AssertionError(text)


class Sites(unittest.IsolatedAsyncioTestCase):
    """Call sites (capability sites) of the cancel stand-in, which declares its service as its code."""

    async def asyncSetUp(self):
        from standin_cancel import served
        self.cwd = os.getcwd()
        os.chdir(ROOT)
        self.session = Session(None, served(), "test 0")
        self.next_id = 0
        self.hello = await self.ok({"op": "hello", "protocol": "spectron-adapter/1"})
        await self.ok({"op": "open", "adapter": "cancel-v1"})
        self.h = (await self.ok({"op": "reset"}))["snap"]

    async def asyncTearDown(self):
        os.chdir(self.cwd)

    async def call(self, req):
        self.next_id += 1
        reply, _ = await self.session.handle((json.dumps(dict(req, id=self.next_id)) + "\n").encode())
        return reply

    async def ok(self, req):
        reply = await self.call(req)
        self.assertNotIn("error", reply)
        return reply

    def item(self, cmd, **more):
        return dict({"from": self.h, "cmd": cmd, "now": 0, "points": "record"}, **more)

    CREATE = {"create": {"machine": "order", "key": 1, "input": {}, "state": "pending"}}
    CREATE_2 = {"create": {"machine": "order", "key": 2, "input": {}, "state": "pending"}}
    CANCEL = {"send": {"machine": "order", "key": 1, "event": "cancel", "payload": {"permanent": False, "canceled_at": 5}}}

    async def cancelled_from(self):
        r = (await self.ok({"op": "steps", "items": [dict(self.item(self.CREATE), keep=True)]}))["results"][0]
        return r["snap"]

    async def test_hello_declares_the_code_and_speaks_1_2(self):
        self.assertEqual(self.hello["protocol"], "spectron-adapter/1.2")
        a = self.hello["adapters"]["cancel-v1"]
        self.assertIn("sites", a["capabilities"])
        self.assertEqual(list(a["code"]), [SERVICE])
        self.assertRegex(a["code"][SERVICE], "^[0-9a-f]{64}$")

    async def test_an_item_that_asks_gets_the_site_of_each_call(self):
        h = await self.cancelled_from()
        r = (await self.ok({"op": "steps", "items": [dict(self.item(self.CANCEL), **{"from": h, "sites": True})]}))["results"][0]
        update = [c for c in r["calls"] if c["label"] == "OrderRepository.update"][0]
        self.assertEqual(update["site"], {"file": SERVICE, "line": line_of("self.repository.update(order.id, CANCELING)"), "function": "_persist"})
        find = r["calls"][0]
        self.assertEqual(find["label"], "OrderRepository.findById")
        self.assertEqual(find["site"]["line"], line_of("self.repository.findById(order_id)"))

    async def test_an_item_that_does_not_ask_gets_no_site(self):
        h = await self.cancelled_from()
        r = (await self.ok({"op": "steps", "items": [dict(self.item(self.CANCEL), **{"from": h})]}))["results"][0]
        self.assertTrue(all("site" not in c for c in r["calls"]))

    async def test_a_resumed_run_names_the_sites_of_the_calls_after_the_park(self):
        h = await self.cancelled_from()
        await self.ok({"op": "start", "run": 1, "from": h, "cmd": self.CANCEL, "now": 0, "park": 1, "hangMs": 500})
        r = await self.ok({"op": "resume", "run": 1, "observeCalls": True, "sites": True})
        calls = r["finished"]["calls"]
        self.assertEqual(calls[0]["label"], "OrderRepository.findById")
        self.assertTrue(all("site" in c for c in calls[1:]))
        self.assertEqual(calls[1]["site"]["file"], SERVICE)

    def covers(self, lines, n):
        return any(a <= n <= b for a, b in lines.get(SERVICE, []))

    async def test_lines_of_an_item_are_the_lines_that_ran_and_only_when_asked(self):
        h = await self.cancelled_from()
        r = (await self.ok({"op": "steps", "items": [dict(self.item(self.CANCEL, points="none"), **{"from": h, "lines": True})]}))["results"][0]
        self.assertEqual(list(r["lines"]), [SERVICE])
        self.assertTrue(self.covers(r["lines"], line_of("self.repository.update(order.id, CANCELING)")))
        for a, b in r["lines"][SERVICE]:
            self.assertLessEqual(a, b)
        # sorted and merged: each range starts after the one before it ended, with a gap
        ends = [b for _, b in r["lines"][SERVICE]]
        starts = [a for a, _ in r["lines"][SERVICE]]
        self.assertTrue(all(s > e + 1 for s, e in zip(starts[1:], ends)))
        again = (await self.ok({"op": "steps", "items": [dict(self.item(self.CANCEL, points="none"), **{"from": h, "lines": True})]}))["results"][0]
        self.assertEqual(again["lines"], r["lines"])
        none = (await self.ok({"op": "steps", "items": [dict(self.item(self.CANCEL, points="none"), **{"from": h})]}))["results"][0]
        self.assertNotIn("lines", none)

    async def test_a_held_run_splits_its_lines_before_the_park_and_after_the_resume(self):
        h = await self.cancelled_from()
        update = line_of("self.repository.update(order.id, CANCELING)")
        # held before its first call (findById): what ran before is the use case's first lines, and the write comes after the resume
        parked = await self.ok({"op": "start", "run": 1, "from": h, "cmd": self.CANCEL, "now": 0, "park": 1, "hangMs": 500, "lines": True})
        self.assertIn("lines", parked["parked"])
        self.assertFalse(self.covers(parked["parked"]["lines"], update))
        b = await self.ok({"op": "steps", "items": [{"from": "current", "cmd": self.CREATE_2, "now": 0, "points": "none", "lines": True}]})
        self.assertIn("lines", b["results"][0])
        r = await self.ok({"op": "resume", "run": 1, "observeCalls": True, "lines": True})
        self.assertTrue(self.covers(r["finished"]["lines"], update))
        self.assertTrue(self.covers(r["finished"]["lines"], line_of("self.repository.findById(order_id)")))

    async def test_lines_that_are_not_asked_for_are_not_traced(self):
        import sys
        h = await self.cancelled_from()
        before = sys.gettrace()
        await self.ok({"op": "steps", "items": [dict(self.item(self.CANCEL, points="none"), **{"from": h, "lines": True})]})
        self.assertEqual(sys.gettrace(), before)

    async def test_a_held_run_given_up_without_ending_leaves_no_trace_installed(self):
        # A is held and B runs beside it: tracing is on twice (A's run and B's item). B's task is given up without
        # ending (it swallows the cancellation, so the disable its own finally would run never runs): the unwind
        # says the task leaked, and the tracing (sys.settrace) is gone and nothing is counted: the session does
        # not end traced
        import sys
        from spectron_adapter import lines as codelines
        h = await self.cancelled_from()
        files = {os.path.abspath(os.path.join(ROOT, SERVICE)): SERVICE}
        codelines.enable(files)
        codelines.enable(files)
        self.assertIsNotNone(sys.gettrace())
        task = asyncio.ensure_future(self._never_ends())
        await asyncio.sleep(0)  # the task starts and waits, as a running item does, before the run is given up
        held = _HeldLike(task)
        leaked = await self.session._unwind(held)
        self.assertTrue(leaked)
        self.assertIsNone(sys.gettrace())
        self.assertEqual(codelines._active, 0)
        # the leftover task is cancelled once more and given up: the test does not end with it running
        task.cancel()
        await asyncio.wait([task], timeout=0.05)

    async def _never_ends(self):
        # the task that does not end when the run is given up: it swallows the cancellation once, as a task stuck
        # in a call that does not take the cancellation does (its own cleanup never runs); the wait after is not
        # guarded, so the test's own cancel ends it and the test does not hang
        try:
            await asyncio.sleep(0.01)
        except asyncio.CancelledError:
            pass
        await asyncio.sleep(5)  # longer than the unwind time (max(hang, 1 s)), so the task is still running when the unwind gives up


class _HeldLike:
    """A held run whose task never ends: the unwind must give up on it and reset the tracing."""

    def __init__(self, task):
        self.task = task
        self.b_task = None
        self.hang = 0.05
        self.tracing = True
        self.holder = None
        self.run = None
        self.number = 1
        self.origin = "current"


E_CREATE = {"create": {"machine": "order", "key": 1, "input": {}, "state": "pending"}}
E_CANCEL = {"send": {"machine": "order", "key": 1, "event": "cancel", "payload": {"permanent": True}}}
E_TRANSIENT = {"send": {"machine": "order", "key": 1, "event": "cancel", "payload": {"permanent": False}}}
E_PENDING = {"rows": {"order/1": {"state": "pending", "fields": {"id": 1}}}, "outbox": []}
E_CANCELED = {"rows": {"order/1": {"state": "canceled", "fields": {"id": 1}}}, "outbox": []}
TEST_IMPORT = "standin_cancel:served"


def scenario(kind, **more):
    """A scenario as the tool sends one: an order in pending, and the difference the report says."""
    s = {"kind": kind, "title": "cancel-v1 against cancel-fixed, rules v1 (flows/cancel/cancel.json), %s" % kind,
         "found": "order/1.state: specification canceled, code canceling", "program": {"path": "flows/cancel/cancel.json", "sha256": "0" * 64},
         "exclude": {}, "steps": [{"cmd": E_CREATE, "variant": "", "now": 0, "reply": "applied", "text": "create order/1 {} in pending"}]}
    s.update(more)
    return s


class TestExport(unittest.TestCase):
    """The op `test` (capability `test`, protocol 1.3) and the text it renders: an exported test, run as the tool writes it and runs it."""

    def setUp(self):
        self.cwd = os.getcwd()
        os.chdir(ROOT)  # the code files are declared by their paths from here, as the adapter's host is run

    def tearDown(self):
        os.chdir(self.cwd)

    def hello(self, **more):
        from standin_cancel import served
        reply, _ = asyncio.run(Session(None, served(), "test 0", **more).handle(b'{"id":1,"op":"hello","protocol":"spectron-adapter/1"}\n'))
        return reply

    @staticmethod
    def run_text(text):
        """Runs a test's text as its file would be run: a fresh namespace, under the runner."""
        ns = {"__name__": "exported"}
        exec(compile(text, "<exported test>", "exec"), ns)
        klass = next(v for v in ns.values() if isinstance(v, type) and issubclass(v, unittest.TestCase))
        return unittest.TextTestRunner(stream=io.StringIO(), verbosity=0).run(unittest.defaultTestLoader.loadTestsFromTestCase(klass))

    def test_hello_declares_test_and_speaks_1_3(self):
        hello = self.hello(test_import=TEST_IMPORT)
        self.assertEqual(hello["protocol"], "spectron-adapter/1.3")
        for name, a in hello["adapters"].items():
            self.assertIn("test", a["capabilities"], name)
        self.assertNotIn("test", self.hello()["adapters"]["cancel-v1"]["capabilities"])  # no registry: the capability is not declared

    def test_a_seq_test_of_a_cancel_the_code_applies_fails_when_it_expects_a_refusal(self):
        def seq(reply):
            return export.render(scenario("seq", steps=[
                {"cmd": E_CREATE, "variant": "", "now": 0, "reply": "applied", "text": "create order/1 {} in pending"},
                {"cmd": E_CANCEL, "variant": "", "now": 0, "reply": reply, "text": "send order/1 cancel {permanent=true}"}], world=E_CANCELED),
                "cancel-fixed", None, TEST_IMPORT)
        wrong = self.run_text(seq("refused")["text"])
        self.assertEqual((len(wrong.errors), len(wrong.failures)), (0, 1))  # cancel-fixed applies the cancel, and the test says it is refused: one failure
        self.assertTrue(self.run_text(seq("applied")["text"]).wasSuccessful())

    def test_a_fault_test_makes_the_call_the_replay_made_to_fail(self):
        text = export.render(scenario("fault", fault={
            "cmd": E_TRANSIENT, "variant": "", "now": 0, "text": "send order/1 cancel {permanent=false}", "how": "lose",
            "label": "OrderRepository.update", "occurrence": 1, "call": 2, "rule": "retryable",
            "spec": {"reply": "applied", "world": E_CANCELED}, "before": E_PENDING}), "cancel-v1", None, TEST_IMPORT)
        self.assertEqual(text["file"], "test_spectron_cancel_v1_fault.py")
        result = self.run_text(text["text"])
        self.assertEqual((len(result.errors), len(result.failures)), (0, 1))  # it runs, and fails: cancel-v1 is the build the difference was found on

    def test_a_kind_no_test_is_exported_of_is_unsupported(self):
        with self.assertRaises(ProtocolError) as caught:
            export.render(scenario("hang"), "cancel-v1", None, TEST_IMPORT)
        self.assertEqual(caught.exception.kind, "unsupported")

    def test_a_line_terminator_in_a_title_a_found_a_label_or_a_step_cannot_leave_a_comment(self):
        evil = "x\r__import__('os').system('true')\u2028y\x0bz\x0c\x85w\nv"
        s = scenario("fault", fault={
            "cmd": E_TRANSIENT, "variant": "", "now": 0, "text": evil, "how": "lose", "label": evil, "occurrence": 1, "call": 2, "rule": "retryable",
            "spec": {"reply": "applied", "world": E_CANCELED}, "before": E_PENDING}, title=evil, found=evil)
        s["steps"][0]["text"] = evil
        text = export.render(s, "cancel-v1", None, TEST_IMPORT)["text"]
        compile(text, "<exported test>", "exec")
        for line in text.splitlines():
            if "import__" in line and not line.lstrip().startswith("t."):  # the label is a string literal too, escaped
                self.assertTrue(line.lstrip().startswith("#"), line)
        for ch in "\r\u2028\x0b\x0c\x85":
            self.assertNotIn(ch, text)  # every value is a literal or a one-line comment: no terminator is left in the source
        self.assertEqual(len([l for l in text.splitlines() if "__import__" in l and l.lstrip().startswith("#")]), 4)  # title, found, the step, the fault: one comment line each

    def test_a_malformed_scenario_is_a_bad_request(self):
        for bad in ({"fault": {"cmd": E_TRANSIENT, "how": "lose", "label": "l", "occurrence": 1, "rule": "retryable", "spec": 5, "before": {}}},
                    {"exclude": 5}, {"program": []}):
            with self.assertRaises(ProtocolError) as caught:
                export.render(scenario("fault", **bad) if "fault" in bad else scenario("seq", world=E_PENDING, **bad), "cancel-v1", None, TEST_IMPORT)
            self.assertEqual(caught.exception.kind, "bad-request", bad)

    def test_two_renders_of_one_scenario_are_the_same_bytes(self):
        first = scenario("seq", world=E_PENDING)
        same = {"kind": first["kind"], "steps": first["steps"], "exclude": first["exclude"], "found": first["found"],
                "program": first["program"], "title": first["title"], "world": first["world"]}
        self.assertEqual(export.render(first, "cancel-v1", None, TEST_IMPORT), export.render(same, "cancel-v1", None, TEST_IMPORT))


class ParentWatch(unittest.TestCase):
    """A Channel watches the pid the tool named in SPECTRON_ADAPTER_PARENT, and ends at once when that is not its parent."""

    def _ends(self, parent_pid):
        import subprocess
        code = "import time; from spectron_adapter.channel import Channel; c = Channel(); c.watch_parent(); time.sleep(30)"
        env = dict(os.environ, SPECTRON_ADAPTER_PARENT=str(parent_pid), PYTHONPATH=os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
        child = subprocess.Popen([sys.executable, "-B", "-c", code], env=env)
        try:
            return child.wait(timeout=10) == 0
        except subprocess.TimeoutExpired:
            return False
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()

    def test_a_dead_parent_ends_it(self):
        import subprocess
        gone = subprocess.Popen([sys.executable, "-c", "pass"])
        gone.wait()
        self.assertTrue(self._ends(gone.pid))

    def test_a_live_pid_that_is_not_its_parent_keeps_it_running_until_it_ends(self):
        import subprocess, time
        # the hint names a sleeper that is not the child's parent (the child runs under `sh -c`, which does not exec it)
        sleeper = subprocess.Popen(["sleep", "30"])
        code = "import time; from spectron_adapter.channel import Channel; c = Channel(); c.watch_parent(); time.sleep(30)"
        env = dict(os.environ, SPECTRON_ADAPTER_PARENT=str(sleeper.pid), PYTHONPATH=os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
        child = subprocess.Popen(["sh", "-c", '"$0" -B -c "$1"; exit $?', sys.executable, code], env=env)
        try:
            time.sleep(1)
            self.assertIsNone(child.poll())
            sleeper.kill()
            sleeper.wait()
            self.assertEqual(child.wait(timeout=10), 0)
        finally:
            for p in (sleeper, child):
                if p.poll() is None:
                    p.kill()
                    p.wait()


if __name__ == "__main__":
    unittest.main()
