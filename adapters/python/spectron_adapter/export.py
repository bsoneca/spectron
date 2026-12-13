"""The failing test's text: the scenario the tool sends in a `test` request (#TestScenario, docs/adapter-protocol.md) rendered as a Python test.

The test is the adapter's own text: it drives the code through this library (`spectron_adapter.testing.Exported`) and the registry the adapter serves, so it fails while
the code differs from the specification on the path the tool sends, and passes once it does not. The tool writes it as it comes and never runs it.
Every value is written by `pylit`, so one scenario always gives the same bytes.
"""
from __future__ import annotations

import importlib
import json
import os
import re

from .api import ProtocolError

WORDS = {"seq": "a sequential", "fault": "a fault injection", "inter": "an interleaved"}
FAULTS = {"fail": "fails before it reaches the outside",
          "lose": "loses its answer after it took effect",
          "late": "times out before it takes effect, and lands after the command"}


def bad(message):
    return ProtocolError("bad-request", message)


def pylit(v):
    """A value as Python text, always the same: a string as JSON (so no unicode escape is left to chance), a dict with its keys sorted, a list in order, and the
    booleans as True and False."""
    if isinstance(v, bool):
        return "True" if v else "False"
    if v is None:
        return "None"
    if isinstance(v, int):
        return "%d" % v
    if isinstance(v, str):
        return json.dumps(v, ensure_ascii=True)
    if isinstance(v, (list, tuple)):
        return "[%s]" % ", ".join(pylit(x) for x in v)
    if isinstance(v, dict):
        return "{%s}" % ", ".join("%s: %s" % (pylit(k), pylit(v[k])) for k in sorted(v))
    raise ProtocolError("internal", "the scenario holds %r, which is not a value a test can hold" % (v,))


_LINE_END = re.compile(r"\s*[\r\n\u2028\u2029\x0b\x0c\x85]\s*")


def _oneline(text):
    """A string of the scenario on one comment line: every line terminator (\\r, \\n, U+2028, U+2029, \\x0b, \\x0c, U+0085 end a line comment) becomes one space."""
    return _LINE_END.sub(" ", str(text))


def _slug(adapter, mutant):
    return re.sub("[^a-z0-9]+", "_", (adapter + ("~" + mutant if mutant else "")).lower()).strip("_")


def _camel(slug):
    return "".join(p[:1].upper() + p[1:] for p in slug.split("_") if p)


def _registry(test_import):
    """The `module:function` a test imports, and the PYTHONPATH of the directory that holds its top package, relative to the working directory."""
    name, _, function = str(test_import).partition(":")
    if not name or not function:
        raise ProtocolError("internal", "test_import %r is a module:function" % (test_import,))
    module = importlib.import_module(name)
    file = getattr(module, "__file__", None)
    if file:
        root = os.path.dirname(os.path.abspath(file))
        # the directory above the top package: one level up per dotted component of the module's name, and one more for a package's __init__.py
        for _ in range(name.count(".") + (1 if os.path.splitext(os.path.basename(file))[0] == "__init__" else 0)):
            root = os.path.dirname(root)
        path = os.path.relpath(root)
    else:
        path = os.curdir
    return name, function, path.replace(os.sep, "/")


def _check(scenario):
    """Enough of the scenario to render it: a key that is not there is a bad request, not a test of nothing."""
    if not isinstance(scenario, dict):
        raise bad("a scenario is an object")
    kind = scenario.get("kind")
    if kind not in WORDS:
        raise ProtocolError("unsupported", "this generator exports no test of that kind")
    for name in ("kind", "title", "found", "program", "exclude", "steps"):
        if name not in scenario:
            raise bad("the scenario has no %s" % name)
    if not isinstance(scenario["steps"], list) or not all(isinstance(s, dict) and isinstance(s.get("cmd"), dict) for s in scenario["steps"]):
        raise bad("the scenario's steps are commands, each with its instant and the reply of the specification")
    if not isinstance(scenario["program"], dict):
        raise bad("the scenario's program is a path and a sha-256")
    if kind == "seq" and not isinstance(scenario.get("world"), dict):
        raise bad("a sequential scenario holds the specification's world after its last step")
    if not isinstance(scenario["exclude"], dict):
        raise bad("the scenario's exclude is an object")
    if kind == "fault":
        f = scenario.get("fault")
        if not _has(f, ("cmd", "how", "label", "occurrence", "rule", "spec", "before")) or not isinstance(f["cmd"], dict) or not isinstance(f["spec"], dict) or not isinstance(f["before"], dict):
            raise bad("a fault scenario holds the fault: its command, how the call was made to fail, the label and its occurrence, the rule, and the worlds")
    if kind == "inter":
        p = scenario.get("pair")
        if (not _has(p, ("a", "b", "park", "label", "causal", "hangMs", "outcomes")) or not isinstance(p["outcomes"], list)
                or not all(_has(p[x], ("cmd",)) and isinstance(p[x]["cmd"], dict) for x in ("a", "b"))
                or not all(isinstance(o, dict) for o in p["outcomes"])):
            raise bad("an interleaved scenario holds the pair: its two sides, the call A is held before, and the outcomes")


def _has(value, names):
    return isinstance(value, dict) and all(n in value for n in names)


