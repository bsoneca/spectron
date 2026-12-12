"""The channel: JSON lines on named pipes or on stdio, and the watch on the parent process."""
from __future__ import annotations

import json
import os
import sys
import threading
import time

REQUESTS = "SPECTRON_ADAPTER_REQUESTS"
REPLIES = "SPECTRON_ADAPTER_REPLIES"


def _die(code=0):
    # os._exit: nothing the code under test left running may delay the end.
    os._exit(code)


class Channel:
    def __init__(self):
        self._parent = os.getppid()
        # the tool's own process id, when it handed it over (SPECTRON_TOOL_PID): a tool that was killed before this line ran left a parent that is already not it
        self._tool = int(os.environ.get("SPECTRON_TOOL_PID", "0") or 0)
        self._in = None
        self._out = None
        self.mode = None

    def open(self):
        """Open the pipes the tool named, else stdio. Call it after watch_parent: a named pipe's open blocks until the other end is opened."""
        requests = os.environ.get(REQUESTS)
        replies = os.environ.get(REPLIES)
        if requests and replies:
            self.mode = "pipes"
            self._in = open(requests, "rb")
            self._out = os.open(replies, os.O_WRONLY)
        else:
            self.mode = "stdio"
            self._in = sys.stdin.buffer
            # The protocol keeps the original stdout; anything the code prints goes to stderr.
            self._out = os.dup(1)
            os.dup2(2, 1)
            sys.stdout = sys.stderr

    def watch_parent(self):
        """Exit when the parent process ends, even while the code under test is running or hung."""
        parent, tool = self._parent, self._tool

        def gone():
            if os.getppid() != parent:
                return True
            if tool > 0:
                try:
                    os.kill(tool, 0)
                except ProcessLookupError:
                    return True
                except OSError:
                    pass
            return False

        def watch():
            while True:
                if gone():
                    _die(0)
                time.sleep(0.1)

        threading.Thread(target=watch, name="parent-watch", daemon=True).start()

    def start_reader(self, loop, queue):
        """Read lines on a thread, so that a long line or a busy loop never stops the reading."""

        def read():
            while True:
                try:
                    line = self._in.readline()
                except (OSError, ValueError):
                    line = b""
                if not line:
                    loop.call_soon_threadsafe(queue.put_nowait, None)
                    return
                loop.call_soon_threadsafe(queue.put_nowait, line)

        threading.Thread(target=read, name="reader", daemon=True).start()

    def send(self, message):
        data = (json.dumps(message, separators=(",", ":"), ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")
        view = memoryview(data)
        try:
            while view:
                n = os.write(self._out, view)
                view = view[n:]
        except OSError:
            _die(0)

    def close(self):
        _die(0)
