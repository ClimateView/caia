// Port of next/src/caia/calc/schema.py. The numbers the kalkyl_extract agent
// reads out of the analysis, which calc/engine then computes with.
//
// UNIT CONTRACT (the extraction agent must normalise to these):
// - a0: activity level per year, in whatever physical unit (km, kWh, kg, ...).
// - ef0: emission factor in kg CO2e per activity unit.
//   => baseline emissions E = a0 × ef0 (kg CO2e/year); the engine reports ton.
// - g_a, g_ef: annual fractional change of activity / EF in BAU (0.01 = +1 %/year).
// - delta_a, delta_ef: fractional change the action causes vs BAU at full
//   effect (negative = reduction).
// - terr / cons / overlap: climate factors in [0, 1]. overlap <= min(terr, cons).
//   driverFromDict refuses values that can only be unit slips.
//
// Dataclasses are plain objects with the Python's field names; a method is a
// function taking the object first.

import { type Mode, modeOf, POTENTIAL, UPPFOLJNING } from "../mode.ts";
import {
	AttributeError,
	floatRepr,
	pyFloat,
	pyInt,
	pyMax,
	pyMin,
	pyPow,
	pyRepr,
	pyStr,
	pySum,
	repr,
	strip,
	typeName,
	ValueError,
	words,
} from "../py.ts";
import * as units from "./units.ts";

type Json = Record<string, unknown>;

