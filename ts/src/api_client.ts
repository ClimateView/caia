// Port of the parts of next/src/caia/api_client.py that belong to the method:
// which model and effort each step runs at, the thinking headroom on top of the
// answer's length, refusing an unrendered prompt, and refusing an answer that
// was cut off or empty. Sending the call is the host's: the port never holds a
// key, a client or a price. A step calls `complete`, which asks `model`.

import { UNRENDERED } from "./kommun.ts";
import { UPPFOLJNING, type Mode } from "./mode.ts";
import { repr } from "./py.ts";

export type Turn = { role: "user" | "assistant"; content: string };

/** Anthropic's own ids. The Python keys its tables by OpenRouter's
 * (`anthropic/claude-opus-5.5`); DIRECT_MODEL_IDS maps one to the other. */
export const SONNET = "claude-sonnet-5-5";
export const OPUS = "claude-opus-5-5";
export type ModelId = typeof SONNET | typeof OPUS;

export type Effort = "medium" | "high";

/** Every model call CAIA makes, by the name its usage is reported under. */
export const AGENT_MODELS = {
	intake: { model: OPUS, effort: "medium" },
	emap: { model: SONNET, effort: "medium" },
	baslinje: { model: SONNET, effort: "high" },
	evidens: { model: OPUS, effort: "high" },
	evidens_part: { model: OPUS, effort: "high" },
	evidens_merge: { model: OPUS, effort: "medium" },
	kalkyl_extract: { model: SONNET, effort: "high" },
	kalkyl: { model: SONNET, effort: "high" },
	qa: { model: OPUS, effort: "high" },
	rapport: { model: SONNET, effort: "high" },
} as const satisfies Record<string, { model: ModelId; effort: Effort | null }>;
export type CallStep = keyof typeof AGENT_MODELS;

/** Follow-up mode, where a step runs at another effort. Empty since
 * 2026-11-08, as in the Python. */
const EFFORT_UPPFOLJNING: Partial<Record<CallStep, Effort | null>> = {};

/** Adaptive thinking counts toward the token ceiling, so the step's answer
 * length gets this much on top. */
export const THINKING_HEADROOM: Readonly<Record<Effort, number>> = { medium: 12000, high: 24000 };

/** One call, in the step's terms. The host sends it with adaptive thinking at
 * `effort` (none when null) and `maxTokens` as the ceiling. */
export type ModelCall = {
	step: CallStep;
	model: ModelId;
	effort: Effort | null;
	system: string;
	messages: Turn[];
	maxTokens: number;
};

/** What the host answers: every text block of the answer, joined, and why the
 * model stopped (`max_tokens` when it hit the ceiling). */
export type ModelAnswer = { text: string; stopReason: string | null };

export type Model = (call: ModelCall) => Promise<ModelAnswer>;

/** The model returned nothing usable, or was cut off mid-answer. */
export class ModelOutputError extends Error {
	override name = "ModelOutputError";
}

/** The text of an answer. Throws rather than return "": a step that produced
 * nothing has failed, and a clipped answer is not a partial success. */
export function extractText(answer: ModelAnswer): string {
	if (answer.stopReason === "max_tokens") {
		throw new ModelOutputError(
			"Modellen slog i sitt tokentak och svaret klipptes av. Kör steget igen, eller höj max_output för steget.",
		);
	}
	if (!answer.text.trim()) {
		throw new ModelOutputError(`Modellen returnerade tom text (stop_reason=${answer.stopReason === null ? "None" : repr(answer.stopReason)}).`);
	}
	return answer.text;
}

/** The call a step makes, before it is sent. */
export function modelCall(step: CallStep, system: string, messages: Turn[], maxOutput: number, mode: Mode | null = null): ModelCall {
	const left = UNRENDERED.exec(system);
	if (left) {
		throw new Error(`Steget ${step} skickar en orenderad platshållare (${left[0]}); prompten ska gå via kommun.render.`);
	}
	const { model } = AGENT_MODELS[step];
	let effort: Effort | null = AGENT_MODELS[step].effort;
	if (mode === UPPFOLJNING && Object.hasOwn(EFFORT_UPPFOLJNING, step)) effort = EFFORT_UPPFOLJNING[step] ?? null;
	const headroom = effort ? THINKING_HEADROOM[effort] : 0;
	return { step, model, effort, system, messages, maxTokens: maxOutput + headroom };
}

/** Run one model call for a step: `api_client.complete`. */
export async function complete(
	model: Model,
	step: CallStep,
	system: string,
	messages: Turn[],
	maxOutput: number,
	mode: Mode | null = null,
): Promise<string> {
	return extractText(await model(modelCall(step, system, messages, maxOutput, mode)));
}
