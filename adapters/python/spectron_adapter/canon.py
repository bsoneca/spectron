"""The canonical text of a world and its digest (docs/adapter-protocol.md, The digest of a world)."""
from __future__ import annotations

import hashlib


def _order(text):
    # Text is ordered by UTF-16 code units; big-endian UTF-16 bytes compare the same way.
    return text.encode("utf-16-be", "surrogatepass")


def _value(v):
    if v is True:
        return "true"
    if v is False:
        return "false"
    return str(v)


def _fields(fields):
    parts = []
    for name in sorted(fields, key=_order):
        if fields[name] is None:
            continue
        parts.append("%s=%s" % (name, _value(fields[name])))
    return parts


def canonical_text(world):
    lines = []
    for ref in sorted(world["rows"], key=_order):
        row = world["rows"][ref]
        lines.append("\t".join(["R" + ref, row["state"]] + _fields(row["fields"])) + "\n")
    entries = []
    for e in world["outbox"]:
        entries.append("\t".join(["O" + e["ref"], e["effect"]] + _fields(e["payload"])) + "\n")
    entries.sort(key=_order)
    return "".join(lines + entries)


def digest(world):
    return hashlib.sha256(canonical_text(world).encode("utf-8")).hexdigest()
