"""Write ts/parity/pipeline/<profile>.<mode>.json: one whole analysis driven
through the web endpoints the way the page drives it, with every model call
answered from the recorded fixtures, and every call and answer kept.

ts/test/pipeline.test.ts runs the same analysis through the port's job
(ts/src/job.ts) and requires the same calls, in the same order, with the same
system prompts, turns, limits and mode, and the same answers back: every
step's output, the history, and the finished report.

The script exercises what a person does between the steps: answers an intake
question, comments at the EMAP gate (a new version comes back), comments at
the baslinje gate (only a reply comes back, so the version stands), and
approves each gate. Run from next/:

    PYTHONPATH=src:tests .venv/bin/python ../ts/parity/pipeline.py
"""
from __future__ import annotations

import json
import os
from pathlib import Path

os.environ.setdefault("CAIA_KOMMUN", "karlstad")

from caia import kommun  # noqa: E402
from caia.agents import (  # noqa: E402
    baslinje_bau, cove_qa, emap, evidens, evidens_split, intake, kalkyl,
    kalkyl_extract, rapport,
)
from caia.feedback import REPLY_CLOSE, REPLY_OPEN  # noqa: E402
from caia.mode import MODES  # noqa: E402
from caia.pipeline import BRIDGE, with_kallmarkering  # noqa: E402
from caia.web import app as A  # noqa: E402
from test_evidens_split import merge_text, part_text  # noqa: E402

OUT = Path(__file__).parent / "pipeline"
FIXTURES = Path(__file__).parents[2] / "next" / "tests" / "fixtures"
AGENT_MODULES = (intake, emap, baslinje_bau, evidens, evidens_split, kalkyl,
                 kalkyl_extract, cove_qa, rapport)

MEASURE = "Krav på laddbara tjänstebilar och laddinfrastruktur vid kommunala arbetsplatser."
INTAKE_ANSWER = "Det gäller 120 bilar i kommunkoncernen, målet är 100 % laddbara 2030."
EMAP_COMMENT = "Varför är laddinfrastrukturen en egen drivare?"
BASLINJE_COMMENT = "Är körsträckan per bil rimlig?"
PROFILE = ("ÅTGÄRDSPROFIL\n*Namn:* Laddbara tjänstebilar\n*Sektor:* transport\n"
           "*Omfattning:* 120 bilar\nSTATUS: KLAR")


def fixture(name: str) -> str:
    return (FIXTURES / name).read_text(encoding="utf-8")


def answers() -> dict[str, list[str]]:
    """What the model answers, per call step, in order."""
    emap_text = fixture("emap.md")
    return {
        "intake": [fixture("intake.md"), PROFILE],
        "emap": [emap_text, f"{REPLY_OPEN}Den möjliggör drivare 1.{REPLY_CLOSE}\n\n{emap_text}"],
        "baslinje": [fixture("baslinje.md"), f"{REPLY_OPEN}Ja, den följer flottans data.{REPLY_CLOSE}"],
        "evidens": [fixture("evidens.md")],
        "evidens_merge": [merge_text()],
        "kalkyl_extract": [fixture("kalkyl_extract.json")],
        "kalkyl": [fixture("kalkyl.md")],
        "qa": [fixture("qa.md")],
        "rapport": [fixture("rapport.md")],
    }


