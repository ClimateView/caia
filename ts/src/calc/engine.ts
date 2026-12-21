// Port of next/src/caia/calc/engine.py. Deterministic emission-reduction
// engine: given a CalcModel, ΔE per driver, scenario and year, the totals,
// and the text the kalkyl step and the report carry. No model, no I/O.
//
// All emissions are in ton CO2e/year (kg ÷ 1000).
//
// The Python logs a failure of the unit check, the bearing check and the
// inverted-input check and goes on without that text. This port has no
// logger: it goes on the same way, silently.

import { UPPFOLJNING } from "../mode.ts";
import {
	D,
	decimal,
	fixed,
	grouped,
	intText,
	isdigit,
	pyMax,
	pyMin,
	pyPow,
	pyRound,
	pySum,
	rstrip,
	S,
	splitOnce,
	strip,
	stripChars,
	words,
} from "../py.ts";
import {
	adoption,
	type CalcModel,
	chargedShare,
	direction,
	type Driver,
	firstYearShareUsed,
	lastYearShareApplies,
	oneOff,
	type Scenario,
	SCENARIOS,
	spendPostOf,
	type Triple,
	triple,
	tripleGet,
	UNBOUNDED_YEAR,
} from "./schema.ts";
import * as units from "./units.ts";

export const KG_PER_TON = 1000.0;

// "Medel effekt/år" is the mean over these years whatever the target year: a
// method choice that follows the plan period, named wherever the number is
// shown. Not the headline in potential mode since 2026-10-13: that is the
// target year.
export const AVG_WINDOW = [2026, 2030] as const;

export type YearResult = {
	year: number;
	e_bau: number; // ton CO2e/year, BAU
	e_action: number; // ton CO2e/year, with action
	basis: number; // ΔE before climate factors (e_bau - e_action)
	terr: number;
	cons: number;
	overlap: number; // overlap magnitude removed
	net: number; // terr + cons - overlap
	// The intermediate steps, so the appendix prints the numbers used.
	a_bau: number;
	ef_bau: number;
	adoption: number;
	d_a: number; // ΔA × adoption
	d_ef: number; // ΔEF × adoption
	attribution: number;
	charged: number;
	// ΔE this year before a write-off; equal to basis otherwise.
	before_write_off: number;
};

type Sums = { terr: number; cons: number; net: number };

export type DriverRow = {
	name: string;
	years: Record<number, YearResult>;
	cumulative_net: number;
	avg_net: number;
	avg_2026_2030_net: number;
	realised_net?: number;
	remaining_net?: number;
};

export type Total = {
	cumulative_net: number;
	cumulative_terr: number;
	cumulative_cons: number;
	avg_net: number;
	avg_terr: number;
	avg_cons: number;
	avg_2026_2030_net: number;
	avg_2026_2030_terr: number;
	avg_2026_2030_cons: number;
	realised_net?: number;
	remaining_net?: number;
	years: Record<number, Sums>;
	avg_window: [number, number];
};

export type Headline = { terr: number; cons: number; net: number; year?: number };

export type Allocation = {
	year: number | null;
	amount: number | null;
	share: number;
	min: number;
	med: number;
	max: number;
};

export type Result = {
	min: { per_driver: DriverRow[]; total: Total };
	med: { per_driver: DriverRow[]; total: Total };
	max: { per_driver: DriverRow[]; total: Total };
	headline?: Headline;
	followup_year?: number;
	allocation?: Allocation[];
};

// dict[key], which raises KeyError when the year was not computed.
function at<T>(byYear: Record<number, T>, year: number): T {
	const v = byYear[year];
	if (v === undefined) throw new Error(String(year));
	return v;
}

function first<T>(xs: readonly T[]): T {
	const v = xs[0];
	if (v === undefined) throw new Error("list index out of range");
	return v;
}

function last<T>(xs: readonly T[]): T {
	const v = xs[xs.length - 1];
	if (v === undefined) throw new Error("list index out of range");
	return v;
}

function range(start: number, stop: number): number[] {
	const out: number[] = [];
	for (let y = start; y < stop; y++) out.push(y);
	return out;
}

/** One driver, one scenario, one year: flowYear, and for a driver that is
 * written off its ΔE spread evenly over the lifetime. A year carries
 * 1/lifetime of what was bought in each year of the lifetime before it,
 * itself included, and the rest of a lifetime that is no whole number of
 * years; a one-off only up to its catch-up year. */
export function driverYear(drv: Driver, scenario: Scenario, year: number): YearResult {
	const r = flowYear(drv, scenario, year);
	if (!drv.write_off || drv.lifetime === null) return r;
	const life = tripleGet(drv.lifetime, scenario);
	const lastYear = oneOff(drv) && drv.catch_up !== null ? tripleGet(drv.catch_up, scenario) : null;
	let basis = 0.0;
	if (lastYear === null || year <= lastYear) {
		for (let k = 0; k < year - drv.ramp.start_year + 1; k++) {
			const w = writeOffShare(life, k);
			if (w <= 0.0) break;
			basis += w * (k === 0 ? r.basis : flowYear(drv, scenario, year - k).basis);
		}
	}
	const [terr, cons, overlap, net] = factored(drv, basis);
	return { ...r, basis, terr, cons, overlap, net };
}

/** The share of a purchase written off in year k of its lifetime (0 = the
 * purchase year): 1/lifetime in each whole year, then the rest, then 0. */
export function writeOffShare(lifetime: number, k: number): number {
	const whole = Math.floor(lifetime);
	if (k < whole) return 1.0 / lifetime;
	if (k === whole) return (lifetime - whole) / lifetime;
	return 0.0;
}

/** Territorial, consumption, overlap and net from ΔE. */
export function factored(drv: Driver, basis: number): [number, number, number, number] {
	const terr = basis * drv.terr;
	const cons = basis * drv.cons;
	// Removed so the same reduction is not counted twice.
	let overlap = pyMin(Math.abs(basis * drv.overlap), Math.abs(terr), Math.abs(cons));
	overlap = basis >= 0 ? overlap : -overlap;
	return [terr, cons, overlap, terr + cons - overlap];
}

/** One driver, one scenario, one year, charged the year it happens. BAU
 * uses the medel trend; the action effect varies by scenario. */
export function flowYear(drv: Driver, scenario: Scenario, year: number): YearResult {
	const a0 = drv.a0 * drv.a0_scale;
	const ef0 = drv.ef0 * drv.ef0_scale;
	let aBau: number;
	let efBau: number;
	let adopted: number;
	if (oneOff(drv)) {
		// A one-off quantity exists in its own year only, without a trend.
		aBau = year === drv.ramp.start_year ? a0 : 0.0;
		efBau = ef0;
		adopted = year === drv.ramp.start_year ? 1.0 : 0.0;
	} else {
		const dt = year - drv.baseline_year;
		// BAU is the shared reference across action scenarios.
		aBau = a0 * pyPow(1.0 + drv.g_a.med, dt);
		efBau = ef0 * pyPow(1.0 + drv.g_ef.med, dt);
		adopted = adoption(drv.ramp, year, scenario);
	}
	const eBauKg = aBau * efBau;
	const dA = tripleGet(drv.delta_a, scenario) * adopted;
	const dEf = tripleGet(drv.delta_ef, scenario) * adopted;
	const aAct = aBau * (1.0 + dA);
	const efAct = efBau * (1.0 + dEf);
	const eActKg = aAct * efAct;
	const attribution = tripleGet(drv.attribution, scenario);
	const charged = chargedShare(drv, scenario);
	// Positive = reduction. Attribution scales the change, never BAU, and so
	// does the brought-forward share of a one-off.
	const basis = ((eBauKg - eActKg) / KG_PER_TON) * attribution * charged;
	const [terr, cons, overlap, net] = factored(drv, basis);
	return {
		year,
		e_bau: eBauKg / KG_PER_TON,
		e_action: eActKg / KG_PER_TON,
		basis,
		terr,
		cons,
		overlap,
		net,
		a_bau: aBau,
		ef_bau: efBau,
		adoption: adopted,
		d_a: dA,
		d_ef: dEf,
		attribution,
		charged,
		before_write_off: basis,
	};
}

/** The cumulative window: earliest ramp start (spend posts included) to the
 * target year. Never empty: a ramp after the target year still yields
 * [target_year], which sums to zero. */
export function cumYears(model: CalcModel): number[] {
	const starts = [...model.drivers, ...model.spend_posts].map((d) => d.ramp.start_year);
	const start = pyMin(starts.length > 0 ? pyMin(...starts) : model.target_year, model.target_year);
	return range(start, model.target_year + 1);
}

/** The years "medel effekt/år" averages over: AVG_WINDOW in potential mode,
 * the cumulative window in a follow-up, so the average and the total
 * describe the same years. */
export function avgYears(model: CalcModel): number[] {
	if (model.mode === UPPFOLJNING) return cumYears(model);
	return range(AVG_WINDOW[0], AVG_WINDOW[1] + 1);
}

/** The last year counted as realised in a follow-up: the stated one, else
 * the last grant year, else the last year an annual driver starts. */
export function followupYear(model: CalcModel): number {
	if (model.followup_year !== null) return model.followup_year;
	if (model.grants.length > 0) return pyMax(...model.grants.map((g) => g.year));
	const annual = model.drivers.filter((d) => !oneOff(d)).map((d) => d.ramp.start_year);
	if (annual.length > 0) return pyMax(...annual);
	if (model.drivers.length > 0) return pyMax(...model.drivers.map((d) => d.ramp.start_year));
	return model.target_year;
}

function sumNet(model: CalcModel, scenario: Scenario, year: number): number {
	return pySum(model.drivers.map((drv) => driverYear(drv, scenario, year).net));
}

/** The full computation, per scenario: per driver and in total, the key
 * years, the cumulative window and the averages, plus 'headline': medel's
 * terr/cons/net in the target year (potential, with 'year') or the average
 * per year over avgYears (follow-up). Follow-up mode adds realised_net and
 * remaining_net per scenario total, and 'followup_year' and 'allocation'. */
