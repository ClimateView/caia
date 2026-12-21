"""Record the classmethods of caia.calc.schema that record_calls.py cannot
reach (CalcModel.from_dict, Driver.from_dict, Triple.of, Kalla.of) while the
Python test suite runs, for ts/test/calc.schema.test.ts. From next/:

    PYTHONPATH=../ts/parity .venv/bin/python -m pytest -q -p record_schema_classmethods

It writes ts/test/fixtures/calc.schema.json. JSON keeps no difference between
0 and 0.0, and the port reads a whole number as an int, so a case whose answer
changes when its whole floats are ints ("a0=0.0" in a message) is left out.
"""
from __future__ import annotations

import copy
import json
from pathlib import Path

from record_calls import plain

OUT = Path(__file__).parent.parent / "test" / "fixtures" / "calc.schema.json"
_cases: dict[str, dict[str, dict | None]] = {}
_originals: dict[str, tuple[type, str, object]] = {}


def _answer(fn, args) -> dict:
    try:
        return {"result": plain(fn(*args))}
    except Exception as e:  # noqa: BLE001
        return {"raises": type(e).__name__, "message": str(e)}


def _ints(v):
    if isinstance(v, dict) and set(v) == {"$float"}:
        return float(v["$float"])
    if isinstance(v, float) and v.is_integer():
        return int(v)
    if isinstance(v, list):
        return [_ints(x) for x in v]
    if isinstance(v, dict):
        return {k: _ints(x) for k, x in v.items()}
    return v


def _wrap(cls, attr: str, label: str) -> None:
    orig = getattr(cls, attr).__func__
    _originals[label] = (cls, attr, cls.__dict__[attr])

    def recorded(klass, *args, **kwargs):
        try:
            given = plain(copy.deepcopy([*args, *kwargs.values()]))
        except TypeError:
            return orig(klass, *args, **kwargs)
        key = json.dumps(given, ensure_ascii=False, sort_keys=True)
        try:
            result = orig(klass, *args, **kwargs)
        except Exception as e:
            tb = e.__traceback__
            while tb is not None and tb.tb_next is not None:
                tb = tb.tb_next
            if tb is not None and "/src/caia/" in tb.tb_frame.f_code.co_filename:
                _keep(label, key, {"args": given, "raises": type(e).__name__, "message": str(e)})
            raise
        try:
            _keep(label, key, {"args": given, "result": plain(result)})
        except TypeError:
            pass
        return result

    setattr(cls, attr, classmethod(recorded))


def _keep(label: str, key: str, case: dict) -> None:
    by_key = _cases.setdefault(label, {})
    if key not in by_key:
        by_key[key] = case
    elif by_key[key] != case:
        by_key[key] = None  # two answers to one input: a test patched a callee


def pytest_configure(config):
    from caia.calc import schema
    _wrap(schema.CalcModel, "from_dict", "calcModelFromDict")
    _wrap(schema.Driver, "from_dict", "driverFromDict")
    _wrap(schema.Triple, "of", "tripleOf")
    _wrap(schema.Kalla, "of", "kallaOf")


def pytest_unconfigure(config):
    for cls, attr, original in _originals.values():
        setattr(cls, attr, original)
    out = {}
    for label, by_key in sorted(_cases.items()):
        cls, attr, _ = _originals[label]
        fn = getattr(cls, attr)
        keep = []
        for case in by_key.values():
            if case is None:
                continue
            want = {k: case[k] for k in ("result", "raises", "message") if k in case}
            if json.dumps(_answer(fn, _ints(case["args"])), sort_keys=True) == json.dumps(want, sort_keys=True):
                keep.append(case)
        out[label] = keep
    OUT.parent.mkdir(exist_ok=True)
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