def run(profile: str, mode: str) -> dict:
    kommun.set_active(kommun.bundled(profile))
    queue = answers()
    calls: list[dict] = []

    def fake(step, system, messages, max_output, mode=None, timeout_s=None):
        assert not kommun.UNRENDERED.search(system), step
        if step == "evidens_part":
            import re
            m = re.search(r"ansvarar ENBART för:\s*\n\s*Drivare (\d+): (.+)", system)
            answer = part_text(int(m.group(1)), m.group(2).strip())
        else:
            answer = queue[step].pop(0)
        calls.append({"step": step, "system": system, "messages": [dict(t) for t in messages],
                      "max_output": max_output, "mode": mode, "answer": answer})
        return answer

    saved = {mod: mod.complete for mod in AGENT_MODULES}
    for mod in AGENT_MODULES:
        mod.complete = fake
    A.CAIA_DEV_OPEN, A.SUPABASE_URL, A.CAIA_PASSWORD = True, "", ""
    A._rate_hits.clear()
    client = A.app.test_client()

    def post(path: str, history: list[dict], **extra) -> dict:
        r = client.post(path, json={"history": history, "mode": mode, **extra})
        body = r.get_json()
        assert r.status_code == 200, (path, body)
        return body

    history = [{"role": "user", "content": MEASURE}]
    outputs: dict[str, dict] = {}
    try:
        # Intake asks, the person answers, intake finishes; approve.
        body = post("/api/intake", history)
        assert body["status"] == "clarifying", body
        history.append({"role": "assistant", "content": body["message"]})
        history.append({"role": "user", "content": INTAKE_ANSWER})
        body = post("/api/intake", history)
        assert body["status"] == "complete", body
        history.append({"role": "assistant", "content": body["message"]})
        outputs["intake"] = body
        history.append({"role": "user", "content": BRIDGE["intake"]})

        # EMAP, a comment, a new version; approve.
        body = post("/api/emap", history)
        history.append({"role": "assistant", "content": body["output"]})
        history.append({"role": "user", "content": EMAP_COMMENT})
        body = post("/api/emap", history, feedback=True)
        assert body["output"].strip(), body
        history.append({"role": "assistant", "content": body["output"]})
        outputs["emap"] = body
        history.append({"role": "user", "content": BRIDGE["emap"]})

        # Baslinje, a comment, only a reply: the comment comes back out.
        body = post("/api/baslinje", history)
        history.append({"role": "assistant", "content": body["output"]})
        first = body
        history.append({"role": "user", "content": BASLINJE_COMMENT})
        body = post("/api/baslinje", history, feedback=True)
        assert not body["output"].strip(), body
        history.pop()
        outputs["baslinje"] = {**first, "reply": body["reply"]}
        history.append({"role": "user", "content": BRIDGE["baslinje"]})

        # Evidens as the page runs it: plan, parts, merge.
        drivers = post("/api/evidens/plan", history)["drivers"]
        if drivers:
            parts = []
            for d in drivers:
                part = post("/api/evidens/part", history, driver=d["number"])
                parts.append({"number": part["number"], "text": part["text"]})
            body = post("/api/evidens/merge", history, parts=parts)
        else:
            body = post("/api/evidens", history)
        history.append({"role": "assistant", "content": body["output"]})
        outputs["evidens"] = body
        history.append({"role": "user", "content": BRIDGE["evidens"]})

        for step in ("kalkyl", "qa", "rapport"):
            body = post(f"/api/{step}", history)
            history.append({"role": "assistant", "content": body["output"]})
            outputs[step] = body
            if step in BRIDGE:
                history.append({"role": "user", "content": BRIDGE[step]})
    finally:
        for mod, fn in saved.items():
            mod.complete = fn
    report = with_kallmarkering(outputs["rapport"]["output"], outputs["kalkyl"].get("kallmarkering_md"))
    return {
        "profile": profile, "mode": mode, "measure": MEASURE,
        "intake_answer": INTAKE_ANSWER, "emap_comment": EMAP_COMMENT,
        "baslinje_comment": BASLINJE_COMMENT,
        "calls": calls, "outputs": outputs, "history": history, "report": report,
        "drivers": len(drivers),
    }


def main() -> None:
    OUT.mkdir(exist_ok=True)
    for profile in ("karlstad", "exempel"):
        for mode in MODES:
            data = run(profile, mode)
            (OUT / f"{profile}.{mode}.json").write_text(
                json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
            print(profile, mode, len(data["calls"]), "calls,", data["drivers"], "drivers,",
                  "deterministic" if data["outputs"]["kalkyl"].get("deterministic") else "LLM kalkyl")


if __name__ == "__main__":
    main()
