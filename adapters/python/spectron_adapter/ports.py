"""Outside calls: the interception of a code's ports, and the hand-over that holds a command before one.

A port is an object the code under test calls to reach the outside (a repository, a gateway, a queue).
`wrap(port, "Name")` returns an object whose methods report `Name.method` to the command being run, can fail
the k-th call before it reaches the port, can make the k-th call whole and then lose its answer, can time the k-th out before it takes effect and make it after the command, and can hold the command before it (asyncio: `async` methods only).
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


class CannotHold(BaseException):
    """The command was to be held before a call that cannot be held (a synchronous port)."""


class Run:
    """What one command being run needs to know about its outside calls."""

    def __init__(self, world, record=False, observe_calls=False, fail=None, park=None, lose=None, late=None, sites=None):
        self.world = world  # callable: the committed world, as a normalized observation
        self.record = record
        self.observe_calls = observe_calls
        self.fail = fail
        self.park = park
        self.lose = lose
        self.late = late
        self.sites = sites  # None: sites are not asked for; else {absolute path: the path the tool is told}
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
        if self.lose == k or self.late == k:
            self._stopped = True  # the calls reported are the first k
        if self.fail == k:
            self.injected = label
            self._stopped = True
            raise PortFailure("%s failed: injected" % label)
        if self.park == k and not pausable:
            raise CannotHold(label)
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
