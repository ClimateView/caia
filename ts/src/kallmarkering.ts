// Port of next/src/caia/kallmarkering.py. Källmarkering: check where every
// input number comes from, and say so.
//
// The extraction agent states an origin per number (calc/schema Kalla). This
// does not trust the statement; it checks it against the profile's parameter
// library and data register:
//
//   parameterbibliotek  every named Parameter_ID must exist. With one ID the
//                       value must be one the library holds (a standard or
//                       local cell, within 5 %), after the one unit step the
//                       two units call for. With several IDs the number is
//                       derived and the derivation must be written out.
//   kommundata          every reference must be a library row with a local
//                       value or a data file that is actually there.
//   extern              a named source must be given.
//   antagande           accepted as stated.
//
// A number with no origin, an unknown label or a claim that fails the check
// is never shown as sourced: it goes under "Kontrollera först". Given the
// conversation, the section also says when a number does not match what the
// user approved in steps 3 and 4 (godkant, security review S21). Nothing here
// can stop the calculation.

import {
	type CalcModel,
	type Driver,
	KALLFALT,
	type Kalla,
	type Triple,
	URSPRUNG,
	type Ursprung,
	VALFRIA_KALLFALT,
} from "./calc/schema.ts";
import { prefix } from "./calc/units.ts";
import {
	datafilName,
	type ParameterRow,
	parameterView,
	parseFileRegister,
	parseParameterLibrary,
	READS_AT_ANALYSIS,
	type Register,
	type RegisterEntry,
} from "./data/parameters.ts";
import { granska as granskaApproved, omfang } from "./godkant.ts";
import type { Kommun } from "./kommun.ts";
import {
	AttributeError,
	D,
	END,
	fixed,
	general,
	intText,
	isdigit,
	KeyError,
	pyFloat,
	pyMax,
	pyMin,
	repr,
	rstripChars,
	S,
	strip,
	words,
} from "./py.ts";

export const RUBRIK = "## Talens ursprung";

export const FALTNAMN: Readonly<Record<string, string>> = {
	a0: "Aktivitet",
	ef0: "Emissionsfaktor",
	g_a: "Trend aktivitet (BAU)",
	g_ef: "Trend emissionsfaktor (BAU)",
	delta_a: "Åtgärdens effekt på aktiviteten",
	delta_ef: "Åtgärdens effekt på emissionsfaktorn",
	attribution: "Andel som insatsen orsakade (attribution)",
	terr: "Klimatfaktor, territoriell",
	cons: "Klimatfaktor, konsumtion",
	overlap: "Klimatfaktor, överlapp",
};
// The climate factors are method choices and have no row of their own. One
// that departs from the evidens step gets one, under Kontrollera först
// (godkant), and is not counted among the input numbers.
export const KLIMATFALT = ["terr", "cons", "overlap"] as const;

export const URSPRUNG_TEXT: Readonly<Record<Ursprung, string>> = {
	parameterbibliotek: "Parameterbiblioteket",
	kommundata: "Kommunens data",
	extern: "Extern källa",
	antagande: "Antagande",
};

const PROV_TEXT: Readonly<Record<string, string>> = { lokal: "lokalt värde", datafil: "ur datafil", schablon: "schablon" };

// The extraction normalises ef0 to kg CO2e per unit and trends/effects to
// shares, while the library writes g CO2e/kWh, MWh and percent. A value is
// compared after the one step its own unit and the row's unit call for, so an
// emission factor a thousand times too large never matches the library.
const TOLERANS = 0.05;
const ANDELSFALT: readonly string[] = ["g_a", "g_ef", "delta_a", "delta_ef", "attribution"];

function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
	return Object.hasOwn(table, key) ? table[key] : undefined;
}

// A dict keyed by text from the library: "__proto__" is a name like any other.
function put<T>(table: Record<string, T>, key: string, value: T): void {
	Object.defineProperty(table, key, { value, enumerable: true, writable: true, configurable: true });
}

// str.split(sep, 1)
function splitFirst(s: string, sep: string): string[] {
	const i = s.indexOf(sep);
	return i < 0 ? [s] : [s.slice(0, i), s.slice(i + sep.length)];
}

/** Row units per calc unit: the factor the calc's value is multiplied by
 * before it is compared with the library row. 1 when the units say nothing
 * comparable, so an unexplained factor never passes. */
