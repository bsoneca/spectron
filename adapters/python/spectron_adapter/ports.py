"""Outside calls: the interception of a code's ports, and the hand-over that holds a command before one.

A port is an object the code under test calls to reach the outside (a repository, a gateway, a queue).
`wrap(port, "Name")` returns an object whose methods report `Name.method` to the command being run, can fail
the k-th call before it reaches the port, can make the k-th call whole and then lose its answer, can time the k-th out before it takes effect and make it after the command, can hold the k-th (it never answers: the code's own deadline gives it up, or the run is ended), and can hold the command before it (asyncio: `async` methods only).
"""
from __future__ import annotations

import asyncio
import contextvars
import inspect
import os
import sys

_active = contextvars.ContextVar("spectron_run", default=None)


class PortFailure(Exception):
    """The failure injected into an outside call, raised inside the code's own port, before the call has an effect."""


class ResponseLost(TimeoutError):
    """The failure of a call whose answer was lost after it took effect (injected)."""


class Refused(Exception):
    """The code declined the command and changed nothing: the reply `refused`."""


class GaveUp(Exception):
    """The code gave the command up: the reply `aborted`."""


class CallStalled(PortFailure):
    """What a stalled call raises when the run ended it (the code did not wait for it), or when it was waited for the whole bound without being given up."""


class CannotStall(BaseException):
    """The k-th call was to be stalled, and it is a synchronous port: a call that does not yield cannot be held and given up."""


class CannotHold(BaseException):
    """The command was to be held before a call that cannot be held (a synchronous port)."""


class Run:
    """What one command being run needs to know about its outside calls."""

    def __init__(self, world, record=False, observe_calls=False, fail=None, park=None, lose=None, late=None, stall=None, hang=0.0, sites=None):
        self.world = world  # callable: the committed world, as a normalized observation
        self.record = record
        self.observe_calls = observe_calls
        self.fail = fail
        self.park = park
        self.lose = lose
        self.late = late
        self.sites = sites  # None: sites are not asked for; else {absolute path: the path the tool is told}
        self.stall = stall  # the k-th call never answers
        self.hang = hang  # the longest it is held, in seconds
        self.stalled = None  # the label of the call held
        self.ended = None  # how it ended: "cancelled", "abandoned" or "hung"
        self.leaked = False
        self._stall_future = None
        self._stall_task = None
        self.landing = None  # the late call, made by land() after the command
        self.count = 0
        self.calls = []
        self.injected = None
        self.parked = None  # (label, call, world) once held
        self.parked_site = None
        self.parked_future = None
        self.resume_future = None
        self._stopped = False
        if park is not None:
            loop = asyncio.get_running_loop()
            self.parked_future = loop.create_future()
            self.resume_future = loop.create_future()

    def _enter(self, label, pausable, site=None):
        self.count += 1
        k = self.count
        if self.record and not self._stopped:
            entry = {"label": label}
            if site is not None:
                entry["site"] = site
            if self.observe_calls:
                entry["observe"] = self.world()
                if not pausable:
                    entry["pausable"] = False
            self.calls.append(entry)
        if self.lose == k or self.late == k or self.stall == k:
            self._stopped = True  # the calls reported are the first k
        if self.fail == k:
            self.injected = label
            self._stopped = True
            raise PortFailure("%s failed: injected" % label)
        if self.park == k and not pausable:
            raise CannotHold(label)
        if self.stall == k and not pausable:
            raise CannotStall(label)
        return k

    def before_sync(self, label, site=None):
        return self._enter(label, False, site)

    def site_of(self, frame):
        """The place in the code under test a call was made from: the innermost frame, from `frame` outwards, in a file the adapter declared."""
        if not self.sites:
            return None
        while frame is not None:
            name = frame.f_code.co_filename
            rel = self.sites.get(name)
            if rel is None and name not in self.sites:
                rel = self.sites[name] = self.sites.get(os.path.realpath(name))  # a path spelled another way (with `..`): looked up once
            if rel is not None:
                return {"file": rel, "line": frame.f_lineno, "function": frame.f_code.co_name}
            frame = frame.f_back
        return None

    def returned(self, label, k):
        """Told after the k-th call returned (its effect has landed): True when its answer is to be lost."""
        if self.lose == k and self.injected is None:
            self.injected = label
            return True
        return False

    def defers(self, label, k, thunk):
        """Told after the k-th call was reported, with the call itself: True when it is not to be made now (it timed out before it took effect, and `land` makes it)."""
        if self.late == k and self.injected is None:
            self.injected = label
            self.landing = thunk
            return True
        return False

    async def land(self):
        """Makes the late call, after the command ended. A call that fails now is the outside refusing it: nothing landed."""
        thunk, self.landing = self.landing, None
        if thunk is None:
            return
        try:
            r = thunk()
            if inspect.isawaitable(r):
                await r
        except Exception:
            pass

    async def hold(self, label, k):
        """The k-th call never answers. It waits for what ends it: the code's deadline cancelling it (`cancelled`), the run ending it (`abandoned`: the code stopped
        waiting and left it), or the bound passing (`hung`: the code set no deadline within it)."""
        if self.stall != k or self.injected is not None:
            return
        self.injected = label
        self.stalled = label
        self._stall_future = asyncio.get_running_loop().create_future()
        self._stall_task = asyncio.current_task()
        try:
            await asyncio.wait_for(asyncio.shield(self._stall_future), self.hang)
        except asyncio.CancelledError:
            self.ended = "cancelled"
            raise
        except asyncio.TimeoutError:
            self.ended = "hung"
            raise CallStalled("%s never answered: injected, and the bound of %g s passed" % (label, self.hang))
        except CallStalled:
            self.ended = "abandoned"
            raise

    async def end_stall(self):
        """After the command: a call still held is ended (the code stopped waiting for it and did not cancel it), and the task of it is waited for a moment."""
        fut, task = self._stall_future, self._stall_task
        if fut is None:
            return
        if not fut.done():
            fut.set_exception(CallStalled("%s: the run ended while the call was held" % self.stalled))
            fut.exception()  # told: nobody else waits for it
        if task is not None and task is not asyncio.current_task() and not task.done():
            await asyncio.wait([task], timeout=min(max(self.hang, 0.05), 1.0))
            if not task.done():
                self.leaked = True
                task.cancel()
        if self.ended is None:
            self.ended = "abandoned"

    async def before(self, label, site=None):
        k = self._enter(label, True, site)
        if self.park == k:
            self.parked = (label, self.count, self.world())
            self.parked_site = site
            self.parked_future.set_result(None)
            await self.resume_future
        return k


