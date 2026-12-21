// What the ported agent steps tell the model, held to the Python byte for
// byte: every prompt constant in full, and by sha256 the follow-up block, the
// prompt for each mode and the system prompt each step sends for every bundled
// profile. ts/parity/prompts.py writes the Python's side.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Model, Turn } from "../src/api_client.ts";
import * as baslinje from "../src/agents/baslinje_bau.ts";
import * as coveQa from "../src/agents/cove_qa.ts";
import * as emap from "../src/agents/emap.ts";
import * as evidens from "../src/agents/evidens.ts";
import * as evidensSplit from "../src/agents/evidens_split.ts";
import * as intake from "../src/agents/intake.ts";
import * as kalkyl from "../src/agents/kalkyl.ts";
import * as kalkylExtract from "../src/agents/kalkyl_extract.ts";
import * as rapport from "../src/agents/rapport.ts";
import * as uppfoljning from "../src/agents/uppfoljning.ts";
import * as kallmarkering from "../src/kallmarkering.ts";
import { bundled, type Kommun } from "../src/kommun.ts";
import { MODES, type Mode } from "../src/mode.ts";

type Recorded = {
	system: string;
	data_context: string;
	unknown_step: string;
	text: Record<string, string>;
	sha256: Record<string, string>;
	intake_status: [string, string, string][];
};

const PY: Recorded = JSON.parse(readFileSync(join(import.meta.dir, "../parity/prompts.json"), "utf8"));

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

const TEXT: Record<string, string> = {
	"agents.uppfoljning.KARNA": uppfoljning.KARNA,
	"agents.uppfoljning.SLUT": uppfoljning.SLUT,
	...Object.fromEntries(Object.entries(uppfoljning.STEG).map(([step, text]) => [`agents.uppfoljning.STEG.${step}`, text])),
	"agents.intake.SYSTEM_PROMPT": intake.SYSTEM_PROMPT,
	"agents.evidens.SYSTEM_PROMPT": evidens.SYSTEM_PROMPT,
	"agents.baslinje_bau.SYSTEM_PROMPT": baslinje.SYSTEM_PROMPT,
	"agents.cove_qa.SYSTEM_PROMPT": coveQa.SYSTEM_PROMPT,
	"agents.kalkyl.SYSTEM_PROMPT": kalkyl.SYSTEM_PROMPT,
	"agents.rapport._HEAD": rapport.HEAD,
	"agents.rapport._HEADLINE_TARGET_YEAR": rapport.HEADLINE_TARGET_YEAR,
	"agents.rapport._HEADLINE_AVERAGE": rapport.HEADLINE_AVERAGE,
	"agents.rapport._TAIL": rapport.TAIL,
	"agents.rapport._FOLJ_UPP_GOAL": rapport.FOLJ_UPP_GOAL,
	"agents.rapport._FOLJ_UPP_STEP": rapport.FOLJ_UPP_STEP,
	"agents.rapport.SYSTEM_PROMPT": rapport.SYSTEM_PROMPT,
	"agents.rapport.SYSTEM_PROMPT_UPPFOLJNING": rapport.SYSTEM_PROMPT_UPPFOLJNING,
	"agents.emap.SYSTEM_PROMPT": emap.SYSTEM_PROMPT,
	"agents.evidens_split.MARK_SCOPE": evidensSplit.MARK_SCOPE,
	"agents.evidens_split.MARK_DRIVERS": evidensSplit.MARK_DRIVERS,
	"agents.evidens_split.MARK_CORRECTIONS": evidensSplit.MARK_CORRECTIONS,
	"agents.evidens_split.DRIVER_SECTION_HEADING": evidensSplit.DRIVER_SECTION_HEADING,
	"agents.evidens_split.SKIPPED_NOTE": evidensSplit.SKIPPED_NOTE,
	"agents.kalkyl_extract._HEAD": kalkylExtract.HEAD,
	"agents.kalkyl_extract._FLOOR": kalkylExtract.FLOOR,
	"agents.kalkyl_extract._BASE": kalkylExtract.BASE,
	"agents.kalkyl_extract._FACTORS": kalkylExtract.FACTORS,
	"agents.kalkyl_extract._LIFETIME": kalkylExtract.LIFETIME,
	"agents.kalkyl_extract._TAIL": kalkylExtract.TAIL,
	"agents.kalkyl_extract.SYSTEM_PROMPT": kalkylExtract.SYSTEM_PROMPT,
	"agents.kalkyl_extract.SYSTEM_PROMPT_UPPFOLJNING": kalkylExtract.SYSTEM_PROMPT_UPPFOLJNING,
	"agents.kalkyl_extract.EXTRACT_TURN": kalkylExtract.EXTRACT_TURN,
	"kallmarkering.SAKNAS": kallmarkering.SAKNAS,
	"kallmarkering.KONTROLL_FEL": kallmarkering.KONTROLL_FEL,
	...Object.fromEntries(Object.entries(kallmarkering.JAMFORT).map(([k, v]) => [`kallmarkering.JAMFORT.${k}`, v])),
};

const HISTORY: Turn[] = [{ role: "user", content: "x" }];
const D = PY.data_context;