export function unitScale(falt: string, driver: Driver, enhet: string | null): number {
	const e = strip(enhet || "").toLowerCase();
	if (e.includes("%")) return 100.0; // the calc holds shares, never percent
	if (ANDELSFALT.includes(falt)) return 1.0;
	const calc = falt === "ef0" ? driver.ef0_unit : driver.a0_unit;
	const calcParts = splitFirst(calc || "", "/");
	const rowParts = splitFirst(e, "/");
	let scale = 1.0;
	for (let i = 0; i < Math.min(calcParts.length, rowParts.length); i++) {
		const c = prefix(calcParts[i] ?? "");
		const r = prefix(rowParts[i] ?? "");
		// numerator: value in the calc's unit -> row's unit; the denominator
		// works the other way round.
		if (c && r && c[0] === r[0]) scale *= i === 0 ? c[1] / r[1] : r[1] / c[1];
	}
	return scale;
}

const NUM = `-?[${D}]+(?:\\.[${D}]+)?`;
const RANGE = new RegExp(`^(${NUM})(?:[-–](${NUM}))?${END}`, "u");

/** The check of one number. */
export type Bedomning = {
	drivare: string;
	falt: string;
	varde: string; // the value as the report shows it
	kalla: Kalla | null; // what the extraction stated
	ursprung: Ursprung | null; // the stated origin, null when there is none
	problem: string; // "" when the statement holds
	underlag: string; // what the check found, for the reader
	godkant: string; // how it departs from what was approved, or ""
};

export function ok(b: Bedomning): boolean {
	return !b.problem;
}

export function asDict(b: Bedomning): Record<string, unknown> {
	return {
		drivare: b.drivare,
		falt: b.falt,
		varde: b.varde,
		ursprung: b.ursprung,
		parametrar: b.kalla ? [...b.kalla.parametrar] : [],
		ok: ok(b),
		problem: b.problem,
		underlag: b.underlag,
		godkant: b.godkant,
	};
}

// --- library lookups ---------------------------------------------------------

type Library = Record<string, ParameterRow>;

/** The library rows by ID. With `view`, through parameterView(), so a
 * data-file row also carries the number the parameter view prints and the
 * line saying where it came from. */
export function library(kommun: Kommun, view = false): Library {
	const out: Library = {};
	for (const s of view ? parameterView(kommun) : parseParameterLibrary(kommun)) {
		for (const r of s.rows) put(out, r.id, r);
	}
	return out;
}

/** A data-register entry by name. DATA_CITIZEN_SURVEY also finds
 * DATA_CITIZEN_SURVEY_2024, but only a year may follow: a bare prefix such as
 * DATA would otherwise match any file and pass as the municipality's data. */
export function registerEntry(name: string, register: Readonly<Record<string, RegisterEntry>>): RegisterEntry | null {
	for (const [key, entry] of Object.entries(register)) {
		if (key === name) return entry;
		const rest = key.startsWith(`${name}_`) ? key.slice(name.length + 1) : "";
		if (isdigit(rest)) return entry;
	}
	return null;
}

const BLANKS = new RegExp(`[${S}]`, "gu");

/** '0,12–0,18' -> [0.12, 0.18]; '~30' -> [30, 30]; '97 233' -> [97233, 97233].
 * null for anything that is not a plain number or range (LOOKUP, formulas). */
export function cellRange(cell: string | null): [number, number] | null {
	let s = strip(rstripChars(strip(cell || "").replace(/^[~≈]+/u, ""), "%"));
	s = s.replace(BLANKS, "").replaceAll(",", ".");
	const m = RANGE.exec(s);
	if (!m) return null;
	const lo = pyFloat(m[1] ?? "");
	const hi = m[2] !== undefined ? pyFloat(m[2]) : lo;
	return [pyMin(lo, hi), pyMax(lo, hi)];
}

type Cell = "standard" | "lokalt";

/** Is `value`, converted to the row's unit by `scale`, one the library row
 * holds in `cells`? null when those cells hold no plain number to compare
 * with (a LOOKUP into a data file, a formula). */
export function holds(
	value: number,
	row: Partial<ParameterRow>,
	scale = 1.0,
	cells: readonly Cell[] = ["standard", "lokalt"],
): boolean | null {
	const ranges = cells.flatMap((c) => {
		const r = cellRange(row[c] ?? "");
		return r ? [r] : [];
	});
	if (!ranges.length) return null;
	const x = Math.abs(value) * scale;
	return ranges.some(([lo, hi]) => lo * (1 - TOLERANS) - 1e-12 <= x && x <= hi * (1 + TOLERANS) + 1e-12);
}