export function compute(model: CalcModel): Result {
	const years = [...new Set([...model.key_years, model.target_year])].sort((a, b) => a - b);
	const cum = cumYears(model);
	const window = avgYears(model);
	const planWindow = range(AVG_WINDOW[0], AVG_WINDOW[1] + 1);
	const followUp = model.mode === UPPFOLJNING;
	const fy = followupYear(model);

	const mean = (drv: Driver, sc: Scenario, attr: "net" | "terr" | "cons", ys: number[]) =>
		pySum(ys.map((y) => driverYear(drv, sc, y)[attr])) / ys.length;

	const perScenario = (sc: Scenario) => {
		const perDriver: DriverRow[] = [];
		const totalYears: Record<number, Sums> = {};
		for (const y of years) totalYears[y] = { terr: 0.0, cons: 0.0, net: 0.0 };
		const total: Total = {
			cumulative_net: 0.0,
			cumulative_terr: 0.0,
			cumulative_cons: 0.0,
			avg_net: 0.0,
			avg_terr: 0.0,
			avg_cons: 0.0,
			avg_2026_2030_net: 0.0,
			avg_2026_2030_terr: 0.0,
			avg_2026_2030_cons: 0.0,
			years: totalYears,
			avg_window: [first(window), last(window)],
		};
		if (followUp) {
			total.realised_net = 0.0;
			total.remaining_net = 0.0;
		}
		for (const drv of model.drivers) {
			const yres: Record<number, YearResult> = {};
			for (const y of years) yres[y] = driverYear(drv, sc, y);
			const cumNet = pySum(cum.map((y) => driverYear(drv, sc, y).net));
			const row: DriverRow = {
				name: drv.name,
				years: yres,
				cumulative_net: cumNet,
				avg_net: mean(drv, sc, "net", window),
				avg_2026_2030_net: mean(drv, sc, "net", planWindow),
			};
			for (const y of years) {
				const t = at(totalYears, y);
				const r = at(yres, y);
				t.terr += r.terr;
				t.cons += r.cons;
				t.net += r.net;
			}
			total.cumulative_net += cumNet;
			total.cumulative_terr += pySum(cum.map((y) => driverYear(drv, sc, y).terr));
			total.cumulative_cons += pySum(cum.map((y) => driverYear(drv, sc, y).cons));
			total.avg_net += mean(drv, sc, "net", window);
			total.avg_2026_2030_net += mean(drv, sc, "net", planWindow);
			total.avg_terr += mean(drv, sc, "terr", window);
			total.avg_2026_2030_terr += mean(drv, sc, "terr", planWindow);
			total.avg_cons += mean(drv, sc, "cons", window);
			total.avg_2026_2030_cons += mean(drv, sc, "cons", planWindow);
			if (followUp) {
				const realised = pySum(cum.filter((y) => y <= fy).map((y) => driverYear(drv, sc, y).net));
				row.realised_net = realised;
				row.remaining_net = cumNet - realised;
				total.realised_net = (total.realised_net ?? 0) + realised;
				total.remaining_net = (total.remaining_net ?? 0) + row.remaining_net;
			}
			perDriver.push(row);
		}
		return { per_driver: perDriver, total };
	};

	const out: Result = { min: perScenario("min"), med: perScenario("med"), max: perScenario("max") };
	const med = out.med.total;
	if (followUp) {
		// A follow-up is judged over its own years, so the average stays.
		out.headline = { terr: pyRound(med.avg_terr, 1), cons: pyRound(med.avg_cons, 1), net: pyRound(med.avg_net, 1) };
	} else {
		// The reduction in the target year: a climate target is set for one
		// year. 'year' says which; a headline without it is an average.
		const ty = model.target_year;
		const y = at(med.years, ty);
		out.headline = { terr: pyRound(y.terr, 1), cons: pyRound(y.cons, 1), net: pyRound(y.net, 1), year: ty };
	}
	if (followUp) {
		out.followup_year = fy;
		out.allocation = allocate(model, out);
	}
	return out;
}

export const SERIES_MAX_YEARS = 80;

/** Net benefit per year and scenario, every year from the earliest of the
 * cumulative and averaging windows to the later of the target year and the
 * window's end, for the page's year-by-year chart. */
export function yearSeries(model: CalcModel): { years: number[] } & Record<Scenario, number[]> {
	const window = avgYears(model);
	const cum = cumYears(model);
	const lastYear = pyMax(model.target_year, last(window));
	const firstYear = pyMax(pyMin(first(cum), first(window)), lastYear - SERIES_MAX_YEARS + 1);
	const years = range(firstYear, lastYear + 1);
	const series = (sc: Scenario) => years.map((y) => sumNet(model, sc, y));
	return { years, min: series("min"), med: series("med"), max: series("max") };
}

/** The cumulative net benefit per grant year, for a measure funded over
 * several years and analysed as one. A driver tagged with a grant year goes
 * to that year whole; the rest is shared in proportion to the money each
 * year used. Without grant rows, untagged drivers stay in one row, year
 * null. No grant rows and at most one tagged year: nothing to divide. */
export function allocate(model: CalcModel, result: Result): Allocation[] {
	const tagged = new Set(model.drivers.filter((d) => d.grant_year !== null).map((d) => d.grant_year));
	if (model.grants.length === 0 && tagged.size < 2) return [];
	const totalKr = pySum(model.grants.map((g) => g.amount));
	const rows = new Map<number | null, Allocation>();
	const row = (year: number | null): Allocation => {
		let r = rows.get(year);
		if (r === undefined) {
			const amount = model.grants.find((g) => g.year === year)?.amount ?? null;
			r = { year, amount, share: 0.0, min: 0.0, med: 0.0, max: 0.0 };
			rows.set(year, r);
		}
		return r;
	};
	for (const g of model.grants) row(g.year).share = g.amount / totalKr;
	for (const sc of SCENARIOS) {
		const perDriver = result[sc].per_driver;
		model.drivers.slice(0, perDriver.length).forEach((drv, i) => {
			const net = perDriver[i]?.cumulative_net ?? 0;
			if (drv.grant_year !== null) row(drv.grant_year)[sc] += net;
			else if (model.grants.length > 0) {
				for (const g of model.grants) row(g.year)[sc] += (net * g.amount) / totalKr;
			} else row(null)[sc] += net;
		});
	}
	const key = (r: Allocation): [number, number] => [r.year === null ? 1 : 0, r.year || 0];
	return [...rows.values()].sort((a, b) => {
		const [a0, a1] = key(a);
		const [b0, b1] = key(b);
		return a0 - b0 || a1 - b1;
	});
}

/** Tons for the kalkyl text: one decimal below 10 ton, else whole tons with
 * space thousands; decimal comma. */
export function fmt(n: number): string {
	if (Math.abs(n) < 10 && pyRound(n, 1) !== 0) return fixed(n, 1).replace(".", ",");
	return intText(n).replaceAll(",", " ");
}

/** Whether the driver changes anything this year in the medel scenario,
 * the test driverYear makes without the BAU powers: asked about years the
 * result never computes, a year far out must not overflow. */
export function works(drv: Driver, year: number): boolean {
	if (drv.delta_a.med === 0 && drv.delta_ef.med === 0) return false;
	if (oneOff(drv)) return year === drv.ramp.start_year;
	return adoption(drv.ramp, year, "med") !== 0;
}

/** The years among `years` in which some driver works (medel). */
export function effectYears(model: CalcModel, years: readonly number[]): number[] {
	return years.filter((y) => model.drivers.some((drv) => works(drv, y)));
}

// How far past its start year a driver's ramp is searched year by year.
const RAMP_SCAN = 100;

/** The first year the action changes anything (medel), or null. A driver
 * not working by its full-effect year never will; the search is capped, the
 * full-effect year itself always tried. */
export function firstEffectYear(model: CalcModel): number | null {
	const firsts: number[] = [];
	for (const drv of model.drivers) {
		const start = drv.ramp.start_year;
		const full = pyMax(start, drv.ramp.full_effect_year);
		for (const y of [...range(start, pyMin(full, start + RAMP_SCAN) + 1), full]) {
			if (works(drv, y)) {
				firsts.push(y);
				break;
			}
		}
	}
	return firsts.length > 0 ? pyMin(...firsts) : null;
}

export function factor(f: number): string {
	return intText(f).replaceAll(",", " ");
}

/** An amount and its unit; "2 000 × 100 kg" when the unit starts with a
 * number, so that it never reads as one number. */
export function qty(x: number, unit: string): string {
	return isdigit([...unit].slice(0, 1).join("")) ? `${num(x)} × ${unit}` : `${num(x)} ${unit}`;
}

/** One warning per driver whose A0 and EF0 units do not fit together: the
 * engine reads A0 × EF0 as kg CO2e, and nothing else compares the two units.
 * The rules are in calc/units; this writes them in words. */
