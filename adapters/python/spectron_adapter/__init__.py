"""A library for adapters of `spectron-adapter/1` (docs/adapter-protocol.md), standard library only."""
from .api import Adapter, ProtocolError, Served
from .canon import canonical_text, digest
from .host import serve, sources_of
from .ports import GaveUp, PortFailure, Refused, wrap

__all__ = ["Adapter", "ProtocolError", "Served", "canonical_text", "digest", "serve", "sources_of",
           "GaveUp", "PortFailure", "Refused", "wrap"]