/** One library row as the Underlag column shows it. A data-file row shows
 * what the parameter view shows: the number in the file and the line saying
 * what was read from which file, or READS_AT_ANALYSIS. Never the LOOKUP
 * expression, and never a number guessed here. */
export function rowText(pid: string, row: Partial<ParameterRow>): string {
	const provenance = row.provenance ?? "";
	const prov = own(PROV_TEXT, provenance) ?? provenance;
	if (provenance !== "datafil") return strip(`${pid} (${prov}: ${row.value_used} ${row.enhet})`);
	let value = row.value_display || READS_AT_ANALYSIS;
	if (value !== READS_AT_ANALYSIS) value = strip(`${value} ${row.enhet}`);
	const note = rstripChars(strip(row.value_note || ""), ".");
	return `${pid} (${prov}: ${value}${note ? `. ${note}` : ""})`;
}

// --- the check ---------------------------------------------------------------

// Fields where 0 means "no change" (the schema default). a0 and ef0 can never
// be 0: driverFromDict refuses them.
const NOLLFALT: readonly string[] = ["g_a", "g_ef", "delta_a", "delta_ef"];

function isTriple(v: number | Triple): v is Triple {
	return typeof v === "object";
}

export function isZero(v: number | Triple): boolean {
	if (isTriple(v)) return v.min === v.med && v.med === v.max && v.max === 0;
	return pyFloat(v) === 0;
}

export function isOne(v: number | Triple): boolean {
	return isTriple(v) && v.min === v.med && v.med === v.max && v.max === 1.0;
}

// getattr(driver, falt)
function field(d: Driver, falt: string): number | Triple {
	switch (falt) {
		case "a0":
		case "ef0":
		case "terr":
		case "cons":
		case "overlap":
		case "g_a":
		case "g_ef":
		case "delta_a":
		case "delta_ef":
		case "attribution":
			return d[falt];
	}
	throw new AttributeError(`'Driver' object has no attribute ${repr(falt)}`);
}

export function value(driver: Driver, falt: string): number {
	const v = field(driver, falt);
	return isTriple(v) ? v.med : pyFloat(v);
}

/** -> [stated origin, problem or "", what the check found]. `scaleFor` gives
 * the unit step from the calc's unit to a library row's unit. */
export function check(
	x: number,
	kalla: Kalla | null,
	lib: Readonly<Library>,
	register: Readonly<Register>,
	scaleFor: (row: ParameterRow) => number = () => 1.0,
): [Ursprung | null, string, string] {
	if (kalla === null) return [null, "saknar källa", ""];
	const u = kalla.ursprung;
	if (u === null) {
		if (kalla.angivet) return [null, `okänt ursprung "${kalla.angivet}"`, ""];
		return [null, "saknar källa", ""];
	}

	if (u === "parameterbibliotek") {
		if (!kalla.parametrar.length) return [u, "anger biblioteket men ingen parameter", ""];
		const unknown = kalla.parametrar.filter((p) => !Object.hasOwn(lib, p));
		if (unknown.length) return [u, `finns inte i parameterbiblioteket: ${unknown.join(", ")}`, ""];
		const rows = kalla.parametrar.flatMap((p) => {
			const r = own(lib, p);
			return r ? [[p, r] as const] : [];
		});
		let underlag = rows.map(([p, r]) => rowText(p, r)).join("; ");
		const only = rows.length === 1 ? rows[0] : undefined;
		if (only) {
			const row = only[1];
			// A data-file row's value is whatever the file says; its standard
			// cell is only the fallback, so a mismatch with it proves nothing.
			const held = row.provenance === "datafil" ? null : holds(x, row, scaleFor(row));
			if (held === false) return [u, "värdet står inte i biblioteket", underlag];
			if (held === null) underlag += ". Värdet slås upp eller räknas fram och jämförs inte här";
			if (kalla.not_) underlag += `. ${kalla.not_}`;
			return [u, "", underlag];
		}
		if (!kalla.not_) return [u, "uträknat ur flera parametrar men uträkningen saknas", underlag];
		return [u, "", `${underlag}. Uträkning: ${kalla.not_}`];
	}

	if (u === "kommundata") {
		if (!kalla.parametrar.length) return [u, "anger kommunens data men inget lokalt värde eller datafil", ""];
		const found: [string, ParameterRow | null][] = [];
		const texts: string[] = [];
		const missing: string[] = [];
		for (const ref of kalla.parametrar) {
			const row = own(lib, ref);
			if (row !== undefined) {
				if (row.provenance === "lokal" || row.provenance === "datafil") {
					found.push([ref, row]);
					texts.push(rowText(ref, row));
				} else {
					missing.push(`${ref} har bara ett schablonvärde`);
				}
				continue;
			}
			const entry = registerEntry(ref, register);
			if (entry !== null && entry.exists && entry.read) {
				found.push([ref, null]);
				texts.push(`Datafil: ${datafilName(ref, entry)}`);
			} else if (entry !== null && !entry.read) {
				missing.push(`${ref} läses inte av CAIA, så inget värde ur den nådde kalkylen`);
			} else if (entry !== null) {
				missing.push(`datafilen för ${ref} finns inte`);
			} else {
				missing.push(`${ref} finns varken i biblioteket eller bland datafilerna`);
			}
		}
		let underlag = texts.join("; ");
		if (missing.length) return [u, `kommunen har ingen sådan data: ${missing.join("; ")}`, underlag];
		const row = found.length === 1 ? found[0]?.[1] : null;
		if (row && holds(x, row, scaleFor(row), ["lokalt"]) === false) {
			return [u, "värdet står inte i kommunens data", underlag];
		}
		if (kalla.not_) underlag += `. ${kalla.not_}`;
		return [u, "", underlag];
	}

	if (u === "extern") {
		if (!kalla.kalla) return [u, "extern källa utan namngiven källa", kalla.not_];
		return [u, "", kalla.kalla + (kalla.not_ ? `. ${kalla.not_}` : "")];
	}

	return [u, "", kalla.not_]; // antagande
}