export function unitWarnings(model: CalcModel): string[] {
	const out: string[] = [];
	model.drivers.forEach((d, i) => {
		const who = `drivare ${i + 1} (${d.name})`;
		const conv = d.a0_scale !== 1.0 || d.ef0_scale !== 1.0 ? units.conversion(d.a0_unit, d.ef0_unit) : null;
		const m = conv !== null ? conv.mismatch : units.plainMismatch(d.a0_unit, d.ef0_unit);
		if (conv !== null && (m === null || m.kind === "prefix")) {
			// Converted by the engine: say what was done, and how wrong it is
			// if the number had already been converted.
			const done: string[] = [];
			if (d.a0_scale !== 1.0) {
				done.push(`aktiviteten: ${qty(d.a0, d.a0_scale_from)} = ${qty(d.a0 * d.a0_scale, d.a0_scale_unit)}`);
			}
			if (d.ef0_scale !== 1.0) {
				done.push(`utsläppsfaktorn: ${num(d.ef0)} ${d.ef0_unit} = ${sig(d.ef0 * d.ef0_scale, 3)} ${d.ef0_scale_unit}`);
			}
			const total = d.a0_scale * d.ef0_scale;
			out.push(
				`VARNING: enheterna går inte ihop för ${who}: aktiviteten är i ${conv.a0_from}, ` +
					`men utsläppsfaktorn gäller per ${conv.ef0_per}. Kalkylen har räknat om ` +
					`${done.join(" och ")}. Stämmer enheterna i underlaget är resultatet rätt nu. Var ` +
					"talet redan omräknat men enheten fel angiven, är resultatet fel med en faktor " +
					`${factor(pyMax(total, 1 / total))}; kontrollera aktiviteten (A0) och ` +
					"utsläppsfaktorn (EF0) under Indata per drivare.",
			);
		} else if (m !== null) {
			let tail: string;
			if (m.kind === "prefix") tail = `Resultatet kan vara fel med en faktor ${factor(m.factor ?? 0)}.`;
			else if (m.kind === "quantity") tail = "Det ena går inte att räkna om till det andra, så resultatet kan vara helt fel.";
			else tail = "Resultatet kan vara helt fel.";
			if (d.a0_scale !== 1.0) {
				// A size word is still converted ("tusen handlare").
				tail += ` Kalkylen har räknat om aktiviteten: ${qty(d.a0, d.a0_scale_from)} = ${qty(d.a0 * d.a0_scale, d.a0_scale_unit)}.`;
			}
			out.push(
				`VARNING: enheterna går inte ihop för ${who}: aktiviteten är i ${m.a0}, men ` +
					`utsläppsfaktorn gäller per ${m.ef0}. ${tail} Kontrollera aktiviteten (A0) och ` +
					"utsläppsfaktorn (EF0) under Indata per drivare.",
			);
		}
		const n = units.numeratorMismatch(d.ef0_unit);
		if (n !== null) {
			out.push(
				`VARNING: utsläppsfaktorn för ${who} är angiven i ${n.ef0} CO2e, men ` +
					"kalkylen räknar den som kg CO2e. Resultatet kan vara fel med en faktor " +
					`${factor(n.factor)}. Kontrollera utsläppsfaktorn (EF0) under Indata ` +
					"per drivare.",
			);
		}
	});
	return out;
}

/** Checks the rapport and QA steps, and the page, show next to the numbers:
 * units that do not fit, a negative medel on a measure meant to cut
 * emissions, a collapsed min = max band, no effect at all, an effect
 * outside the years counted, an effect in fewer than half the window's
 * years, and scenarios out of order. None is an engine error; all must be
 * visible. */
export function sanityWarnings(result: Result, model: CalcModel | null = null): string[] {
	const out: string[] = [];
	const med = result.med.total;
	if (model !== null) {
		// First: a unit error makes every other number wrong as well. Text
		// only, so a fault in it must not cost the computed result.
		try {
			out.push(...unitWarnings(model));
		} catch {}
		out.push(...symmetryNotes(model));
		if (model.drivers.length > 0 && model.drivers.every((d) => d.delta_a.med === 0 && d.delta_ef.med === 0)) {
			out.push(
				"VARNING: ingen drivare har någon effekt i medelscenariot (alla delta är 0). " +
					"Resultatet 0 betyder att effekten inte nådde kalkylen, inte att åtgärden saknar effekt.",
			);
		}
		for (const d of model.drivers) {
			if (oneOff(d) && d.ramp.start_year > model.target_year) {
				out.push(
					`OBS: engångsposten ${d.name} (${d.ramp.start_year}) ligger efter målåret ` +
						`${model.target_year} och räknas inte.`,
				);
			}
			// A catch-up year at or before the purchase charges that scenario
			// with at most one year of the lifetime. Medel is dropped in
			// potential mode (dropSameYearCatchUp); min or max alone is said.
			if (oneOff(d) && d.catch_up !== null && d.lifetime !== null && direction(d) > 0) {
				const catchUp = d.catch_up;
				const early = (
					[
						["min", "min"],
						["med", "medel"],
						["max", "max"],
					] as const
				)
					.filter(([sc]) => tripleGet(catchUp, sc) <= d.ramp.start_year)
					.map(([, n]) => n);
				if (early.length > 0) {
					out.push(
						`OBS: engångsposten ${d.name}: ikapp-året i ${early.join(" och ")} ` +
							`är inte senare än inköpsåret ${d.ramp.start_year}, så posten belastar ` +
							`${early.length === 1 ? "det scenariot" : "de scenarierna"} med högst ` +
							"ett år av livslängden. Kontrollera ikapp-åren under Indata per drivare.",
					);
				}
			} else if (!oneOff(d) && d.ramp.first_year_share !== 1.0 && !firstYearShareUsed(d.ramp)) {
				out.push(
					`OBS: ${d.name}: andelen av startåret (${num(d.ramp.first_year_share * 100)} %) ` +
						`används inte, eftersom effekten trappas upp från noll ${d.ramp.start_year}. ` +
						"Den gäller bara när full effekt kommer direkt.",
				);
			}
			const endYear = d.ramp.end_year;
			if (
				!oneOff(d) &&
				d.ramp.last_year_share !== null &&
				!(endYear !== null && SCENARIOS.some((sc) => lastYearShareApplies(d.ramp, tripleGet(endYear, sc), sc)))
			) {
				out.push(
					`OBS: ${d.name}: andelen av slutåret används inte, eftersom drivaren ` +
						"saknar slutår (ramp.end_year) eller slutar samma år som den börjar.",
				);
			}
		}
		const grantYears = new Set(model.grants.map((g) => g.year));
		for (const d of model.drivers) {
			if (grantYears.size > 0 && d.grant_year !== null && !grantYears.has(d.grant_year)) {
				out.push(
					`OBS: ${d.name} är märkt med bidragsår ${d.grant_year}, men det året finns ` +
						"inte bland bidragsraderna. Nyttan står på en egen rad utan belopp.",
				);
			}
		}
		const [loY, hiY] = AVG_WINDOW;
		const ty = model.target_year;
		// Measured on the ramp, not on the result: a zero can also come from
		// attribution or the climate factors, and that is not about years.
		const counted = [...new Set([...avgYears(model), ...cumYears(model)])].sort((a, b) => a - b);
		const hasEffect = model.drivers.some((d) => d.delta_a.med !== 0 || d.delta_ef.med !== 0);
		const outside = hasEffect && effectYears(model, counted).length === 0;
		if (outside) {
			const firstYear = firstEffectYear(model);
			if (firstYear === null) {
				out.push(
					"OBS: medel effekt/år och kumulativt blir båda 0, eftersom åtgärden inte " +
						"har effekt något år: startår, år för full effekt och slutår ger " +
						"tillsammans ingen verkan. Kontrollera åren under Indata per drivare.",
				);
			} else if (model.mode === UPPFOLJNING) {
				out.push(
					`OBS: åtgärden har effekt först ${firstYear}. Det är efter målåret ${ty}, så ` +
						"inget räknas in i medel effekt/år eller kumulativt. Båda blir 0. Nollan " +
						"betyder att effekten faller utanför de år som räknas, inte att åtgärden " +
						"saknar effekt.",
				);
			} else {
				out.push(
					`OBS: åtgärden har effekt först ${firstYear}. Det är efter målåret ${ty}, så ` +
						`inget räknas in i kumulativt, och utanför ${loY}–${hiY}, så inget räknas ` +
						"in i medel effekt/år. Båda blir 0. Nollan betyder att effekten faller " +
						"utanför de år som räknas, inte att åtgärden saknar effekt.",
				);
			}
		}
		// In follow-up mode the average runs over the cumulative years, so
		// neither window note can be true there.
		if (!(model.mode === UPPFOLJNING || outside) && Math.abs(med.avg_net) < 1e-9 && Math.abs(med.cumulative_net) > 1e-9) {
			out.push(
				`OBS: medel effekt/år räknas över ${loY}–${hiY} och blir 0 här, eftersom ` +
					`effekten ligger utanför de åren. Se kumulativt till ${model.target_year}.`,
			);
		}
		// When the action works in fewer than half the window's years, most
		// of what is averaged is zeros. Potential only.
		if (model.mode !== UPPFOLJNING && hasEffect) {
			const plan = range(loY, hiY + 1);
			const working = effectYears(model, plan);
			if (working.length > 0 && 2 * working.length < plan.length) {
				out.push(
					`OBS: medel effekt/år delas på ${plan.length} år (${loY}–${hiY}), men ` +
						`åtgärden har effekt bara ${working.length} av dem ` +
						`(${working.join(", ")}). De övriga räknas som noll, så ` +
						"medlet är lågt jämfört med effekten de år åtgärden verkar. Läs det " +
						"tillsammans med startåret och det kumulativa talet.",
				);
			}
		}
	}
	// The headline names its year only in potential mode, where it is the target year.
	const headYear = result.headline?.year;
	const targetNet = headYear !== undefined && Object.hasOwn(med.years, headYear) ? at(med.years, headYear).net : 0.0;
	if (med.avg_net < 0 || med.cumulative_net < 0 || targetNet < 0) {
		out.push(
			"VARNING: medelscenariot ger ÖKADE utsläpp: målårets tal, medeleffekten eller det " +
				"kumulativa talet är negativt, och negativt betyder ökade utsläpp jämfört med BAU. " +
				"Kontrollera tecken på " +
				"delta_a/delta_ef och att räckvidd eller återbruk inte extraherats som ökad " +
				"aktivitet.",
		);
	}
	const lo = result.min.total.cumulative_net;
	const hi = result.max.total.cumulative_net;
	if (Math.abs(hi - lo) < 1e-9 && Math.abs(med.cumulative_net) > 1e-9) {
		out.push(
			"VARNING: min = max kumulativt; scenariospridningen har inte nått kalkylen " +
				"(spridning i BAU-trenden används inte, lägg den i delta eller ramp.end_year).",
		);
	}
	// Scenarios are ordered by construction. Out of order, one driver has its
	// band inverted, typically a one-off cost whose "min" got the largest penalty.
	if (lo > med.cumulative_net + 1e-9 || med.cumulative_net > hi + 1e-9) {
		let msg =
			"VARNING: scenarierna är i fel ordning kumulativt (min > medel eller medel > max). " +
			"Minst en drivare har inverterat band; kontrollera tecken per scenario, särskilt " +
			"för engångsposter som räknas som negativ nytta.";
		// Which inputs: text only, so a fault here must not cost the result.
		if (model !== null) {
			try {
				msg += invertedInputs(model, result);
			} catch {}
		}
		out.push(msg);
	}
	return out;
}

