"""Unit tests of the adapter library: the digest vectors of docs/adapter-protocol.md, the typing of a world, the changes between two worlds and the ports wrapper.

Run: python3 -B -m unittest discover -s adapters/python/tests
"""
import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from spectron_adapter import canon, ports  # noqa: E402
from spectron_adapter.api import ProtocolError  # noqa: E402
from spectron_adapter.host import changes_between, normalize  # noqa: E402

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


class Repo:
    async def find(self, i):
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


if __name__ == "__main__":
    unittest.main()
