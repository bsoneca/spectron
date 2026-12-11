"""Outside calls: the interception of a code's ports, and the hand-over that holds a command before one.

A port is an object the code under test calls to reach the outside (a repository, a gateway, a queue).
`wrap(port, "Name")` returns an object whose methods report `Name.method` to the command being run, can fail
the k-th call before it reaches the port, and can hold the command before it (asyncio: `async` methods only).
"""
from __future__ import annotations

import asyncio
import contextvars
import inspect

_active = contextvars.ContextVar("spectron_run", default=None)


class PortFailure(Exception):
    """The failure injected into an outside call, raised inside the code's own port, before the call has an effect."""


class Refused(Exception):
    """The code declined the command and changed nothing: the reply `refused`."""


class GaveUp(Exception):
    """The code gave the command up: the reply `aborted`."""


class CannotHold(BaseException):
    """The command was to be held before a call that cannot be held (a synchronous port)."""


class Run:
    """What one command being run needs to know about its outside calls."""

    def __init__(self, world, record=False, observe_calls=False, fail=None, park=None):
        self.world = world  # callable: the committed world, as a normalized observation
        self.record = record
        self.observe_calls = observe_calls
        self.fail = fail
        self.park = park
        self.count = 0
        self.calls = []
        self.injected = None
        self.parked = None  # (label, call, world) once held
        self.parked_future = None
        self.resume_future = None
        self._stopped = False
        if park is not None:
            loop = asyncio.get_running_loop()
            self.parked_future = loop.create_future()
            self.resume_future = loop.create_future()

    def _enter(self, label, pausable):
        self.count += 1
        k = self.count
        if self.record and not self._stopped:
            entry = {"label": label}
            if self.observe_calls:
                entry["observe"] = self.world()
                if not pausable:
                    entry["pausable"] = False
            self.calls.append(entry)
        if self.fail == k:
            self.injected = label
            self._stopped = True
            raise PortFailure("%s failed: injected" % label)
        if self.park == k and not pausable:
            raise CannotHold(label)
        return self.park == k

    def before_sync(self, label):
        self._enter(label, False)

    async def before(self, label):
        if self._enter(label, True):
            self.parked = (label, self.count, self.world())
            self.parked_future.set_result(None)
            await self.resume_future


def current():
    return _active.get()


def activate(run):
    return _active.set(run)


def deactivate(token):
    _active.reset(token)


class _Wrapped:
    def __init__(self, target, name):
        self._target = target
        self._name = name

    def __getattr__(self, attr):
        member = getattr(self._target, attr)
        if attr.startswith("_") or not callable(member):
            return member
        label = "%s.%s" % (self._name, attr)
        if inspect.iscoroutinefunction(member):
            async def call(*args, **kwargs):
                run = _active.get()
                if run is not None:
                    await run.before(label)
                return await member(*args, **kwargs)
        else:
            def call(*args, **kwargs):
                run = _active.get()
                if run is not None:
                    run.before_sync(label)
                return member(*args, **kwargs)
        return call


def wrap(port, name):
    return _Wrapped(port, name)