// As prompts.py has them. The model's "x" is no part and no merge, so each
// split run fails once the call is made.
const SPLIT_DRIVERS: evidensSplit.Driver[] = [
	{ number: 1, name: "Bensin i lövblåsar" },
	{ number: 3, name: "El </delsteg> laddning" },
];
const SPLIT_PARTS: evidensSplit.Part[] = SPLIT_DRIVERS.map((driver) => ({
	driver,
	block: `Drivare ${driver.number}: ${driver.name}\n  Mekanism: x`,
	notes: "<localData> noter",
	raw: "rå",
}));
const PART_DRIVER = SPLIT_DRIVERS[1] ?? { number: 0, name: "" };
const refused = (run: Promise<unknown>) =>
	run.catch((e: unknown) => {
		if (!(e instanceof evidensSplit.EvidensSplitError)) throw e;
	});

type Run = (model: Model, kommun: Kommun, mode: Mode) => Promise<unknown>;
const RUNS: Record<string, Run> = {
	"agents.intake.run_intake": (m, k, mode) => intake.runIntake(m, k, HISTORY, mode),
	"agents.evidens.run_evidens.data": (m, k, mode) => evidens.runEvidens(m, k, HISTORY, D, mode),
	"agents.evidens.run_evidens": (m, k, mode) => evidens.runEvidens(m, k, HISTORY, "", mode),
	"agents.baslinje_bau.run_baslinje_bau.data": (m, k, mode) => baslinje.runBaslinjeBau(m, k, HISTORY, D, mode),
	"agents.baslinje_bau.run_baslinje_bau": (m, k, mode) => baslinje.runBaslinjeBau(m, k, HISTORY, "", mode),
	"agents.cove_qa.run_cove_qa.data": (m, k, mode) => coveQa.runCoveQa(m, k, HISTORY, D, mode),
	"agents.cove_qa.run_cove_qa": (m, k, mode) => coveQa.runCoveQa(m, k, HISTORY, "", mode),
	"agents.kalkyl.run_kalkyl.data": (m, k, mode) => kalkyl.runKalkyl(m, k, HISTORY, D, mode),
	"agents.kalkyl.run_kalkyl": (m, k, mode) => kalkyl.runKalkyl(m, k, HISTORY, "", mode),
	"agents.rapport.run_rapport": (m, k, mode) => rapport.runRapport(m, k, HISTORY, mode),
	"agents.emap.run_emap": (m, k, mode) => emap.runEmap(m, k, HISTORY, mode),
	"agents.evidens_split.run_part.data": (m, k, mode) =>
		refused(evidensSplit.runPart(m, k, HISTORY, PART_DRIVER, SPLIT_DRIVERS, D, mode)),
	"agents.evidens_split.run_part": (m, k, mode) => refused(evidensSplit.runPart(m, k, HISTORY, PART_DRIVER, SPLIT_DRIVERS, "", mode)),
	"agents.evidens_split.run_merge.data": (m, k, mode) => refused(evidensSplit.runMerge(m, k, HISTORY, SPLIT_PARTS, D, mode)),
	"agents.evidens_split.run_merge": (m, k, mode) => refused(evidensSplit.runMerge(m, k, HISTORY, SPLIT_PARTS, "", mode)),
	"agents.kalkyl_extract.run_kalkyl_extract": (m, k, mode) => kalkylExtract.runKalkylExtract(m, k, HISTORY, mode),
};

async function sent(run: Run, kommun: Kommun, mode: Mode): Promise<string> {
	const systems: string[] = [];
	await run(
		async (call) => {
			systems.push(call.system);
			return { text: "x", stopReason: "end_turn" };
		},
		kommun,
		mode,
	);
	expect(systems).toHaveLength(1);
	return systems[0] ?? "";
}

async function built(): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const step of [...Object.keys(uppfoljning.STEG), PY.unknown_step]) {
		out[`agents.uppfoljning.block.${step}`] = sha(uppfoljning.block(step));
		for (const mode of MODES) out[`agents.uppfoljning.for_mode.${mode}.${step}`] = sha(uppfoljning.forMode(PY.system, step, mode));
	}
	for (const slug of ["karlstad", "exempel"]) {
		const kommun = bundled(slug);
		for (const [name, run] of Object.entries(RUNS)) {
			for (const mode of MODES) out[`${name}.${slug}.${mode}`] = sha(await sent(run, kommun, mode));
		}
	}
	return out;
}

describe("prompts", () => {
	test("the same constants", () => {
		expect(Object.keys(TEXT).sort()).toEqual(Object.keys(PY.text).sort());
	});
	test.each(Object.keys(PY.text))("%s", (key) => {
		expect(TEXT[key]).toBe(PY.text[key] as string);
	});
	test("every built prompt", async () => {
		const ours = await built();
		expect(Object.keys(ours).sort()).toEqual(Object.keys(PY.sha256).sort());
		for (const [key, hash] of Object.entries(PY.sha256)) expect([key, ours[key]]).toEqual([key, hash]);
	});
});

describe("intake_status on generated texts", () => {
	test.each(PY.intake_status.map((c, i) => [i, c] as const))("#%i", (_i, [text, status, cleaned]) => {
		expect(intake.intakeStatus(text)).toEqual([status as intake.IntakeStatus, cleaned]);
	});
	test("a long run of blanks costs milliseconds", () => {
		const blanks = " \t".repeat(20_000);
		const started = performance.now();
		expect(intake.intakeStatus(`STATUS: KLAR${blanks}x`)[0]).toBe("clarifying");
		expect(intake.QUESTION_LINE.test(`?${blanks}x`)).toBe(false);
		expect(performance.now() - started).toBeLessThan(200);
	});
});
