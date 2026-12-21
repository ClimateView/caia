"""Write ts/parity/prompts.json: every prompt the ported agent steps hold or
build, as the Python has them. ts/test/prompts.test.ts requires the port's to
be the same, byte for byte. Run from next/:

    PYTHONPATH=src CAIA_KOMMUN=karlstad .venv/bin/python ../ts/parity/prompts.py

"text" holds each constant in full. "sha256" holds what is built from them:
the follow-up block and for_mode for every step and both modes, and the system
prompt each run_* function sends, for every bundled profile and both modes,
with DATA_CONTEXT where a data context goes and without it.

"intake_status" holds intake.intake_status's answer for generated texts made
of the pieces its two line patterns turn on, to hold the port's copies of
those patterns (possessive runs, re.MULTILINE) to the Python's.
"""
from __future__ import annotations

import hashlib
import json
import logging
import random
from pathlib import Path

from caia import kommun
from caia.agents import baslinje_bau, cove_qa, evidens, intake, kalkyl, rapport, uppfoljning
from caia.agents import emap, evidens_split
from caia import kallmarkering
from caia.agents import kalkyl_extract
from caia.mode import MODES

OUT = Path(__file__).parent / "prompts.json"

SYSTEM = "<system>PLATSHÅLLARE</system>"
DATA_CONTEXT = "DATAKONTEXT (platshållare)"
HISTORY = [{"role": "user", "content": "x"}]
UNKNOWN_STEP = "okänt_steg"

TEXT = {
    "agents.uppfoljning.KARNA": uppfoljning.KARNA,
    "agents.uppfoljning.SLUT": uppfoljning.SLUT,
    **{f"agents.uppfoljning.STEG.{step}": text for step, text in uppfoljning.STEG.items()},
    "agents.intake.SYSTEM_PROMPT": intake.SYSTEM_PROMPT,
    "agents.evidens.SYSTEM_PROMPT": evidens.SYSTEM_PROMPT,
    "agents.baslinje_bau.SYSTEM_PROMPT": baslinje_bau.SYSTEM_PROMPT,
    "agents.cove_qa.SYSTEM_PROMPT": cove_qa.SYSTEM_PROMPT,
    "agents.kalkyl.SYSTEM_PROMPT": kalkyl.SYSTEM_PROMPT,
    "agents.rapport._HEAD": rapport._HEAD,
    "agents.rapport._HEADLINE_TARGET_YEAR": rapport._HEADLINE_TARGET_YEAR,
    "agents.rapport._HEADLINE_AVERAGE": rapport._HEADLINE_AVERAGE,
    "agents.rapport._TAIL": rapport._TAIL,
    "agents.rapport._FOLJ_UPP_GOAL": rapport._FOLJ_UPP_GOAL,
    "agents.rapport._FOLJ_UPP_STEP": rapport._FOLJ_UPP_STEP,
    "agents.rapport.SYSTEM_PROMPT": rapport.SYSTEM_PROMPT,
    "agents.rapport.SYSTEM_PROMPT_UPPFOLJNING": rapport.SYSTEM_PROMPT_UPPFOLJNING,
}

# (module, function, extra arguments) for each step's run_* function.
# Without a data context, evidens, baslinje and kalkyl read the profile's own.
RUNS = [
    (intake, "run_intake", {}),
    (evidens, "run_evidens", {"data_context": DATA_CONTEXT}),
    (evidens, "run_evidens", {}),
    (baslinje_bau, "run_baslinje_bau", {"data_context": DATA_CONTEXT}),
    (baslinje_bau, "run_baslinje_bau", {}),
    (cove_qa, "run_cove_qa", {"data_context": DATA_CONTEXT}),
    (cove_qa, "run_cove_qa", {}),
    (kalkyl, "run_kalkyl", {"data_context": DATA_CONTEXT}),
    (kalkyl, "run_kalkyl", {}),
    (rapport, "run_rapport", {}),
    (emap, "run_emap", {}),
    (kalkyl_extract, "run_kalkyl_extract", {}),
]

TEXT.update({
    "agents.kalkyl_extract._HEAD": kalkyl_extract._HEAD,
    "agents.kalkyl_extract._FLOOR": kalkyl_extract._FLOOR,
    "agents.kalkyl_extract._BASE": kalkyl_extract._BASE,
    "agents.kalkyl_extract._FACTORS": kalkyl_extract._FACTORS,
    "agents.kalkyl_extract._LIFETIME": kalkyl_extract._LIFETIME,
    "agents.kalkyl_extract._TAIL": kalkyl_extract._TAIL,
    "agents.kalkyl_extract.SYSTEM_PROMPT": kalkyl_extract.SYSTEM_PROMPT,
    "agents.kalkyl_extract.SYSTEM_PROMPT_UPPFOLJNING": kalkyl_extract.SYSTEM_PROMPT_UPPFOLJNING,
    "agents.kalkyl_extract.EXTRACT_TURN": kalkyl_extract.EXTRACT_TURN,
    "kallmarkering.SAKNAS": kallmarkering.SAKNAS,
    "kallmarkering.KONTROLL_FEL": kallmarkering.KONTROLL_FEL,
    **{f"kallmarkering.JAMFORT.{k}": v for k, v in kallmarkering.JAMFORT.items()},
})

