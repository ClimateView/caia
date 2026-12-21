"""Record what the Python functions the TypeScript port copies are called with,
and what they answer, while the Python test suite runs.

The suite's own inputs, about 1 950 tests with hand-checked answers, become the
cases the port must answer the same way (ts/test/parity.test.ts). Load it as a
pytest plugin from next/:

    PYTHONPATH=../ts/parity .venv/bin/python -m pytest -q -p record_calls

It writes ts/parity/cases/<module>.json. A function is listed in ts/parity/targets/ once
its TypeScript copy exists.
"""
from __future__ import annotations

import copy
import dataclasses
import functools
import importlib
import inspect
import json
import math
import sys
from pathlib import Path

# One file per module in ts/parity/targets/, named like its cases file:
# {"functions": [...], "with_kommun": [...]}. A function under with_kommun
# reads the active municipality profile; the port takes the profile as its
# first argument instead, so the recorder passes {"$kommun": slug} there, and
# records only while a bundled profile is active.
TARGET_DIR = Path(__file__).parent / "targets"


def _targets() -> dict[str, tuple[list[str], set[str]]]:
    out = {}
    for path in sorted(TARGET_DIR.glob("*.json")):
        spec = json.loads(path.read_text(encoding="utf-8"))
        kommun = list(spec.get("with_kommun", []))
        out["caia." + path.stem] = (list(spec.get("functions", [])) + kommun, set(kommun))
    return out


OUT = Path(__file__).parent / "cases"
_cases: dict[str, dict[str, dict[str, dict]]] = {}
# Inputs that got two different answers, because a test patched something the
# function calls. Neither answer is kept.
_conflicts: dict[str, dict[str, set[str]]] = {}


def _keep(module: str, name: str, key: str, case: dict) -> None:
    by_key = _cases.setdefault(module, {}).setdefault(name, {})
    if key not in by_key:
        by_key[key] = case
    elif by_key[key] != case:
        _conflicts.setdefault(module, {}).setdefault(name, set()).add(key)


def plain(v):
    """A value as JSON the TypeScript side reads back unchanged. Tuples become
    arrays; a float JSON cannot hold is tagged."""
    if isinstance(v, float) and not math.isfinite(v):
        return {"$float": repr(v)}
    if v is None or isinstance(v, (bool, int, float, str)):
        return v
    if isinstance(v, (list, tuple)):
        return [plain(x) for x in v]
    if isinstance(v, dict):
        return {str(k): plain(x) for k, x in v.items()}
    if dataclasses.is_dataclass(v) and not isinstance(v, type):
        return {f.name: plain(getattr(v, f.name)) for f in dataclasses.fields(v)}
    raise TypeError(f"cannot record a {type(v).__name__}")


def _bundled_slug() -> str | None:
    from caia import kommun
    try:
        k = kommun.active()
    except kommun.KommunProfilError:
        return None
    return k.slug if k.root.resolve().parent == kommun.BUNDLED_DIR.resolve() else None


# (module, attribute, wrapper) for every reference the recorder replaced.
_installed: list[tuple[object, str, object]] = []


def _patched() -> bool:
    """Whether a test has patched a function the port copies. A call made
    meanwhile may give the answer the patch made it give (a callee that
    raises, so a warning goes missing), which is no answer the port must
    give, so nothing is recorded until the patch is undone."""
    return any(getattr(mod, attr, None) is not w for mod, attr, w in _installed)


def _wrap(module: str, name: str, fn, with_kommun: bool = False):
    sig = inspect.signature(fn)

    @functools.wraps(fn)
    def recorded(*args, **kwargs):
        if _patched():
            return fn(*args, **kwargs)
        bound = sig.bind(*args, **kwargs)
        bound.apply_defaults()
        slug = _bundled_slug() if with_kommun else None
        if with_kommun and slug is None:
            return fn(*args, **kwargs)
        try:
            given = plain(copy.deepcopy(list(bound.arguments.values())))
        except TypeError:
            return fn(*args, **kwargs)
        if with_kommun:
            given = [{"$kommun": slug}, *given]
        key = json.dumps(given, ensure_ascii=False, sort_keys=True)
        try:
            result = fn(*args, **kwargs)
        except Exception as e:
            # A test that patches a callee to fail raises from the test, not
            # from CAIA: that is not an answer the port must give.
            tb = e.__traceback__
            while tb is not None and tb.tb_next is not None:
                tb = tb.tb_next
            if tb is not None and "/src/caia/" in tb.tb_frame.f_code.co_filename:
                _keep(module, name, key, {"args": given, "raises": type(e).__name__, "message": str(e)})
            raise
        try:
            _keep(module, name, key, {"args": given, "result": plain(result)})
        except TypeError:
            pass
        return result

    return recorded


def pytest_configure(config):
    wrapped = {}
    for module, (names, with_kommun) in _targets().items():
        mod = importlib.import_module(module)
        for name in names:
            fn = getattr(mod, name)
            wrapped[id(fn)] = (fn, _wrap(module, name, fn, name in with_kommun))
    # Modules that imported a function by name hold their own reference to it.
    for mod in list(sys.modules.values()):
        if not (getattr(mod, "__name__", "") or "").startswith("caia"):
            continue
        for attr, value in list(vars(mod).items()):
            hit = wrapped.get(id(value))
            if hit and hit[0] is value:
                setattr(mod, attr, hit[1])
                _installed.append((mod, attr, hit[1]))


def pytest_unconfigure(config):
    OUT.mkdir(exist_ok=True)
    for module, functions in _cases.items():
        dropped = _conflicts.get(module, {})
        cases = {name: [c for k, c in by_key.items() if k not in dropped.get(name, ())]
                 for name, by_key in sorted(functions.items())}
        text = json.dumps(cases, ensure_ascii=False, indent=1, sort_keys=False)
        (OUT / f"{module.removeprefix('caia.')}.json").write_text(text + "\n", encoding="utf-8")
