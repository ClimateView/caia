// What the Python suite does not reach through the recorded cases in
// agents.evidens_split and agents.emap: opens_field_block, which runs once per
// heading and is too slow to record; refuse_unread_edit, which takes a set;
// and the three run functions with the model's answers given. Expected values
// in fixtures/agents.evidens_split.json were written by running the Python
// (next/src/caia/agents/evidens_split.py and emap.py, Karlstad's profile) on
// next/tests/fixtures/*.md and test_evidens_split.py's history, parts and
// merge texts.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Model, THINKING_HEADROOM, type Turn } from "../src/api_client.ts";
import { numberDriversThrough, runEmap } from "../src/agents/emap.ts";
import {
	type Driver,
	driversFromHistory,
	opensFieldBlock,
	type Part,
	refuseUnreadEdit,
	runMerge,
	runPart,
} from "../src/agents/evidens_split.ts";
import { bundled } from "../src/kommun.ts";
import type { Mode } from "../src/mode.ts";

type Outcome = { result?: unknown; raises?: string; message?: string };
type Call = { step: string; max_output: number; messages: Turn[] };
type Run = Outcome & { mode: Mode; answers: string[]; calls: Call[] };

const PY: {
	texts: Record<string, string>;
	labels: string[];
	history: Turn[];
	drivers: Driver[];
	opens_field_block: [string, number, boolean][];
	refuse_unread_edit: [string, boolean, Outcome][];
	drivers_from_history: [string, Driver[]][];
	number_drivers_through: [string, string][];
	runs: {
		emap: Run[];
		part: (Run & { driver: Driver })[];
		merge: (Run & { parts: Part[] })[];
	};
} = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/agents.evidens_split.json"), "utf8"));

const KARLSTAD = bundled("karlstad");

function expectOutcome(call: () => unknown, want: Outcome) {
	if (want.raises) {
		expect(call).toThrow();
		try {
			call();
		} catch (e) {
			expect([(e as Error).name, (e as Error).message]).toEqual([want.raises, want.message ?? ""]);
		}
	} else expect(call()).toEqual(want.result);
}

async function expectRun(run: Run, go: (model: Model) => Promise<unknown>) {
	const calls: Call[] = [];
	const model: Model = async (call) => {
		calls.push({ step: call.step, max_output: call.maxTokens - (call.effort ? THINKING_HEADROOM[call.effort] : 0), messages: call.messages });
		return { text: run.answers[calls.length - 1] ?? "", stopReason: "end_turn" };
	};
	let outcome: Outcome;
	try {
		outcome = { result: await go(model) };
	} catch (e) {
		outcome = { raises: (e as Error).name, message: (e as Error).message };
	}
	expect(calls).toEqual(run.calls);
	expect(outcome).toEqual(run.raises ? { raises: run.raises, message: run.message } : { result: run.result });
}

const text = (name: string) => PY.texts[name] ?? "";

describe("opensFieldBlock", () => {
	test.each(PY.opens_field_block)("%s at %i", (name, pos, want) => {
		expect(opensFieldBlock(text(name), pos)).toBe(want);
	});
});

describe("refuseUnreadEdit", () => {
	const labels = new Set(PY.labels);
	test.each(PY.refuse_unread_edit)("%s (in block: %p)", (line, inBlock, want) => {
		expectOutcome(() => {
			refuseUnreadEdit(line, labels, inBlock);
			return null;
		}, want);
	});
});

describe("driversFromHistory on the fixtures", () => {
	test.each(PY.drivers_from_history)("%s", (name, want) => {
		expect(driversFromHistory([{ role: "assistant", content: text(name) }])).toEqual(want);
	});
});

describe("numberDriversThrough on the fixtures", () => {
	test.each(PY.number_drivers_through)("%s", (name, want) => {
		const source = name.endsWith(" twice") ? `${text(name.slice(0, -6))}\n---\n${text(name.slice(0, -6))}` : text(name);
		expect(numberDriversThrough(source)).toBe(want);
	});
});

describe("the run functions, with the model's answers given", () => {
	test.each(PY.runs.emap.map((r, i) => [i, r] as const))("runEmap #%i", async (_i, run) => {
		await expectRun(run, (model) => runEmap(model, KARLSTAD, PY.history, run.mode));
	});
	test.each(PY.runs.part.map((r, i) => [i, r] as const))("runPart #%i", async (_i, run) => {
		await expectRun(run, (model) => runPart(model, KARLSTAD, PY.history, run.driver, PY.drivers, "", run.mode));
	});
	test.each(PY.runs.merge.map((r, i) => [i, r] as const))("runMerge #%i", async (_i, run) => {
		await expectRun(run, (model) => runMerge(model, KARLSTAD, PY.history, run.parts, "", run.mode));
	});
});