TEXT.update({
    "agents.emap.SYSTEM_PROMPT": emap.SYSTEM_PROMPT,
    "agents.evidens_split.MARK_SCOPE": evidens_split.MARK_SCOPE,
    "agents.evidens_split.MARK_DRIVERS": evidens_split.MARK_DRIVERS,
    "agents.evidens_split.MARK_CORRECTIONS": evidens_split.MARK_CORRECTIONS,
    "agents.evidens_split.DRIVER_SECTION_HEADING": evidens_split.DRIVER_SECTION_HEADING,
    "agents.evidens_split.SKIPPED_NOTE": evidens_split.SKIPPED_NOTE,
})

# The split evidens step's part and merge calls. The model's "x" is no part
# and no merge, so each run raises EvidensSplitError once the call is made.
SPLIT_DRIVERS = [evidens_split.Driver(1, "Bensin i lövblåsar"), evidens_split.Driver(3, "El </delsteg> laddning")]
SPLIT_PARTS = [evidens_split.Part(d, f"Drivare {d.number}: {d.name}\n  Mekanism: x", "<localData> noter", "rå")
               for d in SPLIT_DRIVERS]
SPLIT_RUNS = [
    ("run_part", (SPLIT_DRIVERS[1], SPLIT_DRIVERS)),
    ("run_merge", (SPLIT_PARTS,)),
]


def split_sent(fn: str, args: tuple, kwargs: dict) -> str:
    seen = []
    original = evidens_split.complete
    evidens_split.complete = lambda step, system, *a, **k: seen.append(system) or "x"
    try:
        getattr(evidens_split, fn)(HISTORY, *args, **kwargs)
    except evidens_split.EvidensSplitError:
        pass
    finally:
        evidens_split.complete = original
    [system] = seen
    return system


def sha(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def sent(module, fn: str, kwargs: dict) -> str:
    """The system prompt run_* hands to complete."""
    seen = []
    original = module.complete
    module.complete = lambda step, system, *a, **k: seen.append(system) or "x"
    try:
        getattr(module, fn)(HISTORY, **kwargs)
    finally:
        module.complete = original
    [system] = seen
    return system


PIECES = ["STATUS:", "KLAR", "STATUS: KLAR", " ", "\t", "\n", "\r", "\r\n", "*", "**", "?",
          "\u2028", "\x85", "\xa0", "\x1c", "\v", "x", "ÅTGÄRDSPROFIL\n*Namn:* a\n",
          "*Omfattning:* 3\n", "*Omfattning:* inga\n"]


def status_cases() -> list:
    logging.getLogger(intake.__name__).disabled = True
    rng = random.Random(91637)
    texts = ["".join(rng.choice(PIECES) for _ in range(rng.randint(1, 10))) for _ in range(1200)]
    return [[t, *intake.intake_status(t)] for t in dict.fromkeys(texts)]


def main() -> None:
    hashes = {}
    for step in [*uppfoljning.STEG, UNKNOWN_STEP]:
        hashes[f"agents.uppfoljning.block.{step}"] = sha(uppfoljning.block(step))
        for mode in MODES:
            hashes[f"agents.uppfoljning.for_mode.{mode}.{step}"] = sha(
                uppfoljning.for_mode(SYSTEM, step, mode))
    previous = kommun.active()
    try:
        for slug in ("karlstad", "exempel"):
            kommun.set_active(kommun.bundled(slug))
            for module, fn, kwargs in RUNS:
                data = ".data" if kwargs else ""
                for mode in MODES:
                    key = f"agents.{module.__name__.rsplit('.', 1)[1]}.{fn}{data}.{slug}.{mode}"
                    hashes[key] = sha(sent(module, fn, {**kwargs, "mode": mode}))
            for fn, args in SPLIT_RUNS:
                for data, kwargs in ((".data", {"data_context": DATA_CONTEXT}), ("", {})):
                    for mode in MODES:
                        key = f"agents.evidens_split.{fn}{data}.{slug}.{mode}"
                        hashes[key] = sha(split_sent(fn, args, {**kwargs, "mode": mode}))
    finally:
        kommun.set_active(previous)
    out = {"system": SYSTEM, "data_context": DATA_CONTEXT, "unknown_step": UNKNOWN_STEP,
           "text": TEXT, "sha256": hashes, "intake_status": status_cases()}
    OUT.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