// --- formatting --------------------------------------------------------------

/** Swedish number: space thousands, decimal comma, three significant digits
 * below 10 so an emission factor of 0.012 is not shown as 0. */
export function num(x: number): string {
	if (x === 0) return "0";
	const a = Math.abs(x);
	let s: string;
	if (a >= 1000) s = intText(x).replaceAll(",", " ");
	else if (a >= 10) s = rstripChars(rstripChars(fixed(x, 1), "0"), ".");
	else {
		s = general(x, 3);
		if (s.includes("e")) s = rstripChars(rstripChars(fixed(x, 6), "0"), ".");
	}
	return s.replaceAll(".", ",");
}

export function pct(x: number): string {
	return `${num(x * 100)} %`;
}

export function valueText(driver: Driver, falt: string): string {
	const v = field(driver, falt);
	if (falt === "a0") return strip(`${num(driver.a0)} ${driver.a0_unit}`);
	if (falt === "ef0") return strip(`${num(driver.ef0)} ${driver.ef0_unit}`);
	if (isTriple(v) && !(v.min === v.med && v.med === v.max)) return `${pct(v.med)} (${pct(v.min)} till ${pct(v.max)})`;
	return pct(isTriple(v) ? v.med : v);
}

/** Safe inside a markdown table cell. The backslash first, or one already
 * standing before a "|" undoes the escape. */
export function cell(s: string | null): string {
	return words(s || "").join(" ").replaceAll("\\", "\\\\").replaceAll("|", "\\|");
}

// --- public API --------------------------------------------------------------

// A (driver index, field) key, written as Python writes the tuple.
const bindKey = (nr: number, falt: string) => `(${nr}, ${repr(falt)})`;

/** (driver index, field) -> how the number departs from what the user
 * approved. {} when nothing departs or there is nothing to compare with; null
 * when the comparison itself failed, so the section can say so. */
export function bindning(model: CalcModel, history: readonly unknown[] | null): Record<string, string> | null {
	if (history === null) return {};
	let found: ReturnType<typeof granskaApproved>;
	try {
		found = granskaApproved(model, history);
	} catch {
		// The comparison must not take the section down.
		return null;
	}
	const out = new Map<string, string[]>();
	for (const a of found) {
		const key = bindKey(a.nr, a.falt);
		const list = out.get(key) ?? [];
		list.push(a.problem);
		out.set(key, list);
	}
	const bind: Record<string, string> = {};
	for (const [k, v] of out) put(bind, k, v.join("; "));
	return bind;
}

/** One assessment per input number per driver, in driver order. With the
 * conversation, each number is also compared with what the user approved. */
export function granska(kommun: Kommun, model: CalcModel, history: readonly unknown[] | null = null): Bedomning[] {
	return assess(kommun, model, bindning(model, history) ?? {});
}