function isDict(v: unknown): v is Json {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

// dict.get(key, default)
function get(d: Json, key: string, dflt: unknown = null): unknown {
	return Object.hasOwn(d, key) ? d[key] : dflt;
}

// A value that is not a dict, where the Python calls .get on it.
function dict(v: unknown): Json {
	if (!isDict(v)) throw new AttributeError(`'${typeName(v)}' object has no attribute 'get'`);
	return v;
}

function truthy(v: unknown): boolean {
	if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
	if (Array.isArray(v)) return v.length > 0;
	if (isDict(v)) return Object.keys(v).length > 0;
	return true;
}

const TAG_OPEN = /<(?=[A-Za-z/!?])/g;

/** A name, unit or source note from the extraction, as one line of text: no
 * line break of the model's making among the program's lines, no opening of
 * an HTML tag or comment, no link. "< 3,5 ton" and a bare address stay. */
export function plain(value: unknown): string {
	return words(pyStr(value)).join(" ").replace(TAG_OPEN, "‹").replaceAll("](", "] (").replaceAll("][", "] [");
}

// --- Källmarkering: where each input number comes from -----------------------

export const URSPRUNG = ["parameterbibliotek", "kommundata", "extern", "antagande"] as const;
export type Ursprung = (typeof URSPRUNG)[number];

// The inputs that set the size of the effect. Climate factors and the ramp are
// method choices and carry no origin of their own.
export const KALLFALT = ["a0", "ef0", "g_a", "g_ef", "delta_a", "delta_ef"] as const;
// Inputs that exist only when the analysis sets them (follow-up mode).
export const VALFRIA_KALLFALT = ["attribution"] as const;
// Timing assumptions: källmarkering does not check them, the bearing check
// reads their origin. A one-off's catch-up year has its origin under end_year.
export const RAMP_KALLFALT = ["half_life", "end_year", "lifetime"] as const;

const URSPRUNG_ALIAS: Readonly<Record<string, Ursprung>> = {
	parameterbibliotek: "parameterbibliotek",
	parameterbiblioteket: "parameterbibliotek",
	bibliotek: "parameterbibliotek",
	biblioteket: "parameterbibliotek",
	kommundata: "kommundata",
	"kommunens data": "kommundata",
	"lokal data": "kommundata",
	extern: "extern",
	"extern källa": "extern",
	antagande: "antagande",
};

/** The origin a label names, or null when it names none of the four. */
export function ursprungOf(v: unknown): Ursprung | null {
	const key = strip(pyStr(truthy(v) ? v : "")).toLowerCase();
	return Object.hasOwn(URSPRUNG_ALIAS, key) ? (URSPRUNG_ALIAS[key] ?? null) : null;
}

/** Where one input number comes from, as the extraction stated it. ursprung
 * is null when the label was missing or not one of the four; angivet keeps
 * what was written so the report can show it. */
export type Kalla = {
	ursprung: Ursprung | null;
	parametrar: string[];
	kalla: string;
	not_: string;
	angivet: string;
};

/** Kalla.of: lenient, a malformed entry becomes an origin-less Kalla or
 * null, never an exception. Källmarkering must not be able to stop the calc. */
export function kallaOf(v: unknown): Kalla | null {
	if (typeof v === "string" && strip(v)) {
		return { ursprung: ursprungOf(v), parametrar: [], kalla: "", not_: "", angivet: plain(v) };
	}
	if (!isDict(v)) return null;
	const label = get(v, "ursprung");
	let params = get(v, "parametrar", get(v, "parameter_ids", []));
	if (typeof params === "string") params = params.replaceAll(";", ",").split(",");
	const list = Array.isArray(params) ? params : [];
	const or = (...xs: unknown[]) => xs.find(truthy) ?? xs[xs.length - 1];
	return {
		ursprung: ursprungOf(label),
		parametrar: list.filter((p) => plain(p)).map(plain),
		kalla: plain(or(get(v, "kalla"), get(v, "källa"), "")),
		not_: plain(or(get(v, "not"), get(v, "anmarkning"), "")),
		angivet: plain(truthy(label) ? label : ""),
	};
}

/** A driver's kallor object: field name -> Kalla. Unknown fields and
 * malformed entries are dropped; the check reports what is missing. */
export function kallorOf(v: unknown): Record<string, Kalla> {
	if (!isDict(v)) return {};
	const out: Record<string, Kalla> = {};
	for (const key of [...KALLFALT, ...VALFRIA_KALLFALT, ...RAMP_KALLFALT]) {
		const k = kallaOf(get(v, key));
		if (k !== null) out[key] = k;
	}
	return out;
}

// An emission pot's id in the kommunprofil's register (potter.toml). Written
// into the appendix and read back by the portfolio, so held to a form that
// cannot break a line.
export const POT_ID = /^[a-z0-9][a-z0-9_-]{0,40}$/;

/** A driver's pot, or null. A malformed id is dropped (the driver counts on
 * its own) rather than sending a computed result down the LLM fallback. */
export function potIdOf(v: unknown): string | null {
	if (typeof v !== "string") return null;
	const id = strip(v).toLowerCase();
	return POT_ID.test(id) ? id : null;
}

export type Scenario = "min" | "med" | "max";
export const SCENARIOS: readonly Scenario[] = ["min", "med", "max"];

/** A min/med/max (or low/med/high) band. */
export type Triple = { min: number; med: number; max: number };

export function triple(min: number, med: number, max: number): Triple {
	return { min, med, max };
}

/** Triple.of: a band from {min,med,max}, {low,med,high}, {min,medel,max} or
 * one number. */
export function tripleOf(v: unknown): Triple {
	if (isDict(v)) {
		let mid = get(v, "med", get(v, "medel"));
		let lo = get(v, "min", get(v, "low", mid));
		let hi = get(v, "max", get(v, "high", mid));
		// A band without a middle used to become med=0.0, and the engine reads
		// only .med for BAU and the headline: the midpoint of the band instead.
		if (mid === null) {
			if (lo === null && hi === null) throw new ValueError(`Triple saknar användbara värden: ${pyRepr(v)}`);
			mid = lo !== null && hi !== null ? (pyFloat(lo) + pyFloat(hi)) / 2.0 : lo !== null ? lo : hi;
		}
		lo = lo === null ? mid : lo;
		hi = hi === null ? mid : hi;
		return triple(pyFloat(lo), pyFloat(mid), pyFloat(hi));
	}
	const f = pyFloat(v);
	return triple(f, f, f);
}

export function tripleGet(t: Triple, scenario: Scenario): number {
	return t[scenario];
}

// "No catch-up year" for a scenario: a year the engine never reaches.
export const UNBOUNDED_YEAR = 9999;

// The years an analysis can be about. A year outside them is a slip ("24"
// for 2024) or an attack: the engine walks every year to the target year.
export const YEAR_MIN = 1950;
export const YEAR_MAX = 2200;

/** `year` if an analysis can be about it, else ValueError naming the field.
 * A bool is refused too: int(True) is 1. */
export function inYears(year: number | boolean, what: string): number {
	if (typeof year === "boolean" || !(YEAR_MIN <= year && year <= YEAR_MAX)) {
		throw new ValueError(`${what}=${pyStr(year)} ligger utanför ${YEAR_MIN} till ${YEAR_MAX}. Ett årtal skrivs med fyra siffror.`);
	}
	return year;
}

/** ramp.end_year, where a missing scenario means "unbounded": {"med": 2028}
 * says nothing about min or max, and filling them from med would delete the
 * spread end_year exists to express. */
export function endYearOf(v: unknown): Triple | null {
	if (v === null || v === undefined) return null;
	if (isDict(v)) {
		const pick = (...keys: string[]) => {
			for (const k of keys) {
				const x = get(v, k);
				if (x !== null) return endYear(x);
			}
			return UNBOUNDED_YEAR;
		};
		const t = triple(pick("min", "low"), pick("med", "medel"), pick("max", "high"));
		if (t.min === UNBOUNDED_YEAR && t.med === UNBOUNDED_YEAR && t.max === UNBOUNDED_YEAR) return null;
		return t;
	}
	const y = endYear(v);
	return triple(y, y, y);
}

/** One scenario's end year. Only the lower bound is checked: one far away
 * says "never", which is what a missing one says. */
export function endYear(v: unknown): number {
	const y = pyInt(v);
	if (typeof v === "boolean" || y < YEAR_MIN) {
		throw new ValueError(`ramp.end_year=${pyStr(v)} ligger före ${YEAR_MIN}. Ett årtal skrivs med fyra siffror.`);
	}
	return y;
}

const KIND_ALIAS: Readonly<Record<string, string>> = {
	årlig: "årlig",
	arlig: "årlig",
	löpande: "årlig",
	annual: "årlig",
	engång: "engång",
	engang: "engång",
	engångspost: "engång",
	engangspost: "engång",
	one_off: "engång",
	"one-off": "engång",
};

/** A driver's kind: "årlig" (default) or "engång". Throws on anything else,
 * so a misspelt one-off is never summed every year. */
export function kindOf(v: unknown): string {
	if (v === null || v === undefined || strip(pyStr(v)) === "") return "årlig";
	const key = strip(pyStr(v)).toLowerCase();
	const kind = Object.hasOwn(KIND_ALIAS, key) ? KIND_ALIAS[key] : undefined;
	if (kind === undefined) throw new ValueError(`Okänd drivartyp ${pyRepr(v)}; ska vara "årlig" eller "engång".`);
	return kind;
}

/** Implementation ramp-up: adoption goes 0 -> 1 between the two years. */
export type Ramp = {
	start_year: number;
	full_effect_year: number;
	profile: string; // linjär | s-formad | stegvis (step, stepwise read as stegvis)
	// Ex-post: the year after which BAU has caught up, per scenario. null =
	// the effect persists to the target year.
	end_year: Triple | null;
	// Decay: after full effect the effect halves every half_life years.
	half_life: Triple | null;
	// Share of the start year the action works (April = 0.75).
	first_year_share: number;
	// Share of the end year the action still works, per scenario.
	last_year_share: Triple | null;
};

export function adoption(ramp: Ramp, year: number, scenario: Scenario = "med"): number {
	if (ramp.end_year !== null && year > tripleGet(ramp.end_year, scenario)) return 0.0;
	let share = year === ramp.start_year ? ramp.first_year_share : 1.0;
	if (ramp.last_year_share !== null && lastYearShareApplies(ramp, year, scenario)) {
		share *= tripleGet(ramp.last_year_share, scenario);
	}
	if (year >= ramp.full_effect_year) return share * decay(ramp, year, scenario);
	return share * rampUp(ramp, year);
}

/** The share only changes anything when full effect comes at once: a ramp is
 * already 0 in its start year. */
export function firstYearShareUsed(ramp: Ramp): boolean {
	return ramp.first_year_share !== 1.0 && ramp.full_effect_year === ramp.start_year;
}

export function lastYearShareApplies(ramp: Ramp, year: number, scenario: Scenario): boolean {
	if (ramp.last_year_share === null || ramp.end_year === null) return false;
	const end = tripleGet(ramp.end_year, scenario);
	return year === end && end !== UNBOUNDED_YEAR && year !== ramp.start_year;
}

function decay(ramp: Ramp, year: number, scenario: Scenario): number {
	if (ramp.half_life === null || year <= ramp.full_effect_year) return 1.0;
	return pyPow(0.5, (year - ramp.full_effect_year) / tripleGet(ramp.half_life, scenario));
}

/** Share of full effect in a year before full_effect_year. */
function rampUp(ramp: Ramp, year: number): number {
	if (year >= ramp.full_effect_year) return 1.0;
	if (year <= ramp.start_year) return 0.0;
	const span = ramp.full_effect_year - ramp.start_year;
	if (span <= 0) return 1.0;
	const frac = (year - ramp.start_year) / span;
	// The prompts write 'Stegvis' and 'S-formad' with a capital letter, and
	// "step" starts with an s too: lower-case, and steg/step before s.
	const profile = strip(ramp.profile || "").toLowerCase();
	// Stepwise: one jump at the midpoint of the ramp.
	if (profile.startsWith("steg") || profile.startsWith("step")) return frac >= 0.5 ? 1.0 : 0.0;
	if (profile.startsWith("s")) return 1.0 / (1.0 + Math.exp(-((frac - 0.5) * 12.0)));
	return frac;
}

export type Driver = {
	name: string;
	baseline_year: number;
	a0: number;
	ef0: number;
	ramp: Ramp;
	a0_unit: string;
	ef0_unit: string;
	g_a: Triple;
	g_ef: Triple;
	delta_a: Triple;
	delta_ef: Triple;
	terr: number;
	cons: number;
	overlap: number;
	kallor: Record<string, Kalla>;
	// Share of the change this action caused, per scenario, applied to ΔE
	// before the climate factors. 1 = all of it.
	attribution: Triple;
	// "årlig": a yearly rate. "engång": a one-off quantity in the ramp's start
	// year only, with no BAU trend.
	kind: string;
	// Follow-up: the grant year that paid for exactly this driver.
	grant_year: number | null;
	// The emission pot (calc/portfolj) this driver works on.
	pot: string | null;
	// Equipment: lifetime in years and the year BAU caught up, per scenario.
	lifetime: Triple | null;
	catch_up: Triple | null;
	// "" the analysis set catch_up, "nyttan" the engine took the benefit's
	// end, "målåret" a follow-up capped it at the target year.
	catch_up_from: string;
	// Potential mode: equipment with a lifetime is written off evenly over it.
	write_off: boolean;
	// A0 × a0_scale is in the unit EF0 is per; EF0 × ef0_scale is per one of
	// it (calc/units conversion). 1 = no conversion.
	a0_scale: number;
	a0_scale_unit: string;
	a0_scale_from: string;
	ef0_scale: number;
	ef0_scale_unit: string;
	// The attribution band as written, when orientAttribution turned it.
	attribution_given: Triple | null;
	// ΔA and ΔEF as written, when unflipCost rewrote a one-off cost.
	flip_given: [Triple, Triple] | null;
};

export function oneOff(d: Driver): boolean {
	return d.kind === "engång";
}

/** +1 when the driver raises emissions in the scenario, -1 when it lowers
 * them, 0 when neither: the sign of (1 + ΔA)(1 + ΔEF) − 1 at full effect. */
export function direction(d: Driver, scenario: Scenario = "med"): number {
	const f = (1.0 + tripleGet(d.delta_a, scenario)) * (1.0 + tripleGet(d.delta_ef, scenario)) - 1.0;
	return Number(f > 1e-12) - Number(f < -1e-12);
}

/** The share of a one-off the action is charged with: the years of the
 * lifetime before BAU caught up, (catch-up + 1 − purchase year) / lifetime,
 * between 0 and 1. 1 without both, when BAU never catches up, for a benefit,
 * and for a driver that is written off (the engine spreads that instead). */
export function chargedShare(d: Driver, scenario: Scenario): number {
	if (!oneOff(d) || d.write_off || d.lifetime === null || d.catch_up === null || direction(d) <= 0) return 1.0;
	const cu = tripleGet(d.catch_up, scenario);
	if (cu >= UNBOUNDED_YEAR) return 1.0;
	const years = cu + 1 - d.ramp.start_year;
	return pyMin(1.0, pyMax(0.0, years / tripleGet(d.lifetime, scenario)));
}

/** Turn the attribution band of a driver that lowers emissions in every
 * scenario so that min, the cautious scenario, has the lowest share. The
 * band as written is kept for the warning. A driver that raises emissions
 * anywhere is left as written. */
export function orientAttribution(d: Driver): void {
	const a = d.attribution;
	if (SCENARIOS.every((sc) => direction(d, sc) < 0) && a.min > a.max) {
		d.attribution_given = a;
		d.attribution = triple(a.max, a.med, a.min);
	}
}

/** Count a one-off that adds a quantity as that quantity at its own factor,
 * never as more of the post at a lower factor: ΔA > 0 with ΔEF < 0 becomes
 * ΔA × (1 + ΔEF) and ΔEF 0, per scenario, so a cost never becomes a benefit.
 * An attribution band turned for a benefit goes back as written. */
export function unflipCost(d: Driver): void {
	if (!oneOff(d)) return;
	const da = d.delta_a;
	const de = d.delta_ef;
	const aNew: number[] = [];
	const eNew: number[] = [];
	for (const sc of SCENARIOS) {
		let a = tripleGet(da, sc);
		let e = tripleGet(de, sc);
		if (a > 0 && e < 0) {
			a = a * (1.0 + e);
			e = 0.0;
		}
		aNew.push(a);
		eNew.push(e);
	}
	const same = (xs: number[], t: Triple) => xs[0] === t.min && xs[1] === t.med && xs[2] === t.max;
	if (same(aNew, da) && same(eNew, de)) return;
	d.flip_given = [da, de];
	d.delta_a = triple(aNew[0] ?? 0, aNew[1] ?? 0, aNew[2] ?? 0);
	d.delta_ef = triple(eNew[0] ?? 0, eNew[1] ?? 0, eNew[2] ?? 0);
	if (d.attribution_given !== null) {
		d.attribution = d.attribution_given;
		d.attribution_given = null;
	}
}

function catchTypeOrValue<T>(f: () => T): T | null {
	try {
		return f();
	} catch (e) {
		if (e instanceof TypeError || e instanceof ValueError) return null;
		throw e;
	}
}

/** Driver.from_dict: a driver from the extracted JSON.
 *
 * A missing a0 or ef0 is refused rather than defaulted to zero: a confident
 * zero labelled deterministic is the worst result the tool can give. terr,
 * cons and overlap are required for the same reason. The range checks catch
 * unit slips (a delta of -10 for -10 %), not method choices. The caller
 * catches the refusal and falls back to the language model's calculation. */
export function driverFromDict(input: unknown): Driver {
	const d = dict(input);
	const name = plain(get(d, "name", "drivare"));
	for (const key of ["a0", "ef0"]) {
		if (get(d, key) === null) throw new ValueError(`Drivare ${repr(name)} saknar ${key}`);
		const f = pyFloat(d[key]);
		if (!(Number.isFinite(f) && pyFloat(d[key]) > 0)) {
			throw new ValueError(`Drivare ${repr(name)} har ${key}=${pyStr(d[key])}, måste vara > 0`);
		}
	}
	for (const key of ["terr", "cons", "overlap"]) {
		if (get(d, key) === null) {
			throw new ValueError(`Drivare ${repr(name)} saknar klimatfaktorn ${key}; den får inte gissas åt analysen`);
		}
	}

	const rampIn = get(d, "ramp");
	const r = truthy(rampIn) ? dict(rampIn) : {};
	const kind = kindOf(get(d, "kind", get(d, "typ")));
	let start = pyInt(get(r, "start_year", get(d, "baseline_year", 2023)));
	let full = pyInt(get(r, "full_effect_year", get(d, "target_year", 2030)));
	if (kind === "engång") {
		// One year, whole: the event year is the start year, nothing ramps.
		start = full = pyInt(get(d, "year", get(d, "ar", start)));
	}
	// The full-effect year has no upper bound: the engine never walks to it.
	start = inYears(start, `Drivare ${repr(name)}: ${kind === "engång" ? "year" : "ramp.start_year"}`);
	if (kind === "engång") full = start;
	const halfLife = get(r, "half_life", get(r, "halveringstid"));
	const share = get(r, "first_year_share", get(r, "andel_forsta_aret"));
	const lastShare = get(r, "last_year_share", get(r, "andel_sista_aret"));
	const grantYear = get(d, "grant_year", get(d, "bidragsar"));
	// Optional, so a lifetime that cannot be read ("5 år") is dropped rather
	// than sending the whole kalkyl to the language model's fallback.
	let lifetime = catchTypeOrValue(() => {
		const v = get(d, "lifetime", get(d, "livslangd", get(d, "livslängd")));
		return v === null ? null : tripleOf(v);
	});
	if (
		kind !== "engång" &&
		lifetime !== null &&
		![lifetime.min, lifetime.med, lifetime.max].every((v) => Number.isFinite(v) && v > 0)
	) {
		lifetime = null;
	}
	const catchUp = kind === "engång" ? catchTypeOrValue(() => endYearOf(get(r, "end_year", get(d, "end_year")))) : null;
	const drv: Driver = {
		name,
		baseline_year: inYears(pyInt(get(d, "baseline_year", 2023)), `Drivare ${repr(name)}: baseline_year`),
		a0: pyFloat(d.a0),
		ef0: pyFloat(d.ef0),
		a0_unit: plain(get(d, "a0_unit", "")),
		ef0_unit: plain(get(d, "ef0_unit", "kg CO2e/enhet")),
		ramp: {
			start_year: start,
			full_effect_year: full,
			profile: plain(get(r, "profile", "linjär")),
			end_year: kind === "engång" ? null : endYearOf(get(r, "end_year")),
			half_life: kind === "engång" || halfLife === null ? null : tripleOf(halfLife),
			first_year_share: kind === "engång" || share === null ? 1.0 : pyFloat(share),
			last_year_share: kind === "engång" || lastShare === null ? null : tripleOf(lastShare),
		},
		g_a: tripleOf(get(d, "g_a", 0.0)),
		g_ef: tripleOf(get(d, "g_ef", 0.0)),
		delta_a: tripleOf(get(d, "delta_a", 0.0)),
		delta_ef: tripleOf(get(d, "delta_ef", 0.0)),
		terr: pyFloat(d.terr),
		cons: pyFloat(d.cons),
		overlap: pyFloat(d.overlap),
		kallor: kallorOf(get(d, "kallor")),
		attribution: tripleOf(get(d, "attribution") === null ? 1.0 : d.attribution),
		kind,
		grant_year:
			grantYear === null || grantYear === ""
				? null
				: inYears(pyInt(grantYear), `Drivare ${repr(name)}: grant_year`),
		pot: potIdOf(get(d, "pot", get(d, "pott"))),
		lifetime,
		catch_up: catchUp,
		catch_up_from: "",
		write_off: false,
		a0_scale: 1.0,
		a0_scale_unit: "",
		a0_scale_from: "",
		ef0_scale: 1.0,
		ef0_scale_unit: "",
		attribution_given: null,
		flip_given: null,
	};
	checkRanges(drv);
	// A fault in the unit reading must not cost the calculation: the warning
	// step reports the same check failing (engine.sanityWarnings).
	let conv: units.Conversion | null;
	try {
		conv = units.conversion(drv.a0_unit, drv.ef0_unit);
	} catch {
		conv = null;
	}
	if (conv !== null) {
		if (conv.a0_factor !== 1.0) {
			drv.a0_scale = conv.a0_factor;
			drv.a0_scale_unit = conv.a0_to;
			drv.a0_scale_from = conv.a0_from;
		}
		if (conv.ef0_factor !== 1.0) {
			drv.ef0_scale = conv.ef0_factor;
			drv.ef0_scale_unit = conv.ef0_to;
		}
	}
	orientAttribution(drv);
	return drv;
}

function checkRanges(d: Driver): void {
	const bad = (what: string) => new ValueError(`Drivare ${repr(d.name)}: ${what}`);
	for (const key of ["delta_a", "delta_ef"] as const) {
		for (const sc of SCENARIOS) {
			const v = tripleGet(d[key], sc);
			if (!(Number.isFinite(v) && v >= -1.0)) {
				throw bad(`${key}.${sc}=${floatRepr(v)} är mindre än -1 (mer än -100 %). Andelar skrivs som -0.10, inte -10.`);
			}
		}
	}
	for (const key of ["g_a", "g_ef"] as const) {
		for (const sc of SCENARIOS) {
			const v = tripleGet(d[key], sc);
			if (!(-1.0 < v && v <= 1.0)) {
				throw bad(`${key}.${sc}=${floatRepr(v)} ligger utanför (-1, 1] per år. Årlig förändring skrivs som 0.02, inte 2.`);
			}
		}
	}
	for (const key of ["terr", "cons", "overlap"] as const) {
		const v = d[key];
		if (!(0.0 <= v && v <= 2.0)) throw bad(`${key}=${floatRepr(v)} ligger utanför [0, 2]; klimatfaktorer är andelar.`);
	}
	if (d.ramp.full_effect_year < d.ramp.start_year) {
		throw bad(`rampen når full effekt ${d.ramp.full_effect_year}, före start ${d.ramp.start_year}.`);
	}
	for (const sc of SCENARIOS) {
		const v = tripleGet(d.attribution, sc);
		if (!(0.0 <= v && v <= 1.0)) {
			throw bad(`attribution.${sc}=${floatRepr(v)} ligger utanför [0, 1]; den är en andel, 0.6 och inte 60.`);
		}
	}
	if (d.ramp.half_life !== null) {
		for (const sc of SCENARIOS) {
			const v = tripleGet(d.ramp.half_life, sc);
			if (!(Number.isFinite(v) && v > 0)) {
				throw bad(`ramp.half_life.${sc}=${floatRepr(v)}; halveringstiden är ett antal år > 0.`);
			}
		}
	}
	if (!(0.0 < d.ramp.first_year_share && d.ramp.first_year_share <= 1.0)) {
		throw bad(
			`ramp.first_year_share=${floatRepr(d.ramp.first_year_share)} ligger utanför (0, 1]; den är andelen av startåret som åtgärden verkar.`,
		);
	}
	if (d.ramp.last_year_share !== null) {
		for (const sc of SCENARIOS) {
			const v = tripleGet(d.ramp.last_year_share, sc);
			if (!(Number.isFinite(v) && 0.0 < v && v <= 1.0)) {
				throw bad(
					`ramp.last_year_share.${sc}=${floatRepr(v)} ligger utanför (0, 1]; den är andelen av slutåret (ramp.end_year) som åtgärden verkar.`,
				);
			}
		}
	}
	if (d.lifetime !== null) {
		for (const sc of SCENARIOS) {
			const v = tripleGet(d.lifetime, sc);
			if (!(Number.isFinite(v) && v > 0)) throw bad(`lifetime.${sc}=${floatRepr(v)}; livslängden är ett antal år > 0.`);
		}
	}
}

/** One year's money for a measure funded over several years. */
export type Grant = {
	year: number;
	amount: number; // kronor used that year (granted, when nothing was reported used)
};

export type CalcModel = {
	action_name: string;
	drivers: Driver[];
	target_year: number;
	key_years: number[];
	// Set by the caller from the request, never by the extraction.
	mode: Mode;
	// Follow-up: the last year counted as realised. null = the last start year.
	followup_year: number | null;
	// Follow-up of a measure funded over several years: what each year used.
	grants: Grant[];
	// Follow-up: posts that count the grant's own emissions, outside the result.
	spend_posts: Driver[];
};

/** CalcModel.from_dict. Like the Python, it sets target_year on each driver
 * dict in `input` that lacks one. */
export function calcModelFromDict(input: unknown, mode: unknown = POTENTIAL): CalcModel {
	const d = dict(input);
	const target = inYears(pyInt(get(d, "target_year", 2030)), "target_year");
	const given = (): unknown[] => {
		const v = get(d, "drivers", []);
		return Array.isArray(v) ? v : [];
	};
	for (const drv of given()) {
		if (!isDict(drv)) throw new AttributeError(`'${typeName(drv)}' object has no attribute 'setdefault'`);
		if (!Object.hasOwn(drv, "target_year")) drv.target_year = target;
	}
	const fy = get(d, "followup_year", get(d, "uppfoljningsar"));
	const m = modeOf(mode);
	let drivers = given().map(driverFromDict);
	let spend: Driver[] = [];
	if (m === UPPFOLJNING) {
		for (const x of drivers) unflipCost(x);
		spend = drivers.filter(isSpendPost);
		drivers = drivers.filter((x) => !isSpendPost(x));
		// An annual driver's lifetime in a follow-up is its end year.
		for (const x of drivers) if (!oneOff(x)) x.lifetime = null;
	} else {
		dropSameYearCatchUp(drivers);
	}
	inferCatchUp(drivers);
	if (m === UPPFOLJNING) writeOffTo(drivers, target);
	else writeOffInPotential(drivers);
	const keyYears = get(d, "key_years", [2026, target]);
	return {
		action_name: plain(get(d, "action_name", "Namnlös åtgärd")),
		target_year: target,
		key_years: (Array.isArray(keyYears) ? keyYears : []).map((y) => inYears(pyInt(y), "key_years")),
		drivers,
		mode: m,
		followup_year: fy === null || fy === "" ? null : inYears(pyInt(fy), "followup_year"),
		grants: grantsOf(get(d, "grants", get(d, "bidrag"))),
		spend_posts: spend,
	};
}

// "Pengarnas egna utsläpp": the grant amount × kg CO2e per krona. The money
// would have been spent by the municipality anyway, so in a follow-up such a
// post is not a driver; it is shown on its own row with at most this factor,
// a service-heavy spend factor.
export const SPEND_EF_PER_KR = 0.012;

/** A driver that counts money as the activity and raises emissions in some
 * scenario, not only medel. */
export function isSpendPost(drv: Driver): boolean {
	return units.isMoney(drv.a0_unit) && SCENARIOS.some((sc) => direction(drv, sc) > 0);
}

export type SpendPost = {
	name: string;
	kronor: number;
	ef_given: number;
	ef_used: number;
	ton: number;
	year: number;
	one_off: boolean;
};

/** The row a spend post is shown as: kronor, the factor given and the one
 * used (per krona), and tons. Per year for an annual post. */
export function spendPostOf(drv: Driver): SpendPost {
	const kr = drv.a0 * (units.kronorPerUnit(drv.a0_unit) || 1.0);
	// The factor per krona from its own unit, else per the activity's unit.
	const given = drv.ef0 / (units.ef0Kronor(drv.ef0_unit) || units.kronorPerUnit(drv.a0_unit) || 1.0);
	const used = pyMin(given, SPEND_EF_PER_KR);
	return {
		name: drv.name,
		kronor: kr,
		ef_given: given,
		ef_used: used,
		ton: (kr * used) / 1000.0,
		year: drv.ramp.start_year,
		one_off: oneOff(drv),
	};
}

/** Give a one-off with a lifetime but no catch-up year the latest end year
 * among the annual drivers that lower emissions, per scenario: the
 * equipment was brought forward by the same years. Left unset when no such
 * driver ends in any scenario. */
export function inferCatchUp(drivers: Driver[]): void {
	const benefits = drivers.filter((x) => !oneOff(x) && direction(x) < 0);
	if (benefits.length === 0) return;
	const ends = SCENARIOS.map((sc) =>
		pyMax(...benefits.map((b) => (b.ramp.end_year !== null ? tripleGet(b.ramp.end_year, sc) : UNBOUNDED_YEAR))),
	);
	if (ends.every((e) => e >= UNBOUNDED_YEAR)) return;
	for (const x of drivers) {
		if (oneOff(x) && x.lifetime !== null && x.catch_up === null && direction(x) > 0) {
			x.catch_up = triple(ends[0] ?? UNBOUNDED_YEAR, ends[1] ?? UNBOUNDED_YEAR, ends[2] ?? UNBOUNDED_YEAR);
			x.catch_up_from = "nyttan";
		}
	}
}

/** In a potential analysis, forget a one-off's catch-up year when it is not
 * later than the purchase year (medel): there it has meant "the post exists
 * that year only". inferCatchUp may then give it the benefit's end. */
export function dropSameYearCatchUp(drivers: Driver[]): void {
	for (const x of drivers) {
		if (oneOff(x) && x.catch_up !== null && x.catch_up.med <= x.ramp.start_year) {
			x.catch_up = null;
			x.catch_up_from = "";
		}
	}
}

/** Mark the drivers a potential analysis writes off: those with a lifetime
 * that raise emissions (medel), annual or one-off. */
export function writeOffInPotential(drivers: Driver[]): void {
	for (const x of drivers) x.write_off = x.lifetime !== null && direction(x) > 0;
}

/** In a follow-up, charge equipment only for the years of its lifetime
 * within the window: the catch-up year is capped at the target year, and
 * equipment without one gets the target year. catch_up_from becomes
 * "målåret" when the cap set medel. */
export function writeOffTo(drivers: Driver[], targetYear: number): void {
	for (const x of drivers) {
		if (!(oneOff(x) && x.lifetime !== null && direction(x) > 0)) continue;
		const given = x.catch_up ?? triple(UNBOUNDED_YEAR, UNBOUNDED_YEAR, UNBOUNDED_YEAR);
		const capped = triple(pyMin(given.min, targetYear), pyMin(given.med, targetYear), pyMin(given.max, targetYear));
		if (capped.min === given.min && capped.med === given.med && capped.max === given.max) continue;
		if (given.med > targetYear) x.catch_up_from = "målåret";
		x.catch_up = capped;
	}
}

/** The extraction's grant list. Throws on a negative amount or a list that
 * sums to zero, since either would divide the benefit wrongly. Two rows for
 * the same year become one. */
export function grantsOf(v: unknown): Grant[] {
	if (!truthy(v)) return [];
	if (!Array.isArray(v)) throw new ValueError("grants ska vara en lista med {year, amount}.");
	const out: Grant[] = [];
	for (const g of v) {
		if (!isDict(g)) throw new ValueError(`Bidragsrad ${pyRepr(g)} ska vara {year, amount}.`);
		const year = get(g, "year", get(g, "ar"));
		const given = get(g, "amount", get(g, "belopp"));
		if (year === null || given === null) throw new ValueError(`Bidragsrad ${pyRepr(g)} saknar year eller amount.`);
		const amount = pyFloat(given);
		if (!(Number.isFinite(amount) && amount >= 0)) throw new ValueError(`Bidragsrad ${pyRepr(g)}: beloppet måste vara >= 0.`);
		out.push({ year: inYears(pyInt(year), "Bidragsrad: year"), amount });
	}
	if (pySum(out.map((g) => g.amount)) <= 0) {
		throw new ValueError("Bidragsraderna summerar till 0 kr; fördelningen går inte att räkna.");
	}
	const perYear = new Map<number, number>();
	for (const g of out) perYear.set(g.year, (perYear.get(g.year) ?? 0.0) + g.amount);
	return [...perYear].sort((a, b) => a[0] - b[0]).map(([year, amount]) => ({ year, amount }));
}