/** Where the action's own emissions and its benefit were treated
 * differently, and what the engine did about it: an attribution band turned,
 * a one-off charged in full against a benefit that stops, and the grant's
 * own emissions kept out of the result. */
export function symmetryNotes(model: CalcModel): string[] {
	const out: string[] = [];
	for (const d of model.drivers) {
		if (d.attribution_given !== null) {
			out.push(
				`OBS: ${d.name}: attributionen stod i omvänd ordning (${band(d.attribution_given)}), ` +
					"fast drivaren minskar utsläppen. Kalkylen vände den, så att min har den lägsta " +
					`andelen och max den högsta: ${band(d.attribution)}. Bara en drivare som ökar ` +
					"utsläppen kan ha den högsta andelen i min.",
			);
		}
		if (d.flip_given !== null) {
			const [da, de] = d.flip_given;
			const turned = SCENARIOS.some((sc) => (1 + tripleGet(da, sc)) * (1 + tripleGet(de, sc)) < 1);
			out.push(
				`OBS: engångsposten ${d.name} höjde mängden (ΔA ${band(da)}) och sänkte faktorn ` +
					`(ΔEF ${band(de)}) på hela posten, så att ` +
					(turned
						? "kostnaden räknades som en minskning av utsläppen. "
						: "kostnaden blev mindre än den tillkomna mängden. ") +
					"En kostnad blir aldrig en nytta: kalkylen räknar i stället den tillkomna " +
					`mängden med postens egen faktor, ΔA ${band(d.delta_a)} och ΔEF 0.`,
			);
		}
	}
	const benefits = model.drivers.filter((b) => !oneOff(b) && direction(b) < 0);
	const ends = benefits.map((b) => (b.ramp.end_year !== null ? b.ramp.end_year.med : UNBOUNDED_YEAR));
	if (ends.length > 0 && pyMax(...ends) < UNBOUNDED_YEAR) {
		for (const d of model.drivers) {
			if (oneOff(d) && direction(d) > 0 && d.lifetime === null) {
				out.push(
					`OBS: engångsposten ${d.name} belastar insatsen fullt ${d.ramp.start_year}, men ` +
						`nyttan upphör efter ${pyMax(...ends)} (medel), när det som hade hänt ändå har ` +
						"kommit ikapp. Är posten utrustning som insatsen bara köpte tidigare än den " +
						"annars hade köpts, ska bara de tidigarelagda åren av livslängden belasta " +
						"insatsen. Ange då utrustningens livslängd.",
				);
			}
		}
	}
	const n = model.spend_posts.length;
	if (n) {
		out.push(
			(n === 1 ? "OBS: en post räknade" : `OBS: ${n} poster räknade`) +
				" pengarnas egna utsläpp (bidragsbeloppet i kronor gånger utsläpp per krona). " +
				"Pengarna hade använts av kommunen ändå, så det ingår inte i resultatet. Det står " +
				"på egen rad under Pengarnas egna utsläpp.",
		);
	}
	return out;
}

/** The banded inputs that pull against the scenario order, as a sentence
 * for the out-of-order warning, or "". Moving one input from its min to its
 * max, the others at medel, should never lower the result; an input whose
 * swing is negative is ordered against the scenarios. */
export function invertedInputs(model: CalcModel, result: Result): string {
	const wrong = bearing(model, result).items.filter((it) => it.swing < -1e-9);
	if (wrong.length === 0) return "";
	wrong.sort((a, b) => a.swing - b.swing);
	const shown = wrong
		.slice(0, 5)
		.map((it) => `${it.driver}, ${it.label}: ${fmt(it.low)} vid minvärdet men ${fmt(it.high)} vid maxvärdet`)
		.join("; ");
	const more = wrong.length > 5 ? ` (och ${wrong.length - 5} till)` : "";
	return (
		" Indata som drar åt fel håll, prövade ett i taget med övriga på medel (kumulativt " +
		`netto, ton CO2e): ${shown}${more}. Ett högre scenario ska aldrig ge lägre resultat. ` +
		"Vanliga orsaker: drivarens aktivitet är något som minskar utsläppen (till exempel " +
		"återbrukad mängd) och höjs med ΔA, fast motorn läser en högre aktivitet som mer " +
		"utsläpp; eller en kostnadsdrivare vars värden står i nyttans ordning."
	);
}

/** The computed result as the kalkyl markdown the rapport agent reads, with
 * the schema's exact field labels so the headline numbers are picked up. */
export function renderMarkdown(model: CalcModel, result: Result): string {
	const med = result.med.total;
	const lo = result.min.total;
	const hi = result.max.total;
	const ty = model.target_year;
	const warnLines = sanityWarnings(result, model);
	const cum = cumYears(model);
	let lines = [
		`Kalkyl & tidsprofil för åtgärd: ${model.action_name}`,
		"",
		"Beräknat deterministiskt (Python-motor) från extraherade parametrar. " +
			"Min/medel/max är tre separata scenarier; BAU är gemensam referens.",
		"Tecken: ΔE = BAU minus åtgärd, så positivt tal = minskade utsläpp (klimatnytta) " +
			"och negativt tal = ökade utsläpp jämfört med BAU.",
		"",
		"Sammanlagd effekt för åtgärden (Scenario Medel):",
		`  ΔE_${ty}_total (Territoriell): ${fmt(at(med.years, ty).terr)} ton CO2e/år`,
		`  ΔE_${ty}_total (Konsumtion): ${fmt(at(med.years, ty).cons)} ton CO2e/år`,
		`  ΔE_${ty}_total (Netto): ${fmt(at(med.years, ty).net)} ton CO2e/år`,
		`  ΔE_kumulativt_till_målår_total (Netto): ${fmt(med.cumulative_net)} ton CO2e`,
		`  Medel effekt/år (Territoriell): ${fmt(med.avg_terr)} ton CO2e/år`,
		`  Medel effekt/år (Konsumtion): ${fmt(med.avg_cons)} ton CO2e/år`,
		`  Medel effekt/år (Netto/Total): ${fmt(med.avg_net)} ton CO2e/år`,
		windowNote(model),
		"",
		`Scenariospann (Netto ${ty}): ${fmt(at(lo.years, ty).net)} – ` + `${fmt(at(hi.years, ty).net)} ton CO2e/år (min–max).`,
		`Scenariospann (Netto kumulativt ${first(cum)}–${ty}): ${fmt(lo.cumulative_net)} / ` +
			`${fmt(med.cumulative_net)} / ${fmt(hi.cumulative_net)} ton CO2e (min / medel / max).`,
		"",
	];
	if (model.mode === UPPFOLJNING) lines = [...lines, ...followupLines(model, result), ""];
	lines.push("Per drivare (Scenario Medel):");
	for (const d of result.med.per_driver) {
		const yr = at(d.years, ty);
		lines.push(
			`  - ${d.name}: ΔE_${ty} netto ${fmt(yr.net)} ton CO2e/år ` + `(territoriell ${fmt(yr.terr)}, konsumtion ${fmt(yr.cons)})`,
		);
	}
	if (model.spend_posts.length > 0) lines.push("", ...spendLines(model));
	// Year-by-year net per scenario, so a time-limited effect is visible as
	// the step it is, instead of hiding inside the average.
	lines.push("", "Netto per år (min / medel / max, ton CO2e/år):");
	for (const y of cum) {
		const vals = SCENARIOS.map((sc) => sumNet(model, sc, y));
		lines.push(`  ${y}: ${fmt(vals[0] ?? 0)} / ${fmt(vals[1] ?? 0)} / ${fmt(vals[2] ?? 0)}`);
	}
	// The inputs the engine ran on, so a result can be traced back.
	lines.push("", "Indata per drivare (det programmet räknade med):");
	for (const drv of model.drivers) {
		lines.push(
			`  - ${drv.name}: ${inputs(drv)}` +
				(drv.ramp.end_year !== null && drv.ramp.end_year.med < UNBOUNDED_YEAR
					? `, effekten upphör efter ${drv.ramp.end_year.med} (medel)`
					: ""),
		);
	}
	// The bearing check adds text, never numbers: a fault in it must not
	// throw a computed result away for the LLM fallback.
	try {
		lines.push("", ...renderBearing(model, bearing(model, result)));
	} catch {}
	if (warnLines.length > 0) lines.push("", ...warnLines);
	return lines.join("\n");
}

export function windowNote(model: CalcModel): string {
	const years = avgYears(model);
	if (model.mode === UPPFOLJNING) {
		return (
			`  (Medel effekt/år är medelvärdet över ${first(years)}–${last(years)}, samma år som ` +
			"det kumulativa talet, så kumulativt ÷ antal år ger samma tal.)"
		);
	}
	return (
		`  (Medel effekt/år är medelvärdet över ${AVG_WINDOW[0]}–${AVG_WINDOW[1]}. År utanför ` +
		"ingår i kumulativt men inte i medlet, så kumulativt ÷ antal år ger ett annat tal.)"
	);
}

/** Realised against remaining, and the benefit per grant year. */
export function followupLines(model: CalcModel, result: Result): string[] {
	const cum = cumYears(model);
	const fy = result.followup_year;
	if (fy === undefined) throw new Error("'followup_year'");
	const t = (sc: Scenario, k: "realised_net" | "remaining_net") => fmt(result[sc].total[k] ?? 0);
	const lines = ["Uppföljning (netto, ton CO2e, min / medel / max):"];
	if (fy >= first(cum)) {
		lines.push(`  Realiserat ${span(first(cum), pyMin(fy, last(cum)))}: ` + SCENARIOS.map((sc) => t(sc, "realised_net")).join(" / "));
	}
	if (fy < last(cum)) {
		lines.push(`  Återstår ${span(pyMax(fy + 1, first(cum)), last(cum))}: ` + SCENARIOS.map((sc) => t(sc, "remaining_net")).join(" / "));
	}
	lines.push(
		`  (Realiserat är de år som har passerat till och med ${fy}. Det är också ` +
			"en beräkning, inte en mätning, om inte analysen säger att talet är uppmätt.)",
	);
	const alloc = result.allocation ?? [];
	if (alloc.length > 0) {
		lines.push("", "Fördelning per bidragsår (kumulativt netto, ton CO2e, min / medel / max):");
		for (const r of alloc) {
			const label = r.year === null ? "Ej fördelat" : `Bidragsår ${r.year}`;
			const money = r.amount !== null ? ` (${num(r.amount)} kr, ${num(r.share * 100)} % av beloppet)` : "";
			lines.push(`  ${label}${money}: ` + SCENARIOS.map((sc) => fmt(r[sc])).join(" / "));
		}
		lines.push(
			"  (Drivare som ett visst års pengar köpte går till det året. Resten " +
				"fördelas efter hur mycket pengar varje år använde.)",
		);
	}
	return lines;
}