function assess(kommun: Kommun, model: CalcModel, bind: Readonly<Record<string, string>>): Bedomning[] {
	const lib = library(kommun, true);
	const register = parseFileRegister(kommun);
	const out: Bedomning[] = [];
	model.drivers.forEach((d, nr) => {
		// An optional input is checked only when the analysis set it: an
		// attribution of 1 is the default, not a number anyone produced.
		const valfria = VALFRIA_KALLFALT.filter((f) => !isOne(field(d, f)));
		for (const falt of [...KALLFALT, ...valfria]) {
			const kalla = own(d.kallor, falt) ?? null;
			const avvikelse = own(bind, bindKey(nr, falt)) ?? "";
			if (kalla === null && NOLLFALT.includes(falt) && isZero(field(d, falt))) {
				// A trend or effect of exactly 0 with nothing stated is the
				// schema's own "no change" default. It is labelled as the
				// assumption it is, unless the approved assumptions say the
				// effect is not 0.
				out.push({
					drivare: d.name,
					falt,
					varde: valueText(d, falt),
					kalla: null,
					ursprung: "antagande",
					problem: avvikelse,
					underlag: "Ingen förändring angiven i analysen, kalkylen räknar med 0",
					godkant: avvikelse,
				});
				continue;
			}
			let [ursprung, problem, underlag] = check(value(d, falt), kalla, lib, register, (row) =>
				unitScale(falt, d, row.enhet),
			);
			if (avvikelse) problem = problem ? `${problem}; ${avvikelse}` : avvikelse;
			out.push({ drivare: d.name, falt, varde: valueText(d, falt), kalla, ursprung, problem, underlag, godkant: avvikelse });
		}
		for (const falt of KLIMATFALT) {
			const avvikelse = own(bind, bindKey(nr, falt)) ?? "";
			if (avvikelse) {
				out.push({
					drivare: d.name,
					falt,
					varde: num(d[falt]),
					kalla: null,
					ursprung: null,
					problem: avvikelse,
					underlag: "",
					godkant: avvikelse,
				});
			}
		}
	});
	return out;
}

const isKlimat = (falt: string) => (KLIMATFALT as readonly string[]).includes(falt);

export function summera(bedomningar: readonly Bedomning[]): Record<string, number> {
	const counts: Record<string, number> = Object.fromEntries(URSPRUNG.map((u) => [u, 0]));
	for (const b of bedomningar) {
		if (ok(b) && b.ursprung !== null) counts[b.ursprung] = (counts[b.ursprung] ?? 0) + 1;
	}
	counts.kontrollera = bedomningar.filter((b) => !ok(b)).length;
	counts.totalt = bedomningar.filter((b) => !isKlimat(b.falt)).length;
	return counts;
}

// What the section says about the comparison with the approved steps
// (godkant), by its outcome. null: no conversation was given.
export const JAMFORT: Readonly<Record<string, string>> = {
	ja:
		"Talen är också jämförda med baslinjen och antagandena som godkändes i " +
		"steg 3 och 4. Ett tal som avviker tydligt från dem står under Kontrollera först.",
	utan_baslinje:
		"Antagandena är jämförda med dem som godkändes i steg 4. Ett tal som " +
		"avviker tydligt står under Kontrollera först. Aktiviteten och " +
		"emissionsfaktorn basåret kunde inte jämföras, eftersom samtalet saknar en " +
		"godkänd baslinje.",
	inget:
		"Talen kunde inte jämföras med de godkända antagandena, eftersom samtalet " +
		"saknar ett godkänt evidenssteg.",
	fel: "Talen kunde inte jämföras med de godkända antagandena, på grund av ett fel i kontrollen.",
};

function ursprungText(u: Ursprung | null): string {
	if (u === null) throw new KeyError("None");
	return URSPRUNG_TEXT[u];
}

function faltnamn(falt: string): string {
	const name = own(FALTNAMN, falt);
	if (name === undefined) throw new KeyError(repr(falt));
	return name;
}

