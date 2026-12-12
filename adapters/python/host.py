"""The adapter host of the Python stand-ins: `python3 -B adapters/python/host.py` speaks spectron-adapter/1.

The tool starts it (`spectron replay ... --adapter-cmd "python3 -B adapters/python/host.py"`); it reads requests from the
pipes named in its environment, or from stdin, and ends when the tool does.
"""
import glob
import os
import sys

if sys.version_info < (3, 9):
    sys.exit("spectron's Python adapter needs Python 3.9 or newer; this is %s" % sys.version.split()[0])

here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, here)

from spectron_adapter import serve, sources_of  # noqa: E402
from standin_cancel import served  # noqa: E402

if __name__ == "__main__":
    files = sorted(glob.glob(os.path.join(here, "host.py")) + glob.glob(os.path.join(here, "spectron_adapter", "*.py"))
                   + glob.glob(os.path.join(here, "standin_cancel", "*.py")))
    serve(served(), "spectron-python-adapter 1.0", sources=sources_of(here, files), test_import="standin_cancel:served")