/** The grant's own emissions, outside the result (schema SPEND_EF_PER_KR). */
export function spendLines(model: CalcModel): string[] {
	const lines = ["Pengarnas egna utsläpp (ingår inte i resultatet):"];
	for (const drv of model.spend_posts) {
		const p = spendPostOf(drv);
		const when = p.one_off ? `${p.year}` : `per år från ${p.year}`;
		const given =
			p.ef_given > p.ef_used
				? ` Analysen angav ${sig(p.ef_given, 3)} kg CO2e/kr; kalkylen räknar med en tjänstetung faktor.`
				: "";
		lines.push(
			`  - ${p.name}: ${num(p.kronor)} kr × ${sig(p.ef_used, 3)} kg CO2e/kr ` + `= ${fmt(p.ton)} ton CO2e, ${when}.${given}`,
		);
	}
	lines.push(
		"  (Bidragsbeloppet hade använts av kommunen ändå, så det är ingen utsläppskälla " +
			"som insatsen orsakat. Raden visar storleksordningen. Det som köptes och är " +
			"fysiskt, som utrustning, material och transporter, räknas som egna drivare.)",
	);
	return lines;
}

export function span(a: number, b: number): string {
	return a === b ? String(a) : `${a}–${b}`;
}

// --- Vad åtgärden ändrar i verksamheten ---------------------------------------
//
// DIN SPEC 91637 5.2 asks that a result can be stated in the activity's own
// unit (kilometres, litres, m²), so it can be followed up. The numbers come
// from driverYear, attribution and a one-off's charged share included, so
// the units describe the same change as the tons beside them.

export const ACTIVITY_HEADING = "**Vad åtgärden ändrar i verksamheten**";
export const ACTIVITY_STAMP = "Skrivet av CAIA:s kalkylmotor ur samma tal som tonnen, scenario medel.";
export const ACTIVITY_INTRO = "Samma förändring som tonnen, räknad i det som går att följa i verksamheten.";
const ACTIVITY_LOWER_NOTE =
	"Minst: talen räknar med att det som ersätter inte släpper ut något " +
	"alls. Ger det också utsläpp behöver en större del byta. Blir i stället " +
	"allt lite renare är talet bara en jämförelse.";
const ACTIVITY_SHARE_NOTE = "Talen är åtgärdens egen del av förändringen, med samma andel som tonnen räknas med.";
const ACTIVITY_WRITE_OFF_NOTE = "Tillverkning räknas här det år den köps. Tonnen skriver av den jämnt över utrustningens livslängd.";
// A unit that is itself an emission ("kg CO2e/år") has no other unit to
// show: the change in it is the tons again.
const CO2_UNIT = new RegExp(`co[${S}]*(?:2|₂)`, "iu");
const PER_SPLIT = new RegExp(`[${S}]*/[${S}]*|[${S}]+per[${S}]+`, "iu");
// "100 kr" as a unit: read as the number times the word so that "50 100 kr"
// never appears. Python's `$` also matches before a final newline.
const COUNTED_UNIT = new RegExp(`^([${D}]+(?:[.,][${D}]+)?)[${S}]+([^${S}][^\\n]*)(?=\\n?$)`, "u");
// Smaller than this, in the unit shown, is no change.
const ACTIVITY_EPS = 1e-9;

/** The activity's unit as a reader counts it, and what one unit of A0 is in
 * it. "km/år" -> ["km", 1]; "tusen km/år" -> ["km", 1000]; "100 kr" ->
 * ["kr", 100]; "" -> ["enheter", 1]. null when the unit is an emission. */
export function activityUnit(unitText: string | null): [string, number] | null {
	const text = (unitText || "").split("(")[0] ?? "";
	if (CO2_UNIT.test(text)) return null;
	const part = stripChars(splitOnce(PER_SPLIT, text)[0] ?? "", " ,.;:");
	if (!part) return ["enheter", 1.0];
	// "tusen km": counted in km, a thousand to each unit of A0.
	const [size, , rest] = units.sizeOf(part);
	if (size !== 1.0 && rest) return [rest, size];
	const m = COUNTED_UNIT.exec(part);
	if (m) return [strip(m[2] ?? ""), decimal((m[1] ?? "").replace(",", "."))];
	return [part, 1.0];
}

/** An amount of activity for a reader: two significant digits, space
 * thousands, decimal comma. The result rests on assumptions; more digits
 * would claim more. */
export function amount(x: number): string {
	x = Math.abs(x);
	if (x < ACTIVITY_EPS) return "0";
	if (x >= 100) {
		const step = 10 ** (Math.floor(Math.log10(x)) - 1);
		return grouped(fixed(pyRound(x / step) * step, 0)).replaceAll(",", " ");
	}
	return sig(x, 2);
}

export function share(x: number): string {
	return `${sig(Math.abs(x) * 100, 2)} %`;
}

type Activity = { bau: number; change: number; act: number; ef: number; zero: number };

/** One driver's activity this year in the unit shown: without the action,
 * the action's change in it, with the action, the action's share of the
 * change in emissions per unit, and the least amount that must go without
 * emissions for that. */
export function activityYear(drv: Driver, scenario: Scenario, year: number, unitFactor: number): Activity {
	const r = driverYear(drv, scenario, year);
	const k = r.attribution * r.charged;
	const bau = (r.a_bau / drv.a0_scale) * unitFactor;
	const act = bau * (1.0 + r.d_a);
	const ef = r.d_ef * k;
	return { bau, change: bau * r.d_a * k, act, ef, zero: ef < 0 ? act * -ef : 0.0 };
}

export function moreLess(x: number): string {
	return x < 0 ? "mindre" : "mer";
}

/** The sentence for one driver, and whether it states a least amount. ""
 * when the driver changes nothing in its own unit. */
export function activityText(drv: Driver, model: CalcModel, unit: string, unitFactor: number): [string, boolean] {
	const window = avgYears(model);
	const when = span(first(window), last(window));
	const year = oneOff(drv) ? drv.ramp.start_year : model.target_year;
	const at3 = {
		min: activityYear(drv, "min", year, unitFactor),
		med: activityYear(drv, "med", year, unitFactor),
		max: activityYear(drv, "max", year, unitFactor),
	};
	const med = at3.med;
	let mean: { change: number; ef: number; zero: number } | null = null;
	if (!oneOff(drv)) {
		const ys = window.map((y) => activityYear(drv, "med", y, unitFactor));
		const avg = (k: "change" | "ef" | "zero") => pySum(ys.map((v) => v[k])) / ys.length;
		mean = { change: avg("change"), ef: avg("ef"), zero: avg("zero") };
	}
	const label = `år ${year}`;
	const parts: string[] = [];
	let lower = false;

	const hasA = SCENARIOS.some((sc) => tripleGet(drv.delta_a, sc) !== 0);
	if (hasA && (Math.abs(med.change) > ACTIVITY_EPS || (mean !== null && Math.abs(mean.change) > ACTIVITY_EPS))) {
		const c = med.change;
		let text: string;
		if (Math.abs(c) > ACTIVITY_EPS) {
			text = `${amount(c)} ${unit} ${moreLess(c)} ${label} än utan åtgärden`;
			const notes = oneOff(drv) ? ["engångspost"] : [];
			if (med.bau > 0 && !oneOff(drv)) notes.push(share(c / med.bau));
			const ends = [Math.abs(at3.min.change), Math.abs(at3.max.change)].sort((a, b) => a - b);
			const [lowEnd = 0, highEnd = 0] = ends;
			if ([at3.min, at3.max].every((v) => v.change * c > 0) && amount(lowEnd) !== amount(highEnd)) {
				notes.push(`spann ${amount(lowEnd)}–${amount(highEnd)}`);
			}
			if (notes.length > 0) text += ` (${notes.join(", ")})`;
		} else {
			text = `ingen ändring ${label}`;
		}
		if (mean !== null) {
			const m = mean.change;
			text +=
				Math.abs(m) > ACTIVITY_EPS ? `, i snitt ${amount(m)} ${unit} ${moreLess(m)} per år ${when}` : `, ingen ändring i snitt ${when}`;
		}
		parts.push(text);
	}

	const hasEf = SCENARIOS.some((sc) => tripleGet(drv.delta_ef, sc) !== 0);
	if (hasEf && (Math.abs(med.ef) > ACTIVITY_EPS || (mean !== null && Math.abs(mean.ef) > ACTIVITY_EPS))) {
		const e = med.ef;
		const per = `utsläppen per ${unit}`;
		let text: string;
		if (e < -ACTIVITY_EPS) {
			text = `${per} är ${share(e)} lägre ${label}, som om minst ${amount(med.zero)} ` + `av ${amount(med.act)} ${unit} gick helt utan utsläpp`;
			if (mean !== null) {
				text +=
					mean.zero > ACTIVITY_EPS ? `, i snitt minst ${amount(mean.zero)} ${unit} per år ${when}` : `, ingen ändring i snitt ${when}`;
			}
			lower = true;
		} else if (e > ACTIVITY_EPS) {
			text = `${per} är ${share(e)} högre ${label}`;
			if (mean !== null) {
				const m = mean.ef;
				text +=
					Math.abs(m) > ACTIVITY_EPS
						? `, i snitt ${share(m)} ${m < 0 ? "lägre" : "högre"} per år ${when}`
						: `, ingen ändring i snitt ${when}`;
			}
		} else {
			text = `${per} ändras inte ${label}`;
			// Reached only with a mean: the condition above asked for one.
			if (mean !== null) {
				const m = mean.ef;
				if (m < -ACTIVITY_EPS) {
					text +=
						`, i snitt ${share(m)} lägre per år ${when}, som om minst ` +
						`${amount(mean.zero)} ${unit} per år gick helt utan utsläpp`;
					lower = true;
				} else {
					text += `, i snitt ${share(m)} högre per år ${when}`;
				}
			}
		}
		parts.push(text);
	}
	return [parts.join("; "), lower];
}