def current():
    return _active.get()


def activate(run):
    return _active.set(run)


def deactivate(token):
    _active.reset(token)


class _Wrapped:
    def __init__(self, target, name, lost=None):
        self._target = target
        self._name = name
        self._lost = lost

    def _answer_lost(self, label):
        if self._lost is None:
            return ResponseLost("%s: the call took effect and its answer was lost: injected" % label)
        return self._lost(label)

    def _timed_out(self, label):
        if self._lost is None:
            return ResponseLost("%s: the call timed out before it took effect, and takes effect after the command: injected" % label)
        return self._lost(label)

    def __getattr__(self, attr):
        member = getattr(self._target, attr)
        if attr.startswith("_") or not callable(member):
            return member
        label = "%s.%s" % (self._name, attr)
        if inspect.iscoroutinefunction(member):
            async def go(site, args, kwargs):
                run = _active.get()
                k = await run.before(label, site) if run is not None else 0
                if run is not None and run.stall == k:
                    await run.hold(label, k)
                if run is not None and run.defers(label, k, lambda: member(*args, **kwargs)):
                    raise self._timed_out(label)
                result = await member(*args, **kwargs)
                if run is not None and run.returned(label, k):
                    raise self._answer_lost(label)
                return result

            def call(*args, **kwargs):
                # the frame that makes the call is the one asking here, not the one that later drives the coroutine
                run = _active.get()
                return go(run.site_of(sys._getframe(1)) if run is not None else None, args, kwargs)
        else:
            def call(*args, **kwargs):
                run = _active.get()
                k = run.before_sync(label, run.site_of(sys._getframe(1))) if run is not None else 0
                if run is not None and run.defers(label, k, lambda: member(*args, **kwargs)):
                    raise self._timed_out(label)
                result = member(*args, **kwargs)
                if run is not None and run.returned(label, k):
                    raise self._answer_lost(label)
                return result
        return call


def wrap(port, name, lost=None):
    """`lost`: what the code sees when a call's answer is lost (`{lose: k}`) or the call times out before it takes effect (`{late: k}`): an exception class, or a function
    from the label to an exception (the port client's own timeout); by default `ResponseLost`, a `TimeoutError`."""
    return _Wrapped(port, name, lost)
