"""The protocol loop: reads requests, answers them, holds and resumes commands on one asyncio loop."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import sys
import time

from . import export
from . import lines as codelines
from . import ports
from .api import ProtocolError
from .canon import digest
from .channel import Channel
from .ports import CannotHold, CannotStall, GaveUp, PortFailure, Refused, Run

MAX = 2 ** 53 - 1
VERSION = re.compile(r"^spectron-adapter/1(\.[0-9]+)?$")


def bad(message):
    return ProtocolError("bad-request", message)


def is_int(v):
    return isinstance(v, int) and not isinstance(v, bool) and -MAX <= v <= MAX


def is_value(v):
    return isinstance(v, bool) or is_int(v)


def _values(where, mapping):
    if not isinstance(mapping, dict):
        raise bad("%s is not an object" % where)
    for name, v in mapping.items():
        if not is_value(v):
            raise bad("%s.%s is not an integer or a boolean" % (where, name))


def check_cmd(cmd):
    if not isinstance(cmd, dict) or len(cmd) != 1:
        raise bad("a command has one key: create, send, env or advance")
    kind, body = next(iter(cmd.items()))
    if kind == "advance":
        if not is_int(body):
            raise bad("advance is not an integer")
        return
    if kind not in ("create", "send", "env") or not isinstance(body, dict):
        raise bad("unknown command %r" % kind)
    if not isinstance(body.get("machine"), str):
        raise bad("%s.machine is not a string" % kind)
    key = body.get("key")
    if not is_int(key) or not -2 ** 31 <= key < 2 ** 31:
        raise bad("%s.key is not an integer of 32 bits" % kind)
    if kind == "create":
        _values("create.input", body.get("input"))
        if "state" in body and not isinstance(body["state"], str):
            raise bad("create.state is not a string")
    else:
        if not isinstance(body.get("event"), str):
            raise bad("%s.event is not a string" % kind)
        if kind == "send":
            _values("send.payload", body.get("payload"))


def normalize(world):
    """The world as the protocol writes it: absent fields left out, every value an integer or a boolean."""
    rows = {}
    for ref, row in world["rows"].items():
        fields = {}
        for name, v in row["fields"].items():
            if v is None:
                continue
            if not is_value(v):
                raise ProtocolError("internal", "the world holds %s.%s = %r, not an integer or a boolean" % (ref, name, v))
            fields[name] = v
        rows[ref] = {"state": row["state"], "fields": fields}
    outbox = []
    for e in world["outbox"]:
        payload = {}
        for name, v in e["payload"].items():
            if v is None:
                continue
            if not is_value(v):
                raise ProtocolError("internal", "an outbox payload holds %s = %r, not an integer or a boolean" % (name, v))
            payload[name] = v
        outbox.append({"ref": e["ref"], "effect": e["effect"], "payload": payload})
    return {"rows": rows, "outbox": outbox}


def tagged(v):
    """A value compared with its type: in Python True == 1 and False == 0, and in the protocol a boolean is never an integer."""
    if isinstance(v, bool):
        return ("bool", v)
    if isinstance(v, dict):
        return ("object", tuple(sorted((k, tagged(x)) for k, x in v.items())))
    if isinstance(v, (list, tuple)):
        return ("list", tuple(tagged(x) for x in v))
    return (type(v).__name__, v)


def _entry_key(e):
    return (e["ref"], e["effect"], tagged(e["payload"]))


def changes_between(old, new):
    rows = {ref: row for ref, row in new["rows"].items() if ref not in old["rows"] or tagged(old["rows"][ref]) != tagged(row)}
    removed = sorted(ref for ref in old["rows"] if ref not in new["rows"])

    def difference(a, b):
        left = {}
        for e in b:
            k = _entry_key(e)
            left[k] = left.get(k, 0) + 1
        out = []
        for e in a:
            k = _entry_key(e)
            if left.get(k, 0) > 0:
                left[k] -= 1
            else:
                out.append(e)
        return out

    return {"rows": rows, "removed": removed,
            "outboxAdded": difference(new["outbox"], old["outbox"]),
            "outboxRemoved": difference(old["outbox"], new["outbox"])}


def reply_of_exception(e):
    if isinstance(e, Refused):
        return {"kind": "refused", "why": str(e)}
    if isinstance(e, GaveUp):
        return {"kind": "aborted", "why": str(e)}
    return {"kind": "crashed", "why": "%s: %s" % (type(e).__name__, e)}


class Held:
    def __init__(self, number, origin, run, task, hang, holder=None):
        self.holder = holder  # where the lines A runs are written, when the run is traced
        self.tracing = holder is not None
        self.number = number
        self.origin = origin  # the handle A was started from, or "current"
        self.run = run
        self.task = task
        self.hang = hang
        self.b_task = None


class Session:
    def __init__(self, channel, served, implementation, sources=None, max_items=None, test_import=None):
        self.channel = channel
        self.served = {s.name: s for s in served}
        self.implementation = implementation
        self.sources = sources
        self.max_items = max_items
        self.test_import = test_import  # "module:function": the registry an exported test imports, when this adapter exports tests
        self.code = {}  # name -> {absolute path: (the path told to the tool, sha-256)}
        for name, sv in self.served.items():
            self.code[name] = self._code_of(name, sv)
        self.program = None
        self.hello_done = False
        self.spec = None
        self.inst = None
        self.snaps = {}  # handle -> (state, world or None)
        self.next_snap = 1
        self.current_world = None
        self.held = None
        self.leftovers = []

    @staticmethod
    def _code_of(name, sv):
        """The files of the code under test, as the tool is told of them: paths relative to the working directory. A file outside it is not declared."""
        out = {}
        cwd = os.path.realpath(os.getcwd())
        for path in sv.code:
            real = os.path.realpath(path)
            rel = os.path.relpath(real, cwd)
            if rel.startswith("..") or os.path.isabs(rel):
                sys.stderr.write("spectron adapter %s: the code file %s is outside the working directory %s: code, sites and lines are not declared for it\n" % (name, path, cwd))
                return {}
            with open(real, "rb") as f:
                out[os.path.abspath(path)] = (rel.replace(os.sep, "/"), hashlib.sha256(f.read()).hexdigest())
            out[real] = out[os.path.abspath(path)]
        return out

    def _sites_map(self, item):
        """What a run needs to name a call's place: the files declared, when the item asks and the adapter declares sites."""
        if item.get("sites") is True and "sites" in self.spec.capabilities and self.code.get(self.spec.name):
            return {a: rel for a, (rel, _) in self.code[self.spec.name].items()}
        return None

    def _lines_map(self, req):
        """{absolute path: told path} of the files whose lines are asked for, when the request asks and the adapter declares lines."""
        if req.get("lines") is True and "lines" in self.spec.capabilities and self.code.get(self.spec.name):
            return {a: rel for a, (rel, _) in self.code[self.spec.name].items()}
        return None

    # ---- the loop

    async def loop(self):
        queue = asyncio.Queue()
        self.channel.start_reader(asyncio.get_running_loop(), queue)
        while True:
            line = await queue.get()
            if line is None:
                self.channel.close()
            reply, bye = await self.handle(line)
            if reply is None:
                continue
            self.channel.send(reply)
            if bye:
                self.channel.close()

    async def handle(self, line):
        if not line.strip():
            return None, False  # a blank line is no request, and is not answered
        try:
            req = json.loads(line.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as e:
            return {"id": None, "error": {"kind": "bad-request", "message": "not a JSON line: %s" % e}}, False
        if not isinstance(req, dict) or not is_int(req.get("id")):
            return {"id": None, "error": {"kind": "bad-request", "message": "a request is an object with an integer id"}}, False
        rid = req["id"]
        op = req.get("op")
        try:
            method = getattr(self, "op_" + op, None) if isinstance(op, str) and op.isidentifier() and op != "decide" else None
            if method is None:
                raise ProtocolError("unsupported", "the op %r is not served" % (op,))
            if op != "hello" and not self.hello_done:
                raise bad("%s before hello" % op)
            reply = await method(req)
        except ProtocolError as e:
            return {"id": rid, "error": {"kind": e.kind, "message": e.message}}, False
        except Exception as e:  # the adapter's own failure
            return {"id": rid, "error": {"kind": "internal", "message": "%s: %s" % (type(e).__name__, e)}}, False
        reply["id"] = rid
        return reply, op == "bye"

    # ---- helpers

    def _need_open(self):
        if self.inst is None:
            raise bad("no adapter is open")

    def _world(self):
        return normalize(self.inst.world())

    def _new_handle(self, world):
        h = self.next_snap
        self.next_snap += 1
        self.snaps[h] = (self.inst.snapshot(), world)
        return h

    def _no_held(self, op):
        if self.held is not None:
            raise bad("%s while a run is held" % op)

    async def _execute(self, run, cmd, variant):
        token = ports.activate(run)
        try:
            r = await self.inst.run(cmd, variant)
            return {"kind": "applied"} if r is None else r
        except CannotHold as e:
            raise ProtocolError("internal", "asked to hold a command before %s, a call that cannot be held" % e)
        except CannotStall as e:
            raise ProtocolError("unsupported", "%s: a synchronous call cannot be stalled by this adapter (it does not yield, so the code cannot give it up)" % e)
        except Exception as e:
            return reply_of_exception(e)
        finally:
            ports.deactivate(token)

    def _observe_into(self, res, observe, keep, fingerprint):
        """Put the observation, the fingerprint and the kept handle into a result."""
        base = self.current_world
        world = None
        if observe is not False or keep:
            world = self._world() if observe is not False else None
        if observe == "changes":
            if "changes" not in self.spec.capabilities:
                raise ProtocolError("unsupported", "this adapter does not declare changes")
            if base is None:
                raise bad("changes: there is no world to be relative to")
            res["changes"] = changes_between(base, world)
            res["digest"] = digest(world)
        elif observe is not False:
            res["observe"] = world
        self.current_world = world
        if fingerprint:
            res["fingerprint"] = self.inst.fingerprint()
        if keep:
            res["snap"] = self._new_handle(world)

    def _check_item(self, item, label):
        def fail(m):
            return bad("%s: %s" % (label, m))
        if not isinstance(item, dict):
            raise fail("an item is an object")
        frm = item.get("from")
        if not (frm == "current" or is_int(frm)):
            raise fail("from is a handle or \"current\"")
        try:
            check_cmd(item.get("cmd"))
        except ProtocolError as e:
            raise fail(e.message)
        if not isinstance(item.get("variant", ""), str):
            raise fail("variant is a string")
        now = item.get("now")
        if not is_int(now) or not 0 <= now <= 2 ** 31 - 1:
            raise fail("now is an integer from 0 to 2^31 - 1")
        points = item.get("points", "none")
        if not (points in ("none", "record") or (isinstance(points, dict) and len(points) == 1
                                                  and next(iter(points)) in ("fail", "lose", "late")
                                                  and is_int(next(iter(points.values()))) and next(iter(points.values())) >= 1)
                or (isinstance(points, dict) and set(points) == {"stall", "hangMs"}
                    and is_int(points["stall"]) and points["stall"] >= 1 and is_int(points["hangMs"]) and points["hangMs"] >= 1)):
            raise fail("points is none, record, {fail: k}, {lose: k}, {late: k} or {stall: k, hangMs: t}, k and t from 1")
        observe = item.get("observe")
        if observe not in (None, True, False, "changes"):
            raise fail("observe is false, \"changes\" or absent")
        if points != "none" and "points" not in self.spec.capabilities:
            raise ProtocolError("unsupported", "%s: this adapter does not declare points" % label)
        if isinstance(points, dict) and "fail" in points and "fault" not in self.spec.capabilities:
            raise ProtocolError("unsupported", "%s: this adapter does not declare fault" % label)
        if isinstance(points, dict) and "lose" in points and "lose" not in self.spec.capabilities:
            raise ProtocolError("unsupported", "%s: this adapter does not declare lose" % label)
        if isinstance(points, dict) and "late" in points and "late" not in self.spec.capabilities:
            raise ProtocolError("unsupported", "%s: this adapter does not declare late" % label)
        if isinstance(points, dict) and "stall" in points and "stall" not in self.spec.capabilities:
            raise ProtocolError("unsupported", "%s: this adapter does not declare stall" % label)
        if observe == "changes" and "changes" not in self.spec.capabilities:
            raise ProtocolError("unsupported", "%s: this adapter does not declare changes" % label)
        return frm, item["cmd"], item.get("variant", ""), now, points, False if observe is False else observe

    def _restore(self, frm, label):
        if frm == "current":
            return
        if frm not in self.snaps:
            raise ProtocolError("not-found", "%s: no snapshot %s" % (label, frm))
        state, world = self.snaps[frm]
        self.inst.restore(state)
        self.current_world = world

    async def _item(self, item, label):
        frm, cmd, variant, now, points, observe = self._check_item(item, label)
        self._restore(frm, label)
        self.inst.set_clock(now)
        run = None
        if points != "none":
            run = Run(self._world, record=True, observe_calls=bool(item.get("observeCalls")),
                      fail=points.get("fail") if isinstance(points, dict) else None,
                      lose=points.get("lose") if isinstance(points, dict) else None,
                      late=points.get("late") if isinstance(points, dict) else None,
                      stall=points.get("stall") if isinstance(points, dict) else None,
                      hang=points["hangMs"] / 1000.0 if isinstance(points, dict) and "stall" in points else 0.0,
                      sites=self._sites_map(item))
        files = self._lines_map(item)
        holder = codelines.Holder() if files else None
        if holder is not None:
            codelines.enable(files)
            token = codelines.use(holder)
        try:
            reply = await self._execute(run, cmd, variant)
            if run is not None:
                await run.land()  # a late call is made now: after the command, before anything is observed
                await run.end_stall()  # a stalled call still held is ended now
        finally:
            if holder is not None:
                codelines.release(token)
                codelines.disable()
        res = {"reply": reply}
        if holder is not None:
            res["lines"] = codelines.ranges(holder.cut())
        if run is not None:
            res["calls"] = run.calls
            if run.injected is not None:
                res["injected"] = run.injected
            if run.stalled is not None:
                res["stall"] = run.ended
                if run.leaked:
                    res["leaked"] = True
        self._observe_into(res, observe, bool(item.get("keep")), bool(item.get("fingerprint")))
        return res

    async def _wait(self, tasks, seconds):
        tasks = [t for t in tasks if t is not None]
        if tasks:
            await asyncio.wait(tasks, timeout=seconds)

    @staticmethod
    def _stop_lines(held):
        """The run is over (finished, hung or given up): its tracing ends with it."""
        if held.tracing:
            held.tracing = False
            codelines.disable()

    async def _unwind(self, held):
        """Give up a run: A leaves its call, then B; return True when something could not be ended."""
        self._stop_lines(held)
        tasks = [held.task, held.b_task]
        for t in tasks:
            if t is not None and not t.done():
                t.cancel()
        await self._wait(tasks, max(held.hang, 1.0))  # the unwind time: max(hangMs, 1000 ms), as in the JVM adapter; tasks that ended cost nothing
        leaked = False
        for t in tasks:
            if t is not None and not t.done():
                leaked = True
                self.leftovers.append(t)
        if leaked:
            # a task that did not end may still be traced: the tracing ends with the session, not with the run
            codelines.reset()
        return leaked

    # ---- ops

    async def op_hello(self, req):
        protocol = req.get("protocol")
        if not isinstance(protocol, str) or not VERSION.match(protocol):
            raise bad("this adapter speaks spectron-adapter/1, not %r" % (protocol,))
        self.program = req.get("program")
        self.hello_done = True
        adapters = {}
        declared = False
        for name, s in self.served.items():
            code = {rel: d for rel, d in self.code[name].values()}
            # the capabilities this session can honour: the code's paths for sites and lines, and a registry for the exported test
            caps = [c for c in s.capabilities if (code or c not in ("sites", "lines")) and (self.test_import or c != "test")]
            entry = {"capabilities": caps, "mutants": s.mutants}
            if code:
                entry["code"] = code
                declared = declared or any(c in ("sites", "lines") for c in caps)
            if self.sources:
                entry["sources"] = self.sources
            if self.max_items:
                entry["maxItems"] = self.max_items
            adapters[name] = entry
        protocol = "spectron-adapter/1.2" if declared else "spectron-adapter/1.1"
        if any("test" in a["capabilities"] for a in adapters.values()):
            protocol = "spectron-adapter/1.3"  # an adapter that declares `test` speaks 1.3, whatever else it declares
        reply = {"protocol": protocol, "implementation": self.implementation, "adapters": adapters}
        if self.program is not None:
            reply["program"] = self.program
        return reply

    async def op_open(self, req):
        self._no_held("open")
        name = req.get("adapter")
        s = self.served.get(name) if isinstance(name, str) else None
        if s is None:
            raise ProtocolError("not-found", "no adapter %r; this process serves %s" % (name, ", ".join(sorted(self.served))))
        mutant = req.get("mutant")
        if mutant is not None and mutant not in s.mutants:
            raise ProtocolError("not-found", "adapter %s has no mutant %r" % (name, mutant))
        self.spec = s
        self.inst = s.factory(mutant)
        self.snaps = {}
        self.current_world = None
        return {"ok": True}

    async def op_test(self, req):
        """The text of a test of one difference the tool found, in this adapter's own language and harness."""
        self._no_held("test")
        name = req.get("adapter")
        s = self.served.get(name) if isinstance(name, str) else None
        if s is None:
            raise ProtocolError("not-found", "no adapter %r; this process serves %s" % (name, ", ".join(sorted(self.served))))
        mutant = req.get("mutant")
        if mutant is not None and mutant not in s.mutants:
            raise ProtocolError("not-found", "adapter %s has no mutant %r" % (name, mutant))
        if "test" not in s.capabilities or not self.test_import:
            raise ProtocolError("unsupported", "adapter %s does not declare test" % name)  # as hello declares it: the capability is there with a registry
        return {"test": export.render(req.get("scenario"), name, mutant, self.test_import)}

    async def op_reset(self, req):
        self._need_open()
        self._no_held("reset")
        self.inst.reset()
        self.snaps = {}
        world = self._world()
        self.current_world = world
        h = self._new_handle(world)
        return {"snap": h, "fingerprint": self.inst.fingerprint(), "observe": world}

    async def op_observe(self, req):
        self._need_open()
        world = self._world()
        self.current_world = world
        return {"observe": world}

    async def op_variants(self, req):
        self._need_open()
        if "variants" not in self.spec.capabilities:
            raise ProtocolError("unsupported", "this adapter does not declare variants")
        cmds = req.get("cmds")
        if not isinstance(cmds, list):
            raise bad("cmds is a list")
        for c in cmds:
            check_cmd(c)
        return {"variants": [self.inst.variants(c) for c in cmds]}

    async def op_steps(self, req):
        self._need_open()
        items = req.get("items")
        if not isinstance(items, list):
            raise bad("items is a list")
        release = req.get("release", [])
        if not isinstance(release, list) or not all(is_int(h) for h in release):
            raise bad("release is a list of handles")
        if self.held is not None:
            return await self._steps_while_held(items, release)
        results = []
        for i, item in enumerate(items):
            results.append(await self._item(item, "item %d" % i))
        for h in release:
            self.snaps.pop(h, None)
        return {"results": results}

    async def _steps_while_held(self, items, release):
        held = self.held
        if len(items) != 1 or not isinstance(items[0], dict):
            raise bad("while a run is held a steps is one item")
        item = items[0]
        if item.get("from") != "current" or item.get("points", "none") != "none" or item.get("keep"):
            raise bad("while a run is held the item is from \"current\", points none, without keep")
        if held.origin in release:
            raise bad("the handle %s is the one the held run was started from" % held.origin)
        if held.b_task is not None:
            raise bad("a command is already running beside the held run")
        task = asyncio.ensure_future(self._item(item, "item 0"))
        held.b_task = task
        started = time.monotonic()
        await self._wait([task], held.hang)
        if not task.done():
            return {"blocked": {"afterMs": int((time.monotonic() - started) * 1000)}}
        held.b_task = None
        res = task.result()
        for h in release:
            self.snaps.pop(h, None)
        return {"results": [res]}

    async def op_release(self, req):
        self._need_open()
        snaps = req.get("snaps")
        if not isinstance(snaps, list) or not all(is_int(h) for h in snaps):
            raise bad("snaps is a list of handles")
        if self.held is not None and self.held.origin in snaps:
            raise bad("the handle %s is the one the held run was started from" % self.held.origin)
        for h in snaps:
            self.snaps.pop(h, None)
        return {"ok": True}

    def _held_run(self, req):
        self._need_open()
        number = req.get("run")
        if not is_int(number):
            raise bad("run is an integer")
        if self.held is None or self.held.number != number:
            raise ProtocolError("not-found", "no run %s is held" % number)
        return self.held

    async def op_start(self, req):
        self._need_open()
        if "pause" not in self.spec.capabilities:
            raise ProtocolError("unsupported", "this adapter does not declare pause")
        self._no_held("start")
        number = req.get("run")
        if not is_int(number):
            raise bad("run is an integer")
        frm, cmd, variant, now, _, _ = self._check_item(
            {"from": req.get("from"), "cmd": req.get("cmd"), "variant": req.get("variant", ""), "now": req.get("now")}, "start")
        park = req.get("park")
        if not is_int(park) or park < 1:
            raise bad("park is an integer from 1")
        hang_ms = req.get("hangMs", 2000)
        if not is_int(hang_ms) or hang_ms < 1:
            raise bad("hangMs is an integer from 1")
        hang = hang_ms / 1000.0
        self._restore(frm, "start")
        self.inst.set_clock(now)
        run = Run(self._world, park=park, sites=self._sites_map(req))
        files = self._lines_map(req)
        holder = codelines.Holder() if files else None
        if holder is not None:
            codelines.enable(files)
            token = codelines.use(holder)
        # the task copies the context now: it writes to its own holder whatever the requests that come while it is held do
        task = asyncio.ensure_future(self._execute(run, cmd, variant))
        if holder is not None:
            codelines.release(token)
        started = time.monotonic()
        await asyncio.wait([task, run.parked_future], timeout=hang, return_when=asyncio.FIRST_COMPLETED)
        if run.parked_future.done() and not task.done():
            label, call, world = run.parked
            self.held = Held(number, frm, run, task, hang, holder)
            self.current_world = world
            parked = {"label": label, "call": call}
            if holder is not None:
                parked["lines"] = codelines.ranges(holder.cut())
            return {"run": number, "parked": parked, "observe": world}
        if task.done():
            reply = task.result()
            finished = {"reply": reply, "calls": run.count}
            if holder is not None:
                finished["lines"] = codelines.ranges(holder.cut())
                codelines.disable()
            return {"run": number, "finished": finished}
        held = Held(number, frm, run, task, hang, holder)
        leaked = await self._unwind(held)
        return {"run": number, "hung": {"who": "A", "afterMs": int((time.monotonic() - started) * 1000), "leaked": leaked}}

    async def op_resume(self, req):
        held = self._held_run(req)
        run = held.run
        if "observe" in req and not isinstance(req["observe"], bool):
            raise bad("resume's observe is false or absent: the world after a held run is observed in full")
        observe = False if req.get("observe") is False else None
        if req.get("observeCalls"):
            label, _, parked_world = run.parked
            # the world before the held call: the one B left, or, when B is blocked (it waits for what A holds), the one A was held in
            run.calls = [{"label": label, "observe": parked_world if held.b_task is not None else self._world()}]
            if held.run.parked_site is not None and req.get("sites") is True:
                run.calls[0]["site"] = held.run.parked_site
            run.observe_calls = True
            run.record = True
        run.sites = self._sites_map(req)
        started = time.monotonic()
        run.resume_future.set_result(None)
        await self._wait([held.task], held.hang)
        self.held = None
        if not held.task.done():
            leaked = await self._unwind(held)
            return {"run": held.number, "hung": {"who": "A", "afterMs": int((time.monotonic() - started) * 1000), "leaked": leaked}}
        reply = held.task.result()
        after = codelines.ranges(held.holder.cut()) if held.holder is not None else None
        self._stop_lines(held)
        b = None
        if held.b_task is not None:
            started_b = time.monotonic()
            await self._wait([held.b_task], held.hang)
            if not held.b_task.done():
                leaked = await self._unwind(held)
                return {"run": held.number, "hung": {"who": "B", "afterMs": int((time.monotonic() - started_b) * 1000), "leaked": leaked}}
            done = held.b_task.result()
            b = {"reply": done["reply"]}
            if "lines" in done:
                b["lines"] = done["lines"]
        res = {"reply": reply}
        if after is not None:
            res["lines"] = after
        if req.get("observeCalls"):
            res["calls"] = run.calls
        self._observe_into(res, observe, bool(req.get("keep")), bool(req.get("fingerprint")))
        if b is not None:
            res["b"] = b
        return {"run": held.number, "finished": res}

    async def op_abort(self, req):
        held = self._held_run(req)
        self.held = None
        leaked = await self._unwind(held)
        reply = {"run": held.number, "ok": True}
        if leaked:
            reply["leaked"] = True
        return reply

    async def op_bye(self, req):
        if self.held is not None:
            held = self.held
            self.held = None
            await self._unwind(held)
        # the session ends: whatever is still traced (a task that did not end) is no longer traced
        codelines.reset()
        return {"ok": True}


def sources_of(root, paths):
    """{name: sha-256 of the file} for the files an adapter is made of, names relative to root."""
    out = {}
    for path in paths:
        with open(path, "rb") as f:
            out[os.path.relpath(path, root)] = hashlib.sha256(f.read()).hexdigest()
    return out


def serve(served, implementation, sources=None, max_items=None, test_import=None):
    """Serve the protocol on the channel the tool chose, until `bye` or the end of the tool. Does not return. `test_import` is a "module:function": the registry an
    exported test imports; the adapter declares `test` only with it."""
    # the parent is recorded and watched before the channel is opened: opening a named pipe blocks until the tool opens its end, and a tool that dies before
    # that must not leave the adapter waiting for ever
    channel = Channel()
    channel.watch_parent()
    channel.open()
    session = Session(channel, served, implementation, sources, max_items, test_import)
    try:
        asyncio.run(session.loop())
    finally:
        channel.close()