/** A driver name on one line: a newline in it would end the bullet. */
export function plainLine(text: string): string {
	return words(text).join(" ");
}

export type ActivityRow = { driver: string; text: string; weight: number };
export type ActivityChanges = { rows: ActivityRow[]; notes: string[] };

/** What the action changes in each driver's own unit (medel scenario).
 * 'weight' is the absolute net of the driver in the year its text is about,
 * for a reader that shows only the largest. A driver with no ΔA or ΔEF is
 * left out; one counted in emissions says so. */
export function activityChanges(model: CalcModel): ActivityChanges {
	const rows: ActivityRow[] = [];
	let lower = false;
	let shared = false;
	let written = false;
	for (const drv of model.drivers) {
		if (SCENARIOS.every((sc) => tripleGet(drv.delta_a, sc) === 0 && tripleGet(drv.delta_ef, sc) === 0)) continue;
		const year = oneOff(drv) ? drv.ramp.start_year : model.target_year;
		// A written-off one-off's text is about the whole purchase, so it is
		// weighed by the purchase, not by the first year's share of it.
		const flow = oneOff(drv) && drv.write_off ? flowYear : driverYear;
		const weight = Math.abs(flow(drv, "med", year).net);
		const name = plainLine(drv.name);
		const unit = activityUnit(drv.a0_unit);
		if (unit === null) {
			rows.push({ driver: name, weight, text: "räknas direkt i utsläpp, så det finns ingen annan enhet att visa" });
			continue;
		}
		const [text, low] = activityText(drv, model, unit[0], unit[1]);
		if (!text) continue;
		rows.push({ driver: name, text, weight });
		lower = lower || low;
		shared = shared || !isOne(drv.attribution) || chargedShare(drv, "med") !== 1.0;
		written = written || drv.write_off;
	}
	const notes = [
		...(lower ? [ACTIVITY_LOWER_NOTE] : []),
		...(shared ? [ACTIVITY_SHARE_NOTE] : []),
		...(written ? [ACTIVITY_WRITE_OFF_NOTE] : []),
	];
	return { rows, notes };
}

/** The section as markdown, or "" when no driver changes anything. The
 * kalkyl text carries it between the result and the appendix, and the
 * report takes it from there (appendix). */
export function renderActivity(model: CalcModel, changes: ActivityChanges | null = null): string {
	const c = changes === null ? activityChanges(model) : changes;
	if (c.rows.length === 0) return "";
	const lines = [ACTIVITY_HEADING, "", ACTIVITY_INTRO, ""];
	lines.push(...c.rows.map((r) => `- ${r.driver}: ${r.text}.`));
	lines.push("", ...c.notes, ...(c.notes.length > 0 ? [""] : []), `*${ACTIVITY_STAMP}*`);
	return lines.join("\n");
}

/** One driver's inputs as the engine used them, shared by the kalkyl text
 * and the appendix so the two cannot describe different inputs. */
export function inputs(drv: Driver): string {
	let timing: string;
	const catchUp = drv.catch_up;
	if (oneOff(drv) && drv.write_off) {
		timing = `engångspost ${drv.ramp.start_year}, livslängd ${years(drv.lifetime)}, skrivs av jämnt över livslängden`;
		if (catchUp !== null && catchUp.med < UNBOUNDED_YEAR) {
			const source = drv.catch_up_from ? " (nyttans sista år)" : "";
			timing += ` till och med ikapp-år ${showYear(catchUp.med)}${source}`;
		}
	} else if (oneOff(drv)) {
		timing = `engångspost ${drv.ramp.start_year}`;
		if (drv.lifetime !== null) {
			timing += `, livslängd ${years(drv.lifetime)}`;
			if (catchUp !== null && catchUp.med < UNBOUNDED_YEAR) {
				const charged = num(chargedShare(drv, "med") * 100);
				if (drv.catch_up_from === "målåret") {
					timing +=
						`, avskriven till och med målåret ${showYear(catchUp.med)}: ` +
						`insatsen belastas med ${charged} % av posten (medel), de år av ` +
						"livslängden som ryms till och med målåret";
				} else {
					const source = drv.catch_up_from ? " (nyttans sista år)" : "";
					timing +=
						`, ikapp-år ${showYear(catchUp.med)}${source}: insatsen ` +
						`belastas med ${charged} % av posten (medel), de år av ` +
						"livslängden som kom tidigare";
				}
			}
		}
	} else {
		const ramp = drv.ramp;
		timing = `ramp ${ramp.start_year}–${ramp.full_effect_year} (${ramp.profile})`;
		if (firstYearShareUsed(ramp)) timing += `, verkar ${num(ramp.first_year_share * 100)} % av ${ramp.start_year}`;
		const lastShare = ramp.last_year_share;
		const endYear = ramp.end_year;
		if (lastShare !== null && endYear !== null) {
			const ends = SCENARIOS.map((sc) =>
				lastYearShareApplies(ramp, tripleGet(endYear, sc), sc)
					? `${num(tripleGet(lastShare, sc) * 100)} % av ${tripleGet(endYear, sc)}`
					: "helt",
			);
			if (ends.some((e) => e !== "helt")) {
				timing +=
					new Set(ends).size === 1
						? `, sista året verkar ${ends[0]}`
						: `, sista året verkar ${ends.join(" / ")} (min / medel / max)`;
			}
		}
		if (ramp.half_life !== null) timing += `, avklingning med halveringstid ${years(ramp.half_life)}`;
		if (drv.write_off) {
			timing += `; livslängd ${years(drv.lifetime)}, varje års tillverkning skrivs av jämnt över livslängden`;
		}
	}
	let extra = "";
	if (!isOne(drv.attribution)) extra += `; attribution ${band(drv.attribution)}`;
	if (drv.grant_year !== null) extra += `; köpt med bidragsår ${drv.grant_year}`;
	if (drv.pot !== null) extra += `; utsläppspott ${drv.pot}`;
	const scaled = drv.a0_scale !== 1.0 ? ` (räknat som ${qty(drv.a0 * drv.a0_scale, drv.a0_scale_unit)})` : "";
	const efScaled = drv.ef0_scale !== 1.0 ? ` (räknat som ${sig(drv.ef0 * drv.ef0_scale, 3)} ${drv.ef0_scale_unit})` : "";
	return (
		rstrip(`A0 ${num(drv.a0)} ${drv.a0_unit}`) +
		scaled +
		`, EF0 ${num(drv.ef0)} ${drv.ef0_unit}` +
		efScaled +
		`; ΔA ${band(drv.delta_a)}, ΔEF ${band(drv.delta_ef)}; ` +
		// The medel only: it is the one the engine uses, in all three scenarios.
		(oneOff(drv) ? "" : `BAU-trend A ${sig(drv.g_a.med * 100, 3)} %/år, EF ${sig(drv.g_ef.med * 100, 3)} %/år; `) +
		`klimatfaktorer territoriell ${num(drv.terr)}, konsumtion ${num(drv.cons)}, ` +
		`överlapp ${num(drv.overlap)}; nuläge ${drv.baseline_year}, ${timing}${extra}`
	);
}

export function isOne(t: Triple): boolean {
	return t.min === t.med && t.med === t.max && t.max === 1.0;
}

/** A band of years: '2 år' or '2 år (1 till 4)'. */
export function years(t: Triple | null): string {
	if (t === null) throw new TypeError("'NoneType' object has no attribute 'min'");
	if (t.min === t.med && t.med === t.max) return `${num(t.med)} år`;
	return `${num(t.med)} år (${num(t.min)} till ${num(t.max)})`;
}

// --- Bärande antaganden -------------------------------------------------------
//
// The engine moves one banded input at a time from its min to its max, the
// others held at medel, and reports how far the cumulative result moves and
// where the input says it comes from, so QA weighs numbers, not a model's
// impression of which assumption matters.

type BandedField = "delta_a" | "delta_ef" | "attribution" | "half_life" | "end_year" | "lifetime" | "catch_up";

const BANDED = [
	["delta_a", "ΔA (effekt på aktiviteten)"],
	["delta_ef", "ΔEF (effekt på emissionsfaktorn)"],
	["attribution", "attribution"],
] as const;
const RAMP_BANDED = [
	["half_life", "halveringstid"],
	["end_year", "sista år med effekt"],
] as const;
// A one-off's timing, when it is charged for the years it brought forward.
const ONE_OFF_BANDED = [
	["lifetime", "livslängd"],
	["catch_up", "ikapp-år"],
] as const;
// Where a field's origin is stated in `kallor`, when the name differs.
const KALLA_KEY: Readonly<Record<string, string>> = { catch_up: "end_year" };
// An input that alone moves the cumulative result by this share of the
// drivers' gross effect (medel, absolute values summed) is bearing.
export const BEARING_SHARE = 0.25;
// A driver with at least this share of the result makes its a0 and ef0
// bearing too: the result is proportional to them.
export const DOMINANT_SHARE = 0.5;

export function cumMed(model: CalcModel): number {
	const cum = cumYears(model);
	return pySum(model.drivers.flatMap((d) => cum.map((y) => driverYear(d, "med", y).net)));
}

export type BearingItem = {
	driver: string;
	field: string;
	label: string;
	low: number;
	high: number;
	swing: number;
	ursprung: string | null;
	on_ramp: boolean;
};
export type Dominant = { driver: string; share: number; a0: string | null; ef0: string | null };
export type Unsourced = BearingItem | { driver: string; field: string; dominant: number };
export type Bearing = {
	items: BearingItem[];
	dominant: Dominant[];
	unsourced: Unsourced[];
	joint_extremes: { n: number; max: number; best_single: number } | null;
};

