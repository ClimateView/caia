// What each step's route in next/src/caia/web/app.py does around its agent:
// /api/intake, /api/emap, /api/baslinje, /api/evidens/plan|part|merge and its
// single-call fallback, /api/kalkyl with the deterministic engine and the LLM
// fallback, /api/qa and /api/rapport. The page's own part (what goes into the
// history, the gate re-run after a comment) is in job.ts. Request checks that
// guard a web server (history size, rate limits) are the host's.

import type { Model, Turn } from "./api_client.ts";
import { withEngineAppendix } from "./appendix.ts";
import { runBaslinjeBau } from "./agents/baslinje_bau.ts";
import { runCoveQa } from "./agents/cove_qa.ts";
import { runEmap } from "./agents/emap.ts";
import { runEvidens } from "./agents/evidens.ts";
import { checkPartsCover, driversFromHistory, EvidensSplitError, runMerge, runPart } from "./agents/evidens_split.ts";
import { runIntake } from "./agents/intake.ts";
import { runKalkyl } from "./agents/kalkyl.ts";
import { runKalkylExtract } from "./agents/kalkyl_extract.ts";
import { runRapport } from "./agents/rapport.ts";
import { activityChanges, compute, renderActivity, renderAppendix, renderMarkdown, sanityWarnings, yearSeries } from "./calc/engine.ts";
import { calcModelFromDict } from "./calc/schema.ts";
import { getDataContext } from "./data/parameters.ts";
import { parseEvidence } from "./evidence.ts";
import { frameHistory, previousVersion, splitReply } from "./feedback.ts";
import { KONTROLL_FEL, kallmarkering, SAKNAS } from "./kallmarkering.ts";
import type { Kommun } from "./kommun.ts";
import { type Mode, UPPFOLJNING } from "./mode.ts";
import { pyRound } from "./py.ts";

// web/app.py's caps that belong to the method, not to the web server.
export const MAX_HISTORY_CHARS = 400_000;
export const MAX_TURN_CHARS = 200_000;
export const MAX_PARTS_CHARS = 100_000;
export const MAX_DRIVERS = 12;

const KALKYL_TOO_LONG =
	"Kalkylen blev för lång för att gå vidare till granskningen: {drivers} drivare räknade år för år till {target}. Dela upp åtgärden i flera analyser, eller välj ett närmare målår.";

export class StepError extends Error {
	override name = "StepError";
}

type Ctx = { model: Model; kommun: Kommun; history: Turn[]; mode: Mode };

export type IntakeAnswer = { status: "clarifying" | "complete"; message: string; details: Record<string, unknown> };

export async function intake({ model, kommun, history, mode }: Ctx): Promise<IntakeAnswer> {
	const r = await runIntake(model, kommun, history, mode);
	if (r.status === "complete") {
		return { status: "complete", message: r.message, details: { profiles: r.profiles, preamble: r.preamble } };
	}
	return { status: "clarifying", message: r.message, details: {} };
}

/** A gate step's answer: the version for the history, and on a re-run after
 * a comment the reply to it (`_gate_answer`). An empty version means the one
 * on screen still stands. */
export type GateAnswer = { output: string; reply?: string };

function gateAnswer(output: string, feedback: boolean, history: Turn[]): GateAnswer {
	if (!feedback) return { output };
	const [reply, version] = splitReply(output, previousVersion(history));
	return { output: version, reply };
}

export async function emap(ctx: Ctx, feedback: boolean): Promise<GateAnswer> {
	const output = await runEmap(ctx.model, ctx.kommun, feedback ? frameHistory(ctx.history) : ctx.history, ctx.mode);
	return gateAnswer(output, feedback, ctx.history);
}

export async function baslinje(ctx: Ctx, feedback: boolean): Promise<GateAnswer> {
	const history = feedback ? frameHistory(ctx.history) : ctx.history;
	const output = await runBaslinjeBau(ctx.model, ctx.kommun, history, getDataContext(ctx.kommun), ctx.mode);
	return gateAnswer(output, feedback, ctx.history);
}

/** Evidens as the page drives it: one call per driver at once, then the
 * merge; the single call when no driver can be read from the history. */
export async function evidens({ model, kommun, history, mode }: Ctx): Promise<{ output: string; details: Record<string, unknown> }> {
	const drivers = driversFromHistory(history);
	if (drivers.length > MAX_DRIVERS) {
		throw new EvidensSplitError(
			`Analysen har ${drivers.length} drivare; CAIA tar högst ${MAX_DRIVERS} i ett steg. Dela upp åtgärden.`,
		);
	}
	const dataContext = getDataContext(kommun);
	if (!drivers.length) {
		const output = await runEvidens(model, kommun, history, dataContext, mode);
		return { output, details: { evidence: parseEvidence(output) } };
	}
	const parts = await Promise.all(drivers.map((d) => runPart(model, kommun, history, d, drivers, dataContext, mode)));
	let total = 0;
	for (const part of parts) {
		if (part.raw.length > MAX_PARTS_CHARS) {
			throw new StepError(
				`Delresultatet för drivare ${part.driver.number} är för långt (högst ${MAX_PARTS_CHARS} tecken).`,
			);
		}
		total += part.raw.length;
		if (total > MAX_PARTS_CHARS) {
			throw new StepError(`Delresultaten är tillsammans för långa (högst ${MAX_PARTS_CHARS} tecken).`);
		}
	}
	checkPartsCover(drivers, parts);
	const [output, corrected, skipped] = await runMerge(model, kommun, history, parts, dataContext, mode);
	return { output, details: { evidence: parseEvidence(output), corrected, skipped } };
}

