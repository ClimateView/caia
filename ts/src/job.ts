// One CAIA analysis as a job a host runs a step at a time. Not a port of a
// Python module: it is what the web page and tools/run_batch.py do between
// the steps (the history, the bridge lines, the gates), written as functions
// over a state the host stores. The host gives each step a `Model` and keeps
// everything else: the state between steps, the credits, who may approve.
//
// A state is plain JSON. The host reads it back with `parseState`, which
// refuses anything this version did not write.

import type { Model, Turn } from "./api_client.ts";
import { bundled } from "./kommun.ts";
import { MODES, type Mode, modeOf } from "./mode.ts";
import { BRIDGE, STEPS, withKallmarkering } from "./pipeline.ts";
import * as steps from "./steps.ts";

export type Step = (typeof STEPS)[number];

/** The steps a person approves before the next one starts. */
export const GATES = ["intake", "emap", "baslinje", "evidens"] as const satisfies readonly Step[];
export type Gate = (typeof GATES)[number];
const isGate = (step: Step): step is Gate => (GATES as readonly Step[]).includes(step);

/** What a step answered, for the page. `output` is what went into the history. */
export type StepOutput = {
	output: string;
	/** intake: "clarifying" while the agent still asks, then "complete". */
	status?: "clarifying" | "complete";
	/** A gate re-run's answer to the person's comment, shown beside the version. */
	reply?: string;
	/** Anything else the step returns for the page (kalkyl's headline and span,
	 * evidens' parsed assumptions). Plain JSON. */
	details?: Record<string, unknown>;
};

export type JobState = {
	v: 1;
	kommun: string;
	mode: Mode;
	history: Turn[];
	/** The step that runs next, or null when the analysis is done. */
	next: Step | null;
	/** Set while the job waits for a person: an intake question to answer, or a
	 * finished gate step to approve or comment on. Nothing runs while it is set. */
	waiting: { step: Step; for: "answer" | "approval" } | null;
	/** The next run answers a comment written at its gate. */
	feedback: boolean;
	outputs: Partial<Record<Step, StepOutput>>;
};

export type JobStatus = "running" | "waiting" | "done";

export function statusOf(state: JobState): JobStatus {
	if (state.waiting) return "waiting";
	return state.next === null ? "done" : "running";
}

/** A new analysis of the measure the person described. */
export function startAnalysis(input: { measure: string; mode?: Mode; kommun: string }): JobState {
	const measure = input.measure.trim();
	if (!measure) throw new JobError("Beskriv åtgärden.");
	bundled(input.kommun);
	return {
		v: 1,
		kommun: input.kommun,
		mode: input.mode ?? "potential",
		history: [{ role: "user", content: measure }],
		next: "intake",
		waiting: null,
		feedback: false,
		outputs: {},
	};
}

export class JobError extends Error {
	override name = "JobError";
}

/** Approve the step the job waits on: its bridge line goes into the history
 * and the next step may run. */
export function approve(state: JobState): JobState {
	const at = state.waiting;
	if (!at || at.for !== "approval" || !isGate(at.step)) throw new JobError("Det finns inget att godkänna.");
	const next = STEPS[STEPS.indexOf(at.step) + 1] ?? null;
	return {
		...state,
		history: [...state.history, { role: "user", content: BRIDGE[at.step] }],
		next,
		waiting: null,
		feedback: false,
	};
}

/** The person's answer to an intake question, or a comment on a gate step:
 * the step runs again with it as the last turn. */
export function reply(state: JobState, text: string): JobState {
	const at = state.waiting;
	const content = text.trim();
	if (!at) throw new JobError("Analysen väntar inte på ett svar.");
	if (!content) throw new JobError("Skriv något först.");
	return {
		...state,
		history: [...state.history, { role: "user", content }],
		next: at.step,
		waiting: null,
		feedback: at.for === "approval",
	};
}

/** The finished report: the report step's text with *Talens ursprung* last. */
export function report(state: JobState): string | null {
	const rapport = state.outputs.rapport?.output;
	if (rapport === undefined) return null;
	const kallmarkering = state.outputs.kalkyl?.details?.kallmarkering_md;
	return withKallmarkering(rapport, typeof kallmarkering === "string" ? kallmarkering : null);
}

export type Host = { model: Model };

/** Run the step the state says is next, and answer the state after it. Throws
 * when the step fails; the state the host holds is then still the one before. */