function withBand(drv: Driver, field: BandedField, band: Triple): Driver {
	switch (field) {
		case "half_life":
		case "end_year":
			return { ...drv, ramp: { ...drv.ramp, [field]: band } };
		default:
			return { ...drv, [field]: band };
	}
}

/** One-at-a-time swings and the flags built on them. Items are sorted by
 * size of swing. */
export function bearing(model: CalcModel, result: Result): Bearing {
	const items: BearingItem[] = [];
	model.drivers.forEach((drv, i) => {
		const bands: [BandedField, string, Triple | null, boolean][] = BANDED.map(([f, label]) => [f, label, drv[f], false]);
		if (!oneOff(drv)) bands.push(...RAMP_BANDED.map(([f, label]): [BandedField, string, Triple | null, boolean] => [f, label, drv.ramp[f], true]));
		if (oneOff(drv) && drv.lifetime !== null && drv.catch_up !== null) {
			bands.push(...ONE_OFF_BANDED.map(([f, label]): [BandedField, string, Triple | null, boolean] => [f, label, drv[f], true]));
		} else if (drv.write_off) {
			// Annual purchases, or a one-off without a catch-up year: the
			// lifetime alone sets how much of the manufacture a year carries.
			bands.push(["lifetime", "livslängd", drv.lifetime, true]);
		}
		for (const [field, label, band, onRamp] of bands) {
			if (band === null || band.min === band.max) continue;
			const ends = [band.min, band.max].map((v) =>
				cumMed({ ...model, drivers: model.drivers.map((x, j) => (j === i ? withBand(x, field, triple(v, v, v)) : x)) }),
			);
			const kalla = drv.kallor[KALLA_KEY[field] ?? field];
			const low = ends[0] ?? 0;
			const high = ends[1] ?? 0;
			items.push({
				driver: drv.name,
				field,
				label,
				low,
				high,
				swing: high - low,
				ursprung: kalla?.ursprung ?? null,
				on_ramp: onRamp,
			});
		}
	});
	items.sort((a, b) => -Math.abs(a.swing) - -Math.abs(b.swing));

	const shares: Dominant[] = [];
	const perDriver = result.med.per_driver;
	const totalAbs = pySum(perDriver.map((d) => Math.abs(d.cumulative_net)));
	model.drivers.slice(0, perDriver.length).forEach((drv, i) => {
		const d = perDriver[i];
		if (d === undefined) return;
		const s = totalAbs > 0 ? Math.abs(d.cumulative_net) / totalAbs : 0.0;
		if (s >= DOMINANT_SHARE) shares.push({ driver: drv.name, share: s, a0: origin(drv, "a0"), ef0: origin(drv, "ef0") });
	});

	const unsourced: Unsourced[] = [];
	for (const it of items) {
		if (totalAbs > 1e-9 && Math.abs(it.swing) >= BEARING_SHARE * totalAbs && (it.ursprung === null || it.ursprung === "antagande")) {
			unsourced.push(it);
		}
	}
	for (const d of shares) {
		for (const f of ["a0", "ef0"] as const) {
			if (d[f] === null || d[f] === "antagande") unsourced.push({ driver: d.driver, field: f, dominant: d.share });
		}
	}

	let joint: Bearing["joint_extremes"] = null;
	if (items.length >= 2) {
		const hi = result.max.total.cumulative_net;
		const bestSingle = pyMax(...items.map((it) => pyMax(it.high, it.low)));
		if (hi > bestSingle + 1e-9) joint = { n: items.length, max: hi, best_single: bestSingle };
	}
	return { items, dominant: shares, unsourced, joint_extremes: joint };
}

export function origin(drv: Driver, field: string): string | null {
	return drv.kallor[field]?.ursprung ?? null;
}

const URSPRUNG_LABEL: Readonly<Record<string, string>> = {
	parameterbibliotek: "parameterbiblioteket",
	kommundata: "kommunens data",
	extern: "extern källa",
	antagande: "antagande",
};
const FIELD_LABEL: Readonly<Record<string, string>> = { a0: "aktiviteten (A0)", ef0: "emissionsfaktorn (EF0)" };

function ursprungLabel(u: string | null): string {
	if (u === null) return "ingen källa angiven";
	return Object.hasOwn(URSPRUNG_LABEL, u) ? (URSPRUNG_LABEL[u] ?? u) : u;
}

export function renderBearing(model: CalcModel, b: Bearing): string[] {
	const cum = cumYears(model);
	const lines = [`Bärande antaganden (prövade ett i taget, övriga på medel, kumulativt netto ${first(cum)}–${last(cum)}):`];
	if (b.items.length === 0 && b.dominant.length === 0) {
		return [...lines, "  Inga antaganden har spann, så inget kan prövas ett i taget."];
	}
	for (const it of b.items.slice(0, 5)) {
		let source = ursprungLabel(it.ursprung);
		if (it.on_ramp) source = `tidsantagande, ${source}`;
		lines.push(`  - ${it.driver}, ${it.label}: från ${fmt(it.low)} till ${fmt(it.high)} ton CO2e (${source}).`);
	}
	for (const d of b.dominant) {
		lines.push(
			`  - ${d.driver} står för ${num(d.share * 100)} % av resultatet, som ` +
				`är proportionellt mot dess aktivitet (${ursprungLabel(d.a0)}) ` +
				`och emissionsfaktor (${ursprungLabel(d.ef0)}).`,
		);
	}
	for (const u of b.unsourced) {
		const what =
			(Object.hasOwn(FIELD_LABEL, u.field) ? FIELD_LABEL[u.field] : undefined) ||
			([...BANDED, ...RAMP_BANDED, ...ONE_OFF_BANDED].find(([f]) => f === u.field)?.[1] ?? u.field);
		const why =
			"dominant" in u
				? `Drivaren står för ${num(u.dominant * 100)} % av resultatet, som är proportionellt mot det talet.`
				: "Ensamt flyttar det resultatet minst en fjärdedel av drivarnas samlade " +
					"effekt, räknad utan att vinster och kostnader tar ut varandra.";
		lines.push(
			`OBS: bärande antagande utan källa: ${u.driver}, ${what}. ${why} Pröva ` +
				"det mot underlaget, eller redovisa det som det antagande det är.",
		);
	}
	const j = b.joint_extremes;
	if (j) {
		// Not an OBS: with two or more bands max is always every high end at
		// once, so the line would be on nearly every analysis. It states what
		// max is, for QA to weigh.
		lines.push(
			`Max-scenariot (${fmt(j.max)} ton CO2e kumulativt) förutsätter att ` +
				`alla ${j.n} antaganden med spann slår till åt det höga hållet samtidigt. ` +
				`Det enskilt mest bärande antagandet ger ensamt högst ${fmt(j.best_single)}. ` +
				"Läs max som ett ytterfall, inte som ett troligt utfall.",
		);
	}
	return lines;
}

// The calculation appendix, written by the engine from the very YearResults
// compute() summed; the report copies it unchanged (appendix).
export const APPENDIX_HEADING = "**Teknisk bilaga: Beräkningssteg**";
export const APPENDIX_STAMP = "Bilagan är skriven av CAIA:s kalkylmotor ur exakt de tal som gav resultaten, inte av språkmodellen.";
export const SCENARIO_LABELS = [
	["med", "medel"],
	["min", "min"],
	["max", "max"],
] as const;

/** The calculation appendix: every step of every driver, scenario and year
 * as the engine computed it, then the sums behind the headline numbers. */