def _head(scenario, module, adapter, path, file, extra):
    """The comment a test opens with: what was found, what the test does, and how it is run."""
    kind = scenario["kind"]
    module, adapter, path, file = _oneline(module), _oneline(adapter), _oneline(path), _oneline(file)
    out = ["# A failing test exported by spectron (spectron replay --test) from %s difference:" % WORDS[kind],
           "#   %s; program sha256 %s" % (_oneline(scenario["title"]), _oneline(scenario["program"].get("sha256", "")))]
    found = _oneline(scenario.get("found", ""))
    if found:
        out.append("#   found: %s" % found)
    out.append("# It fails while the code differs from the specification on this path, and passes once it does not.")
    out.append("# It drives the code through its adapter (%s), as the replay did%s." % (module, extra))
    out.append("# Run, from the directory the adapter runs in:  PYTHONPATH=%s python3 -B %s" % (path, file))
    out.append('# SPECTRON_TEST_ADAPTERS="%s=<another build>" runs it on another build of the code: the bare adapter name, whole (the build drops the mutant).' % adapter)
    return out


def _steps(scenario):
    """The path, each command as a step of the test: what the specification answered it with is what the test expects."""
    out = []
    for i, s in enumerate(scenario["steps"], 1):
        out.append("        # %d. %s" % (i, _oneline(s.get("text", ""))))
        out.append("        t.step(%s, now=%s, variant=%s, reply=%s)" % (
            pylit(s["cmd"]), pylit(s.get("now", 0)), pylit(s.get("variant", "")), pylit(s.get("reply", "applied"))))
    return out


def _seq(scenario):
    return _steps(scenario) + ["        t.world(%s)" % pylit(scenario["world"])]


def _fault(scenario):
    f = scenario["fault"]
    if f.get("how") not in FAULTS:
        raise ProtocolError("unsupported", "this generator exports no test of that kind of fault")
    out = _steps(scenario)
    out.append("        # %s: its %s call %s." % (_oneline(f.get("text", "")), _oneline(f["label"]), FAULTS[f["how"]]))
    out.append("        t.fault(%s, now=%s, variant=%s, how=%s, label=%s, occurrence=%s, rule=%s," % (
        pylit(f["cmd"]), pylit(f.get("now", 0)), pylit(f.get("variant", "")), pylit(f["how"]), pylit(f["label"]), pylit(f["occurrence"]), pylit(f["rule"])))
    out.append("               spec_reply=%s, spec_world=%s, before=%s)" % (
        pylit(f["spec"].get("reply", "applied")), pylit(f["spec"].get("world", {})), pylit(f["before"])))
    return out


def _inter(scenario):
    p = scenario["pair"]
    out = _steps(scenario)
    out.append("        # A: %s" % _oneline(p["a"].get("text", "")))
    out.append("        # B: %s" % _oneline(p["b"].get("text", "")))
    out.append("        # A is held before its outside call %s (%s when exported), B runs, then A resumes." % (_oneline(p["park"]), _oneline(p["label"])))
    out.append("        t.pair(a=%s, a_variant=%s, a_may_abort=%s, b=%s, b_variant=%s, b_may_abort=%s, now=%s, park=%s, causal=%s, hang_ms=%s," % (
        pylit(p["a"]["cmd"]), pylit(p["a"].get("variant", "")), pylit(p["a"].get("mayAbort", False)),
        pylit(p["b"]["cmd"]), pylit(p["b"].get("variant", "")), pylit(p["b"].get("mayAbort", False)),
        pylit(p.get("now", 0)), pylit(p["park"]), pylit(p.get("causal", False)), pylit(p.get("hangMs", 2000))))
    outcomes = ", ".join("(%s, %s, %s, %s)" % (pylit(o.get("name", "")), pylit(o.get("a", "")), pylit(o.get("b", "")), pylit(o.get("world", {})))
                         for o in p["outcomes"])
    out.append("               outcomes=[%s])" % outcomes)
    return out


KINDS = {"seq": _seq, "fault": _fault, "inter": _inter}
EXTRA = {
    "seq": "",
    "fault": ", and makes one of its outside calls fail where the replay made it fail",
    "inter": ", and holds A before its outside call with the adapter library's own pause",
}


def render(scenario, adapter, mutant, test_import):
    """The test of one scenario, as `{"file", "text"}`: `test_spectron_<slug>_<kind>.py`, one class and one test of it.
    ProtocolError `unsupported` when this generator exports no test of that kind."""
    _check(scenario)
    try:
        return _render(scenario, adapter, mutant, test_import)
    except (KeyError, TypeError, AttributeError, IndexError):
        raise bad("the scenario does not hold what a test of its kind is made of")


def _render(scenario, adapter, mutant, test_import):
    kind = scenario["kind"]
    module, function, path = _registry(test_import)
    slug = _slug(adapter, mutant)
    file = "test_spectron_%s_%s.py" % (slug, kind)
    head = _head(scenario, module, adapter, path, file, EXTRA[kind])
    out = list(head) + ["import unittest", "",
                        "from spectron_adapter.testing import Exported",
                        "from %s import %s" % (module, function), "", ""]
    out.append("class Spectron%s%s(unittest.TestCase):" % (_camel(slug), _camel(kind)))
    out.append("    def test_%s(self):" % kind)
    out.append("        t = Exported(self, %s(), %s, %s, %s)" % (function, pylit(adapter), pylit(mutant), pylit(scenario["exclude"])))
    out.extend(KINDS[kind](scenario))
    out += ["", "", 'if __name__ == "__main__":', "    unittest.main()", ""]
    return {"file": file, "text": "\n".join(out)}