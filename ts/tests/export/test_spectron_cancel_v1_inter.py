# A failing test exported by spectron (spectron replay --test) from an interleaved difference:
#   cancel-v1 against cancel, rules v1 (flows/cancel/cancel.json), interleaved; program sha256 a9a1b286de0cd15e130707d130783a65dc4ac75fe15b168aa6794a1a59df5eaf
#   found: order/1.state: specification canceled, code canceling
# It fails while the code differs from the specification on this path, and passes once it does not.
# It drives the code through its adapter (standin_cancel), as the replay did, and holds A before its outside call with the adapter library's own pause.
# Run, from the directory the adapter runs in:  PYTHONPATH=adapters/python python3 -B test_spectron_cancel_v1_inter.py
# SPECTRON_TEST_ADAPTERS="cancel-v1=<another build>" runs it on another build of the code: the bare adapter name, whole (the build drops the mutant).
import unittest

from spectron_adapter.testing import Exported
from standin_cancel import served


class SpectronCancelV1Inter(unittest.TestCase):
    def test_inter(self):
        t = Exported(self, served(), "cancel-v1", None, {})
        # 1. create order/1 {} in pending
        t.step({"create": {"input": {}, "key": 1, "machine": "order", "state": "pending"}}, now=0, variant="", reply="applied")
        # A: send order/1 cancel {permanent=false}
        # B: send order/1 cancel {permanent=true}
        # A is held before its outside call 2 (OrderRepository.update when exported), B runs, then A resumes.
        t.pair(a={"send": {"event": "cancel", "key": 1, "machine": "order", "payload": {"permanent": False}}}, a_variant="", a_may_abort=False, b={"send": {"event": "cancel", "key": 1, "machine": "order", "payload": {"permanent": True}}}, b_variant="", b_may_abort=False, now=0, park=2, causal=False, hang_ms=2000,
               outcomes=[("A;B", "applied", "applied", {"outbox": [], "rows": {"order/1": {"fields": {"id": 1}, "state": "canceled"}}}), ("B;A", "refused", "applied", {"outbox": [], "rows": {"order/1": {"fields": {"id": 1}, "state": "canceled"}}})])


if __name__ == "__main__":
    unittest.main()