/** The report section, in markdown. `jamfort` is a key of JAMFORT. */
export function render(bedomningar: readonly Bedomning[], jamfort: string | null = null): string {
	const c = summera(bedomningar);
	const lines = [
		RUBRIK,
		"",
		`Kalkylen bygger på ${c.totalt} inmatade tal. ` +
			`${c.parameterbibliotek} kommer ur parameterbiblioteket, ` +
			`${c.kommundata} ur kommunens egen data, ` +
			`${c.extern} från externa källor och ` +
			`${c.antagande} är analysens egna antaganden.` +
			(c.kontrollera ? ` ${c.kontrollera} behöver kontrolleras.` : ""),
		"",
		"Resultaten räknas fram av programmet ur de här talen. Klimatfaktorerna " +
			"(territoriellt, konsumtion, överlapp) och tidsplanen är metodval och står i kalkylen.",
	];
	const said = jamfort === null ? undefined : own(JAMFORT, jamfort);
	if (said !== undefined) lines.push("", said);
	const problems = bedomningar.filter((b) => !ok(b));
	if (problems.length) {
		lines.push("", "### Kontrollera först", "");
		for (const b of problems) {
			const stated = b.ursprung !== null ? ` Angivet: ${ursprungText(b.ursprung).toLowerCase()}.` : "";
			lines.push(`- **${b.drivare}, ${faltnamn(b.falt).toLowerCase()}**, värde ${b.varde}: ${b.problem}.${stated}`);
		}
	}
	lines.push("", "| Drivare | Tal | Värde | Ursprung | Underlag |", "|---|---|---|---|---|");
	for (const b of bedomningar) {
		let origin: string;
		if (ok(b)) origin = ursprungText(b.ursprung);
		else if (isKlimat(b.falt)) origin = "Kontrollera (metodval i evidenssteget)";
		else if (b.ursprung !== null) origin = `Kontrollera (${ursprungText(b.ursprung).toLowerCase()})`;
		else origin = "Saknas";
		const underlag = ok(b) ? b.underlag : [b.problem, b.underlag].filter((x) => x).join("; ");
		lines.push(
			`| ${cell(b.drivare)} | ${cell(faltnamn(b.falt))} | ${cell(b.varde)} | ${cell(origin)} | ${cell(underlag)} |`,
		);
	}
	return lines.join("\n");
}

export const SAKNAS = [
	RUBRIK,
	"",
	"Källmarkering saknas för den här körningen. Kalkylen räknades av språkmodellen i " +
		"stället för av programmet, så talens ursprung kunde inte kontrolleras mot " +
		"parameterbiblioteket. Kör om analysen för att få källmarkeringen.",
].join("\n");

// For a run where the calc itself worked but this check failed. SAKNAS says
// the language model did the math, which would then be false.
export const KONTROLL_FEL = [
	RUBRIK,
	"",
	"Källmarkeringen kunde inte tas fram för den här körningen, på grund av ett fel i " +
		"kontrollen. Kalkylen är räknad av programmet, men talens ursprung är inte " +
		"kontrollerat mot parameterbiblioteket. Kör om analysen för att få källmarkeringen.",
].join("\n");

/** -> [assessments as dicts for the API, the markdown section]. With the
 * conversation, the numbers are also compared with what was approved. */
export function kallmarkering(
	kommun: Kommun,
	model: CalcModel,
	history: readonly unknown[] | null = null,
): [Record<string, unknown>[], string] {
	const bind = bindning(model, history);
	let jamfort: string | null;
	if (history === null) jamfort = null;
	else if (bind === null) jamfort = "fel";
	else jamfort = omfang(history);
	const b = assess(kommun, model, bind ?? {});
	return [b.map(asDict), render(b, jamfort)];
}

/** What the extraction agent may call kommundata, and the library's IDs.
 * Built from the profile, so a profile without local data says so and the
 * agent has no local names to borrow. */
export function kommundataBlock(kommun: Kommun): string {
	const lib = library(kommun);
	const rows = Object.entries(lib);
	const lokala = rows
		.filter(([, r]) => r.provenance === "lokal" || r.provenance === "datafil")
		.map(([pid, r]) => `- ${pid}: ${r.beskrivning} (${PROV_TEXT[r.provenance]}, ${r.enhet})`);
	const filer = Object.entries(parseFileRegister(kommun))
		.filter(([, e]) => e.exists && e.read)
		.map(([name, e]) => `- ${name}: ${e.beskrivning}`);
	const parts = ["<kommundata>"];
	if (lokala.length || filer.length) {
		parts.push("Kommunens egna värden i parameterbiblioteket:", ...(lokala.length ? lokala : ["- (inga)"]));
		parts.push("Kommunens datafiler:", ...(filer.length ? filer : ["- (inga)"]));
	} else {
		parts.push('Kommunen har ingen egen data registrerad. Använd inte ursprung "kommundata".');
	}
	parts.push("</kommundata>", "", "<parameter_ids>", "Parameter_ID som finns i parameterbiblioteket (enhet):");
	parts.push(...rows.map(([pid, r]) => `- ${pid} (${r.enhet})`));
	parts.push("</parameter_ids>");
	return parts.join("\n");
}
