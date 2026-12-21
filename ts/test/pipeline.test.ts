// One whole analysis through the port's job, against the same analysis driven
// through the Python's web endpoints (ts/parity/pipeline.py): the same model
// calls in the same order, the same answers back, the same history and report.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_MODELS, type ModelCall, THINKING_HEADROOM, type Turn } from "../src/api_client.ts";
import { approve, type JobState, reply, report, runStep, startAnalysis, statusOf } from "../src/job.ts";
import type { Mode } from "../src/mode.ts";

type Recorded = {
	step: keyof typeof AGENT_MODELS;
	system: string;
	messages: Turn[];
	max_output: number;
	mode: string | null;
	answer: string;
};

type Run = {
	profile: string;
	mode: Mode;
	measure: string;
	intake_answer: string;
	emap_comment: string;
	baslinje_comment: string;
	calls: Recorded[];
	outputs: Record<string, Record<string, unknown>>;
	history: Turn[];
	report: string;
};

const DIR = join(import.meta.dir, "../parity/pipeline");

for (const file of readdirSync(DIR).filter((f) => f.endsWith(".json")).sort()) {
	const run: Run = JSON.parse(readFileSync(join(DIR, file), "utf8"));
	describe(file, () => {
		test("the job makes the Python's calls and gives its answers", async () => {
			const queue = [...run.calls];
			const made: ModelCall[] = [];
			const model = async (call: ModelCall) => {
				made.push(call);
				const i = queue.findIndex((c) => c.step === call.step && c.system === call.system);
				const expected = queue[i];
				if (!expected) throw new Error(`unexpected call ${call.step} #${made.length}`);
				queue.splice(i, 1);
				expect(call.messages).toEqual(expected.messages);
				const { effort } = AGENT_MODELS[call.step];
				expect(call.maxTokens).toBe(expected.max_output + (effort ? THINKING_HEADROOM[effort] : 0));
				expect(call.model).toBe(AGENT_MODELS[call.step].model);
				return { text: expected.answer, stopReason: "end_turn" };
			};
			const host = { model };
			const run1 = async (s: JobState) => runStep(s, host);

			let s = startAnalysis({ measure: run.measure, mode: run.mode, kommun: run.profile });
			s = await run1(s);
			expect(s.waiting).toEqual({ step: "intake", for: "answer" });
			s = await run1(reply(s, run.intake_answer));
			expect(s.waiting).toEqual({ step: "intake", for: "approval" });
			expect(s.outputs.intake?.details).toEqual({ profiles: run.outputs.intake?.profiles, preamble: run.outputs.intake?.preamble });
			s = await run1(approve(s));
			s = await run1(reply(s, run.emap_comment));
			expect(s.outputs.emap?.output).toBe(run.outputs.emap?.output as string);
			expect(s.outputs.emap?.reply).toBe(run.outputs.emap?.reply as string);
			s = await run1(approve(s));
			s = await run1(reply(s, run.baslinje_comment));
			expect(s.outputs.baslinje?.output).toBe(run.outputs.baslinje?.output as string);
			expect(s.outputs.baslinje?.reply).toBe(run.outputs.baslinje?.reply as string);
			s = await run1(approve(s));
			expect(s.waiting).toEqual({ step: "evidens", for: "approval" });
			const { output: evidensOutput, ...evidensDetails } = run.outputs.evidens ?? {};
			expect(s.outputs.evidens?.output).toBe(evidensOutput as string);
			expect(s.outputs.evidens?.details).toEqual(evidensDetails);
			s = approve(s);
			for (const step of ["kalkyl", "qa", "rapport"] as const) {
				expect(s.next).toBe(step);
				s = await run1(s);
			}
			expect(statusOf(s)).toBe("done");
			const { output: kalkylOutput, ...kalkylDetails } = run.outputs.kalkyl ?? {};
			expect(s.outputs.kalkyl?.output).toBe(kalkylOutput as string);
			expect(s.outputs.kalkyl?.details).toEqual(kalkylDetails);
			expect(s.outputs.qa?.output).toBe(run.outputs.qa?.output as string);
			expect(s.outputs.rapport?.output).toBe(run.outputs.rapport?.output as string);
			expect(s.history).toEqual(run.history);
			expect(report(s)).toBe(run.report);
			expect(queue).toEqual([]);
			expect(made.length).toBe(run.calls.length);
		});
	});
}
