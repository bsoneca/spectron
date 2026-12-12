"""What an adapter author writes: a class per code under test, and a registry of the names it serves."""
from __future__ import annotations


class ProtocolError(Exception):
    """An error reply: kind is bad-request, unsupported, not-found or internal."""

    def __init__(self, kind, message):
        Exception.__init__(self, message)
        self.kind = kind
        self.message = message


class Adapter:
    """One instance of the code under test, driven through its real entry point.

    World observations are dicts: {"rows": {"m/1": {"state": s, "fields": {name: int|bool|None}}},
    "outbox": [{"ref": r, "effect": e, "payload": {...}}]}. A field that is None is left out by the library.
    """

    def reset(self):
        """Build a fresh instance: no rows, no outbox, the clock at the specification's initial instant (0)."""
        raise NotImplementedError

    def snapshot(self):
        """Any value from which the state can be restored."""
        raise NotImplementedError

    def restore(self, snap):
        raise NotImplementedError

    def set_clock(self, now):
        raise NotImplementedError

    async def run(self, cmd, variant):
        """Give the command to the code. Return None (applied) or a reply dict; raise Refused or GaveUp for those
        replies; any other exception is the reply `crashed`. The code's ports are reached through `wrap`."""
        raise NotImplementedError

    def world(self):
        """The committed state, as another client of the code would read it."""
        raise NotImplementedError

    def fingerprint(self):
        return ""

    def variants(self, cmd):
        return [""]


class Served:
    """A name the process serves: how to build it (with an optional mutant flag), what it can do."""

    def __init__(self, name, factory, capabilities, mutants=(), code=()):
        self.name = name
        self.factory = factory
        self.capabilities = list(capabilities)
        self.mutants = list(mutants)
        self.code = list(code)  # the files of the code under test (absolute paths): what `sites` and `lines` name