export function renderAppendix(model: CalcModel, result: Result): string {
	const cum = cumYears(model);
	const avg = avgYears(model);
	const loY = first(avg);
	const hiY = last(avg);
	const followUp = model.mode === UPPFOLJNING;
	const attributed = model.drivers.some((d) => !isOne(d.attribution));
	const charged = model.drivers.some((d) => oneOff(d) && d.lifetime !== null && d.catch_up !== null && !d.write_off);
	const written = model.drivers.some((d) => d.write_off);
	const lines = [
		APPENDIX_HEADING,
		"",
		`${APPENDIX_STAMP} Talen är avrundade för visning. Summorna är räknade på ` +
			"oavrundade tal, så summan av de avrundade raderna kan skilja i sista decimalen.",
		"",
		"Så räknar motorn, för varje drivare, scenario och år t:",
		"- A_BAU(t) = A0 × (1 + g_A)^(t − nulägesår) och EF_BAU(t) = EF0 × (1 + g_EF)^(t − nulägesår). " +
			"BAU-trenden är medelvärdet och densamma i min, medel och max.",
		"- Adoption(t) går från 0 vid rampens startår till 1 året för full effekt, enligt drivarens " +
			"profil, och är 0 efter sista året med effekt när ett sådant är angivet.",
	];
	// The method lines for the follow-up inputs appear only when a driver
	// uses them, so a potential analysis's appendix reads as before.
	if (model.drivers.some((d) => d.ramp.half_life !== null && !oneOff(d))) {
		lines.push(
			"- Med avklingning halveras adoptionen för varje halveringstid som gått " +
				"efter året för full effekt: adoption × 0,5^((t − året för full effekt) / " +
				"halveringstid).",
		);
	}
	if (model.drivers.some((d) => firstYearShareUsed(d.ramp) && !oneOff(d))) {
		lines.push("- Under startåret multipliceras adoptionen med den andel av året som åtgärden verkade.");
	}
	if (model.drivers.some((d) => d.ramp.last_year_share !== null && d.ramp.end_year !== null && !oneOff(d))) {
		lines.push("- Under slutåret multipliceras adoptionen med den andel av året som åtgärden fortfarande verkade.");
	}
	if (model.drivers.some(oneOff)) {
		lines.push("- En engångspost finns bara sitt eget år: A_BAU = A0 det året och 0 övriga år, utan trend och utan ramp.");
	}
	if (model.drivers.some((d) => d.a0_scale !== 1.0)) {
		lines.push(
			"- Är aktiviteten angiven i en annan storlek än den utsläppsfaktorn gäller per " +
				"(ton mot kg, tusen km mot km), räknas A0 först om till faktorns enhet.",
		);
	}
	if (model.drivers.some((d) => d.ef0_scale !== 1.0)) {
		lines.push("- Gäller utsläppsfaktorn per ett antal enheter (per 100 km), räknas EF0 först om till per enhet.");
	}
	if (charged) {
		lines.push(
			"- En engångspost som är utrustning, och som insatsen bara köpte tidigare än " +
				"den annars hade köpts, belastar insatsen med andelen (ikapp-år + 1 − köpår) / " +
				"livslängd, högst 1: de år av livslängden som kom tidigare tack vare pengarna.",
		);
	}
	if (followUp && model.drivers.some((d) => d.catch_up_from === "målåret")) {
		lines.push(
			"- Nyttan räknas bara till och med målåret, och utrustning som insatsen köpte " +
				"skrivs av på samma sätt: den belastar insatsen med (målåret + 1 − köpår) / " +
				"livslängd, högst 1, när inget tidigare ikapp-år finns.",
		);
	}
	const factors = [...(attributed ? ["attribution"] : []), ...(charged ? ["andel av livslängden"] : [])];
	lines.push(
		"- E_BAU = A_BAU × EF_BAU och E_åtgärd = A_BAU × (1 + ΔA × adoption) × EF_BAU × " +
			"(1 + ΔEF × adoption), omräknat från kg till ton.",
		factors.length > 0
			? `- ΔE = (E_BAU − E_åtgärd) × ${factors.join(" × ")}` +
					(attributed ? ", där attribution är den andel av förändringen som insatsen orsakade" : "") +
					". Positivt tal är minskade utsläpp."
			: "- ΔE = E_BAU − E_åtgärd. Positivt tal är minskade utsläpp.",
	);
	if (written) {
		lines.push(
			"- Tillverkning av utrustning med en livslängd skrivs av jämnt över livslängden. För " +
				"en sådan drivare är talet ovan ΔE före avskrivning, det som köps det året, och ΔE " +
				"ett år är summan av 1 / livslängd av ΔE före avskrivning för vart och ett av " +
				"livslängdens år bakåt, året självt inräknat. Är livslängden inget helt antal år " +
				"bär det sista året den del som återstår. En engångspost skrivs av till och med " +
				"ikapp-året, när ett sådant finns. Så bär varje år en årlig andel av tillverkningen, " +
				"i stället för att hela hamnar det år den köps.",
		);
	}
	lines.push(
		"- Territoriell = ΔE × territoriell faktor, konsumtion = ΔE × konsumtionsfaktor, " +
			"överlapp = det minsta av |ΔE × överlappsfaktor|, |territoriell| och |konsumtion|, med " +
			"ΔE:s tecken. Netto = territoriell + konsumtion − överlapp.",
		followUp
			? `- Kumulativt är summan av netto ${first(cum)}–${last(cum)}. Medel effekt/år är samma summa delad med ${avg.length}.`
			: `- Kumulativt är summan av netto ${first(cum)}–${last(cum)}. Medel effekt/år är summan av netto ` +
					`${loY}–${hiY} delad med ${avg.length}; år utanför de åren ingår inte i medlet.`,
	);
	if (model.drivers.length === 0) {
		lines.push("", "Kalkylen har inga drivare, så det finns inga beräkningssteg.");
		return lines.join("\n");
	}

	const years = [...new Set([...cum, ...avg])].sort((a, b) => a - b);
	model.drivers.forEach((drv, i) => {
		const endLabel = oneOff(drv) ? "ikapp-år" : "sista år med effekt";
		const ends = endYears(drv);
		lines.push("", `Drivare ${i + 1}: ${drv.name}`, "", `Indata: ${inputs(drv)}${ends ? `; ${endLabel} ${ends}` : ""}.`);
		// Escaped: a "|" in the unit added a cell to the header. The backslash
		// first, or one already standing before a "|" undoes the escape.
		const aUnit = drv.a0_scale !== 1.0 ? `${drv.a0_scale_unit}, omräknat från ${drv.a0_unit}` : drv.a0_unit;
		const unit = aUnit ? ` (${aUnit.replaceAll("\\", "\\\\").replaceAll("|", "\\|")})` : "";
		const width = 13 + Number(attributed) + Number(charged) + Number(written);
		for (const [sc, label] of SCENARIO_LABELS) {
			lines.push(
				"",
				`Scenario ${label}:`,
				"",
				`| År | A_BAU${unit} | EF_BAU (kg CO2e/enhet) | E_BAU (ton) | Adoption | ` +
					"ΔA × adoption | ΔEF × adoption | E_åtgärd (ton) | " +
					(attributed ? "Attribution | " : "") +
					(charged ? "Andel av livslängden | " : "") +
					(written ? "ΔE före avskrivning (ton) | " : "") +
					"ΔE (ton) | Territoriell | Konsumtion | Överlapp | Netto |",
				`|${"---|".repeat(width)}`,
			);
			for (const y of years) {
				const r = driverYear(drv, sc, y);
				lines.push(
					`| ${y} | ${sig(r.a_bau, 4)} | ${sig(r.ef_bau, 4)} | ${ton(r.e_bau)} | ` +
						`${pct(r.adoption)} | ${pct(r.d_a)} | ${pct(r.d_ef)} | ${ton(r.e_action)} | ` +
						(attributed ? `${pct(r.attribution)} | ` : "") +
						(charged ? `${pct(r.charged)} | ` : "") +
						(written ? `${ton(r.before_write_off)} | ` : "") +
						`${ton(r.basis)} | ${ton(r.terr)} | ${ton(r.cons)} | ${ton(r.overlap)} | ` +
						`${ton(r.net)} |`,
				);
			}
		}
	});

	lines.push("", "Summering, netto i ton CO2e (alla drivare):", "");
	for (const [sc, label] of SCENARIO_LABELS) {
		const tot = result[sc].total;
		const byYear = new Map(years.map((y) => [y, sumNet(model, sc, y)]));
		const sumText = (ys: number[]) => ys.map((y) => ton(byYear.get(y) ?? 0)).join(" + ");
		lines.push(`- Scenario ${label}, kumulativt ${first(cum)}–${last(cum)}: ${sumText(cum)} = ${ton(tot.cumulative_net)} ton CO2e.`);
		lines.push(`- Scenario ${label}, medel effekt/år ${loY}–${hiY}: (${sumText(avg)}) / ${avg.length} = ${ton(tot.avg_net)} ton CO2e/år.`);
		if (followUp) {
			const fy = result.followup_year;
			if (fy === undefined) throw new Error("'followup_year'");
			const done = cum.filter((y) => y <= fy);
			const left = cum.filter((y) => y > fy);
			if (done.length > 0) {
				lines.push(
					`- Scenario ${label}, realiserat ${span(first(done), last(done))}: ${sumText(done)} = ${ton(tot.realised_net ?? 0)} ton CO2e.`,
				);
			}
			if (left.length > 0) {
				lines.push(
					`- Scenario ${label}, återstår ${span(first(left), last(left))}: ${sumText(left)} = ${ton(tot.remaining_net ?? 0)} ton CO2e.`,
				);
			}
		}
	}
	const med = result.med.total;
	lines.push(
		`- Scenario medel, medel effekt/år ${loY}–${hiY} per perspektiv: territoriell ` +
			`${ton(med.avg_terr)}, konsumtion ${ton(med.avg_cons)}, ` +
			`netto ${ton(med.avg_net)} ton CO2e/år.`,
	);
	if (model.spend_posts.length > 0) lines.push("", ...spendLines(model));
	return lines.join("\n");
}

/** ramp.end_year per scenario (a one-off's catch-up year), or "" when the
 * effect runs to the target year. */
export function endYears(drv: Driver): string {
	const e = oneOff(drv) ? drv.catch_up : drv.ramp.end_year;
	if (e === null) return "";
	return `${showYear(e.min)} / ${showYear(e.med)} / ${showYear(e.max)} (min / medel / max)`;
}

export function showYear(y: number): string {
	return y >= UNBOUNDED_YEAR ? "ingen" : String(Math.trunc(y) + 0);
}

/** Tons in the appendix: two decimals under 10, one under 1 000, whole tons
 * above, so a small measure's steps stay visible. Space thousands, decimal
 * comma, and no '-0,00'. */
export function ton(x: number): string {
	const places = Math.abs(x) < 10 ? 2 : Math.abs(x) < 1000 ? 1 : 0;
	if (pyRound(x, places) === 0) x = 0.0;
	return grouped(fixed(x, places)).replaceAll(",", " ").replaceAll(".", ",");
}

/** A share as percent, three significant digits: '-11,2 %', '1 000 %'. */
export function pct(x: number): string {
	if (Math.abs(x) < 5e-7) x = 0.0;
	return `${sig(x * 100, 3)} %`;
}

/** x with `digits` significant digits and never in exponent form: whole
 * numbers with space thousands from 1000, decimal comma, no trailing zeros.
 * 0.0000452 -> '0,0000452', 12345.6 -> '12 346'. */
export function sig(x: number, digits: number): string {
	if (x === 0) return "0";
	const places = pyMax(0, digits - 1 - Math.floor(Math.log10(Math.abs(x))));
	if (Math.abs(pyRound(x, places)) >= 1000) return intText(x).replaceAll(",", " ");
	let s = fixed(x, places);
	if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
	return s.replace(".", ",");
}

/** An input as written: whole numbers with space thousands from 1000, three
 * significant digits below, decimal comma. */
export function num(x: number): string {
	if (Math.abs(x) >= 1000) return intText(x).replaceAll(",", " ");
	return sig(x, 3);
}

/** A min/med/max share as percent: '-20 % (-10 till -30)'. sig, not '.3g':
 * a 15-fold change came out as '1,52e+03'. */
export function band(t: Triple): string {
	const p = (v: number) => sig(v * 100, 3);
	if (t.min === t.med && t.med === t.max) return `${p(t.med)} %`;
	return `${p(t.med)} % (${p(t.min)} till ${p(t.max)})`;
}
