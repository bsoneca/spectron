"""Which lines of the code under test ran: the answer to `lines: true` (capability `lines`), with `sys.settrace` and nothing else.

A run is traced from the moment it starts to the moment it ends. What is recorded goes to the *holder* the task that runs the command carries in a context variable: the holder is set
before `asyncio.ensure_future`, so the task's context has it, and a coroutine that resumes after an `await` goes on writing to the same holder. A held run is split in segments by
swapping the set the holder writes to (`cut`): the lines up to the park, the lines after the resume. Only files the adapter declared as its code are followed.
"""
from __future__ import annotations

import contextvars
import inspect
import sys

_current = contextvars.ContextVar("spectron_lines", default=None)
_files = {}     # absolute path of a declared file -> the path the tool is told
_prev = None    # the trace function that was installed before ours
_active = 0     # how many runs are traced now (a held run stays traced across requests)
_followed = {}  # code object -> the path the tool is told, or None: decided once


class Holder:
    """Where the lines of one command (or of a part of it) are written: {path: set of line numbers}."""

    def __init__(self):
        self.seen = {}

    def cut(self):
        """Ends a segment: the lines so far, and a fresh set for the next."""
        seen, self.seen = self.seen, {}
        return seen

    def add(self, path, line):
        self.seen.setdefault(path, set()).add(line)


def _rel(code):
    try:
        return _followed[code]
    except KeyError:
        rel = _files.get(code.co_filename)
        if rel is None:
            import os
            rel = _files.get(os.path.realpath(code.co_filename))
        _followed[code] = rel
        return rel


def _global(frame, event, arg):
    holder = _current.get()
    if holder is None:
        return None
    rel = _rel(frame.f_code)
    if rel is None:
        return None
    code = frame.f_code
    # a coroutine resumed after an await goes on in the middle of a line, which gives no line event: its resumption is the line it went on from
    if event == "call" and frame.f_lineno != code.co_firstlineno and code.co_flags & (inspect.CO_COROUTINE | inspect.CO_GENERATOR | inspect.CO_ASYNC_GENERATOR):
        holder.add(rel, frame.f_lineno)
    return _local


def _local(frame, event, arg):
    if event == "line":
        holder = _current.get()
        if holder is not None:
            rel = _rel(frame.f_code)
            if rel is not None:
                holder.add(rel, frame.f_lineno)
    return _local


def enable(files):
    """Starts tracing the declared files `files` ({absolute path: told path}); counted, so that a held run and a request beside it can both be traced."""
    global _active, _prev
    if _active == 0:
        _files.clear()
        _files.update(files)
        _followed.clear()
        _prev = sys.gettrace()
        sys.settrace(_global)
    _active += 1


def disable():
    global _active
    if _active == 0:
        return
    _active -= 1
    if _active == 0:
        sys.settrace(_prev)


def reset():
    """Stops tracing whatever is counted: the session ends."""
    global _active
    if _active:
        _active = 1
        disable()


def use(holder):
    """The holder the code that runs from now (in this context) writes to; returns the token for `release`."""
    return _current.set(holder)


def release(token):
    _current.reset(token)


def ranges(seen):
    """{path: set of lines} as the protocol writes it: files sorted, ranges inclusive, sorted and merged."""
    out = {}
    for path in sorted(seen):
        rs = []
        for n in sorted(seen[path]):
            if rs and n == rs[-1][1] + 1:
                rs[-1][1] = n
            else:
                rs.append([n, n])
        out[path] = rs
    return out