/** The kalkyl step: the engine on the extracted parameters, the LLM
 * calculation when they cannot be read. A failed model call is not a failed
 * reading: it is the host's error and is thrown as it came. */
export async function kalkyl({ model, kommun, history, mode }: Ctx): Promise<{ output: string; details: Record<string, unknown> }> {
	let failed = false;
	const tracked: Model = async (call) => {
		try {
			return await model(call);
		} catch (e) {
			failed = true;
			throw e;
		}
	};
	try {
		const extracted = await runKalkylExtract(tracked, kommun, history, mode);
		if (extracted) return engineKalkyl(kommun, extracted, history, mode);
	} catch (e) {
		if (e instanceof StepError || failed) throw e;
	}
	const output = await runKalkyl(model, kommun, history, getDataContext(kommun), mode);
	return { output, details: { deterministic: false, kallmarkering: null, kallmarkering_md: SAKNAS } };
}

function engineKalkyl(
	kommun: Kommun,
	extracted: Record<string, unknown>,
	history: Turn[],
	mode: Mode,
): { output: string; details: Record<string, unknown> } {
	const model = calcModelFromDict(extracted, mode);
	const result = compute(model);
	let changes: ReturnType<typeof activityChanges> | null;
	let activity: string;
	try {
		changes = activityChanges(model);
		activity = renderActivity(model, changes);
	} catch {
		changes = null;
		activity = "";
	}
	const output = [renderMarkdown(model, result), activity, renderAppendix(model, result)].filter((p) => p).join("\n\n");
	const carried = history.reduce((n, turn) => n + turn.content.length, 0);
	if (output.length > MAX_TURN_CHARS || carried + output.length > MAX_HISTORY_CHARS) {
		throw new StepError(
			KALKYL_TOO_LONG.replace("{drivers}", String(model.drivers.length)).replace("{target}", String(model.target_year)),
		);
	}
	const headYear = result.headline?.year;
	const band = (sc: "min" | "max"): number => {
		const tot = result[sc].total;
		if (!headYear) return tot.avg_net;
		const year = tot.years[headYear];
		if (!year) throw new StepError(`Kalkylen saknar år ${headYear}.`);
		return year.net;
	};
	const med = result.med.total;
	const span: Record<string, unknown> = {
		net_lo: pyRound(band("min"), 1),
		net_hi: pyRound(band("max"), 1),
		avg_net: pyRound(med.avg_net, 1),
		headline_year: headYear ?? null,
		cum_net: pyRound(med.cumulative_net),
		avg_lo: pyRound(result.min.total.avg_net, 1),
		avg_hi: pyRound(result.max.total.avg_net, 1),
		cum_lo: pyRound(result.min.total.cumulative_net),
		cum_hi: pyRound(result.max.total.cumulative_net),
		target_year: model.target_year,
		window: [...med.avg_window],
		mode,
	};
	if (changes?.rows.length) {
		span.activity = {
			rows: [...changes.rows].sort((a, b) => b.weight - a.weight).map((r) => ({ driver: r.driver, text: r.text })),
			notes: changes.notes,
		};
	}
	try {
		const ser = yearSeries(model);
		span.series = {
			years: ser.years,
			min: ser.min.map((v) => pyRound(v, 3)),
			med: ser.med.map((v) => pyRound(v, 3)),
			max: ser.max.map((v) => pyRound(v, 3)),
		};
	} catch {
		// A chart must never cost the computed result.
	}
	if (mode === UPPFOLJNING) {
		const scenarios = ["min", "med", "max"] as const;
		span.followup = {
			year: result.followup_year,
			realised: Object.fromEntries(scenarios.map((sc) => [sc, pyRound(result[sc].total.realised_net ?? 0, 1)])),
			remaining: Object.fromEntries(scenarios.map((sc) => [sc, pyRound(result[sc].total.remaining_net ?? 0, 1)])),
			allocation: (result.allocation ?? []).map((row) =>
				Object.fromEntries(
					Object.entries(row).map(([k, v]) => [
						k,
						typeof v === "number" && !Number.isInteger(v) ? pyRound(v, k === "share" ? 3 : 1) : v,
					]),
				),
			),
		};
	}
	let kallor: Record<string, unknown>[] | null;
	let kallorMd: string;
	try {
		[kallor, kallorMd] = kallmarkering(kommun, model, history);
	} catch {
		kallor = null;
		kallorMd = KONTROLL_FEL;
	}
	const warnings = sanityWarnings(result, model);
	const avviker = (kallor ?? []).filter((k) => k.godkant).length;
	if (avviker) {
		warnings.push(
			`${avviker > 1 ? `${avviker} tal i beräkningen avviker` : "Ett tal i beräkningen avviker"} från baslinjen eller antagandena du godkände. Se Kontrollera först under Talens ursprung.`,
		);
	}
	return {
		output,
		details: {
			deterministic: true,
			headline: result.headline ?? null,
			span,
			warnings,
			kallmarkering: kallor,
			kallmarkering_md: kallorMd,
		},
	};
}

export async function qa({ model, kommun, history, mode }: Ctx): Promise<string> {
	return runCoveQa(model, kommun, history, "", mode);
}

/** The report, with the engine's appendix in place of any the model wrote. */
export async function rapport({ model, kommun, history, mode }: Ctx): Promise<string> {
	const [output] = withEngineAppendix(await runRapport(model, kommun, history, mode), history);
	return output;
}