export async function runStep(state: JobState, host: Host): Promise<JobState> {
	if (state.waiting) throw new JobError("Analysen väntar på ett svar och kör inget.");
	const step = state.next;
	if (step === null) throw new JobError("Analysen är klar.");
	const ctx = { model: host.model, kommun: bundled(state.kommun), history: state.history, mode: state.mode };
	const outputs = (output: StepOutput) => ({ ...state.outputs, [step]: output });
	const answered = (content: string): Turn[] => [...state.history, { role: "assistant", content }];

	switch (step) {
		case "intake": {
			const r = await steps.intake(ctx);
			return {
				...state,
				history: answered(r.message),
				waiting: { step, for: r.status === "complete" ? "approval" : "answer" },
				feedback: false,
				outputs: outputs({ output: r.message, status: r.status, details: r.details }),
			};
		}
		case "emap":
		case "baslinje": {
			const r = await (step === "emap" ? steps.emap : steps.baslinje)(ctx, state.feedback);
			const waiting = { step, for: "approval" } as const;
			if (!r.output.trim()) {
				// A reply and no version: the version on screen still stands, and
				// the comment comes back out of the history, as the page does.
				const previous = state.outputs[step];
				if (!previous) throw new JobError(`Steget ${step} svarade utan en version.`);
				return {
					...state,
					history: state.history.slice(0, -1),
					waiting,
					feedback: false,
					outputs: outputs({ ...previous, reply: r.reply ?? "" }),
				};
			}
			return {
				...state,
				history: answered(r.output),
				waiting,
				feedback: false,
				outputs: outputs({ output: r.output, ...(r.reply ? { reply: r.reply } : {}) }),
			};
		}
		case "evidens": {
			const r = await steps.evidens(ctx);
			return {
				...state,
				history: answered(r.output),
				waiting: { step, for: "approval" },
				feedback: false,
				outputs: outputs({ output: r.output, details: r.details }),
			};
		}
		case "kalkyl":
		case "qa": {
			const r = step === "kalkyl" ? await steps.kalkyl(ctx) : { output: await steps.qa(ctx) };
			return {
				...state,
				history: [...answered(r.output), { role: "user", content: BRIDGE[step] }],
				next: STEPS[STEPS.indexOf(step) + 1] ?? null,
				feedback: false,
				outputs: outputs(r),
			};
		}
		case "rapport": {
			const output = await steps.rapport(ctx);
			return { ...state, history: answered(output), next: null, feedback: false, outputs: outputs({ output }) };
		}
	}
}

/** A stored state, checked. Throws on anything this version did not write. */
export function parseState(value: unknown): JobState {
	const fail = (why: string): never => {
		throw new JobError(`Analysens tillstånd går inte att läsa: ${why}.`);
	};
	if (!value || typeof value !== "object" || Array.isArray(value)) return fail("inget objekt");
	const v = value as Record<string, unknown>;
	if (v.v !== 1) fail("okänd version");
	if (typeof v.kommun !== "string") fail("kommun");
	if (typeof v.mode !== "string" || !(MODES as readonly string[]).includes(v.mode)) fail("mode");
	modeOf(v.mode);
	const turns = v.history;
	if (
		!Array.isArray(turns) ||
		!turns.every(
			(t) =>
				t &&
				typeof t === "object" &&
				((t as Turn).role === "user" || (t as Turn).role === "assistant") &&
				typeof (t as Turn).content === "string",
		)
	) {
		fail("history");
	}
	const isStep = (s: unknown): s is Step => typeof s === "string" && (STEPS as readonly string[]).includes(s);
	if (v.next !== null && !isStep(v.next)) fail("next");
	const waiting = v.waiting as JobState["waiting"] | undefined;
	if (
		waiting !== null &&
		!(waiting && typeof waiting === "object" && isStep(waiting.step) && (waiting.for === "answer" || waiting.for === "approval"))
	) {
		fail("waiting");
	}
	if (typeof v.feedback !== "boolean") fail("feedback");
	const outputs = v.outputs;
	if (!outputs || typeof outputs !== "object" || Array.isArray(outputs)) return fail("outputs");
	for (const [step, out] of Object.entries(outputs)) {
		if (!isStep(step) || !out || typeof out !== "object" || typeof (out as StepOutput).output !== "string") fail(`outputs.${step}`);
	}
	return value as JobState;
}
