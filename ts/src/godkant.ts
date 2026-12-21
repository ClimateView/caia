// Port of next/src/caia/godkant.py. Bind the calc's inputs to what the user
// approved (security review S21).
//
// In step 4 the user approves the assumptions per driver, in step 3 the
// baseline. Step 5 has a language model read the numbers back out of the
// conversation (agents/kalkyl_extract), and the engine computes on what it
// read. This compares the two. Approved means an assistant turn the user moved
// on from with the step's bridge line (pipeline.BRIDGE), the latest such turn
// per step. Each extracted driver is matched by name to an approved driver,
// and its numbers are compared with that driver's blocks:
//
//   a0, ef0             the baseline's "A0:" / "EF0:" line for the driver.
//   g_a, g_ef           anywhere in the driver's baseline and evidens blocks,
//                       or the approved profile. Medel only.
//   delta_a, delta_ef,  the evidens parameter the extraction read the effect
//   attribution         from, or a recipe of two or three parameters that
//                       gives two scenarios and must give the third.
//
// A number passes when the approved text holds it (as written, as a percent
// or one unit step away, within its written precision), when it is within
// FACTOR of the approved value for its slot, when it is the base the forecast
// prompt prescribes for an outer scenario that takes the whole activity away,
// or when there is no approved value to compare it with. The Python's
// docstring has the measurement behind each rule. A number that does not pass
// is marked in *Talens ursprung* (kallmarkering); the check never stops or
// changes the calculation.

import { type CalcModel, type Driver, type Scenario, type Triple, tripleGet } from "./calc/schema.ts";
import { DRIVER, parseDriverBody } from "./evidence.ts";
import { UPPFOLJNING } from "./mode.ts";
import { BRIDGE } from "./pipeline.ts";
import {
	AttributeError,
	D,
	END,
	finditer,
	general,
	intText,
	isdigit,
	KeyError,
	lstrip,
	lstripChars,
	NOT_AFTER_WORD,
	possessive,
	pyFloat,
	pyInt,
	pyLen,
	pyMax,
	pyMin,
	repr,
	rstrip,
	S,
	splitlines,
	strip,
	stripChars,
	WORD,
} from "./py.ts";

// How far a number may move from the approved value for its slot before it is
// marked.
export const FACTOR = 1.5;

const STEPS = ["intake", "emap", "baslinje", "evidens"] as const;
const SCENARIOS: readonly Scenario[] = ["min", "med", "max"];
const SWAP: Readonly<Record<Scenario, Scenario>> = { min: "max", med: "med", max: "min" };

// With IGNORECASE Python also matches the dotless ı and the dotted İ for i.
const fold = (word: string) => word.replace(/[iI]/g, "[iIıİ]");
// [a-zåäö] under Python's IGNORECASE.
const LETTER_I = "a-zA-ZåäöÅÄÖ\\u0130\\u0131\\u017f\\u212a\\u212b";

// A number as the agents write them: "2,16e6", "1 300 000", "−0,92", "15 %",
// "1,3 miljoner", "3,0 × 10^6", "6,7·10⁻⁶". "milj." ends in its point, so no
// word boundary is asked after it.
const SUP = "[\\u2070\\xb9\\xb2\\xb3\\u2074-\\u2079]";
const NUMBER = new RegExp(
	`${NOT_AFTER_WORD}(?<![.,])([${D}]{1,3}(?:[ \\xa0\\u202f][${D}]{3})+|[${D}]+)(?:[.,]([${D}]+))?` +
		`(?:[ \\xa0]?[eE]([+\\-\\u2212]?[${D}]{1,2})(?![${D}])` +
		`|[ \\xa0]?[\\xd7x\\xb7][ \\xa0]?10(?:\\^([+\\-\\u2212]?[${D}]{1,2})(?![${D}])|([\\u207a\\u207b]?${SUP}{1,2})(?!${SUP})))?` +
		`(?:[ \\xa0]?(${fold("miljoner")}(?![${WORD}])|${fold("miljon")}(?![${WORD}])|${fold("milj")}\\.|tusen(?![${WORD}])))?`,
	"iu",
);
const SUPERSCRIPT: Readonly<Record<string, string>> = {
	"⁺": "+",
	"⁻": "-",
	"⁰": "0",
	"¹": "1",
	"²": "2",
	"³": "3",
	"⁴": "4",
	"⁵": "5",
	"⁶": "6",
	"⁷": "7",
	"⁸": "8",
	"⁹": "9",
};
const MULT: Readonly<Record<string, number>> = { miljoner: 1e6, miljon: 1e6, "milj.": 1e6, tusen: 1e3 };

export const SHARE = [1.0, 0.01] as const;
export const UNIT = [1.0, 1000.0, 0.001] as const;

const SLACK = 0.006;
const MAX_TOL = 0.06;

const W0 = possessive("[ \\t]", "*");
const W1 = possessive("[ \\t]", "+");
const EMPH = "(?:\\*{1,2}|_{1,2})";

// "A0: 2,16e6 (180 bilar × 12 000 km)", "EF0_enhet: kg CO2e/km (TTW)".
const SLOT = new RegExp(
	`^${W0}(?:[-*+]${W1})?${EMPH}?${W0}(A0|EF0)(_enhet)?${W0}${EMPH}?${W0}[:=]${W0}(.*)${END}`,
	"iu",
);
const PER_YEAR = new RegExp(`[${S}]*år|per[${S}]+år`, "iu");

// The parameter an effect is read from, by its name in the evidens block.
const NAMED: Readonly<Record<"attribution" | "delta_a" | "delta_ef", RegExp>> = {
	attribution: new RegExp(`${fold("attribution")}|${fold("tillskriv")}`, "iu"),
	delta_a: new RegExp(`(?:Δ|delta_?)[${S}]*A(?![${LETTER_I}])`, "iu"),
	delta_ef: new RegExp(`(?:Δ|delta_?)[${S}]*EF`, "iu"),
};

export const FALTNAMN: Readonly<Record<"g_a" | "g_ef", string>> = {
	g_a: "trenden för aktiviteten",
	g_ef: "trenden för emissionsfaktorn",
};

// The climate factors as the evidens block states them ("Territoriell_faktor:
// 0.05"). Written with two decimals at most.
const FACTOR_LINE = new RegExp(
	`^${W0}(?:[-*+]${W1})?${EMPH}?${W0}(${fold("Territoriell")}|Konsumtion|Overlap|Överlapp)_?faktor` +
		`${W0}${EMPH}?${W0}[:=]${W0}(?:\\*{1,2})?${W0}([${D}]+(?:[.,][${D}]+)?)(?![${D}]|[.,][${D}]|[ \\t]*%)`,
	"iu",
);
type FactorField = "terr" | "cons" | "overlap";
const FACTOR_FIELD: Readonly<Record<string, FactorField>> = {
	territoriell: "terr",
	konsumtion: "cons",
	overlap: "overlap",
	överlapp: "overlap",
};
export const FACTOR_LABEL: Readonly<Record<FactorField, string>> = {
	terr: "Territoriell_faktor",
	cons: "Konsumtion_faktor",
	overlap: "Overlap_faktor",
};
const FACTOR_TOL = 0.006;

function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
	return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** field -> the values the blocks state for it. */
export function factors(blocks: readonly Block[]): Partial<Record<FactorField, number[]>> {
	const out: Partial<Record<FactorField, number[]>> = {};
	for (const b of blocks) {
		for (const line of splitlines(b.text)) {
			const m = FACTOR_LINE.exec(line);
			if (!m) continue;
			const key = (m[1] ?? "").toLowerCase();
			const field = own(FACTOR_FIELD, key);
			if (field === undefined) throw new KeyError(repr(key));
			(out[field] ??= []).push(pyFloat((m[2] ?? "").replaceAll(",", ".")));
		}
	}
	return out;
}

export function decimal(x: number): string {
	return general(x, 6).replace(".", ",");
}

export type Num = {
	value: number; // absolute value
	digits: number; // significant digits as written
	neg: boolean; // written with a minus sign, for display only
	pct: boolean; // written as a percent, for display only
};

// 10 ** k as Python's float has it.
const tenTo = (k: number) => Number(`1e${k}`);

/** Num.tol: relative, half a unit in the last written digit, plus slack. */
export function numTol(n: Num): number {
	const exp = Math.floor(Math.log10(n.value));
	return pyMin((0.5 * tenTo(exp - n.digits + 1)) / n.value, MAX_TOL) + SLACK;
}

/** Num.text: Swedish, with the digits it was written with: 2,2e5 is 220 000.
 * Digits, a sign and a percent only, never the approved text itself (S20). */
export function numText(n: Num): string {
	const x = Number(general(n.value, n.digits));
	const s = x >= 1000 ? intText(x).replaceAll(",", " ") : general(x, n.digits).replace(".", ",");
	return (n.neg ? "−" : "") + s + (n.pct ? " %" : "");
}

// The n code points of s before index `at`, and from it.
const before = (s: string, at: number, n: number) => [...s.slice(Math.max(0, at - 2 * n), at)].slice(-n).join("");
const after = (s: string, at: number, n: number) => [...s.slice(at, at + 2 * n)].slice(0, n).join("");

export function numbers(text: string | null): Num[] {
	const src = text || "";
	const out: Num[] = [];
	for (const m of finditer(NUMBER, src)) {
		const whole = (m[1] ?? "").replace(/[ \xa0 ]/g, "");
		const frac = m[2] ?? "";
		let x = pyFloat(whole + (frac ? `.${frac}` : ""));
		const exp = m[3] || m[4] || [...(m[5] ?? "")].map((c) => SUPERSCRIPT[c] ?? c).join("");
		if (exp) x *= tenTo(pyInt(exp.replace("−", "-")));
		if (m[6]) {
			const key = m[6].toLowerCase();
			const mult = own(MULT, key);
			if (mult === undefined) throw new KeyError(repr(key));
			x *= mult;
		}
		if (x !== 0 && Number.isFinite(x)) {
			const end = m.index + m[0].length;
			const pre = [...rstrip(before(src, m.index, 2))];
			const last = pre[pre.length - 1] ?? "";
			const neg = ["-", "−", "–"].includes(last) && !isdigit(pre.length >= 2 ? (pre[pre.length - 2] ?? "") : "");
			const pct = lstrip(after(src, end, 2)).startsWith("%");
			out.push({ value: Math.abs(x), digits: pyLen(lstripChars(whole + frac, "0")) || 1, neg, pct });
		}
	}
	return out;
}

function isDict(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function get(d: Record<string, unknown>, key: string): unknown {
	return Object.hasOwn(d, key) ? d[key] : null;
}

/** step -> the latest assistant turn the user approved with that step's
 * bridge line. A turn the user gave feedback on instead is not approved. */
export function approved(history: readonly unknown[]): Record<string, string> {
	const out: Record<string, string> = {};
	const lines = new Map<string, string>(STEPS.map((s) => [BRIDGE[s], s]));
	for (let i = 0; i + 1 < history.length; i++) {
		const prev = history[i];
		const turn = history[i + 1];
		if (!(isDict(turn) && isDict(prev))) continue;
		const content = get(turn, "content");
		const step = typeof content === "string" ? lines.get(strip(content)) : undefined;
		const said = get(prev, "content");
		if (step && get(turn, "role") === "user" && get(prev, "role") === "assistant" && typeof said === "string") {
			out[step] = said;
		}
	}
	return out;
}

export type Block = { number: number; name: string; text: string };

/** The 'Drivare N: name' blocks of one step's text, each to the next driver
 * heading. Baslinje lists every driver twice (nuläge and BAU). */
export function blocks(text: string | null): Block[] {
	const src = text || "";
	const found = finditer(DRIVER, src);
	return found.map((m, i) => {
		const next = found[i + 1];
		const end = next ? next.index : src.length;
		return {
			number: pyInt(m.groups?.number ?? ""),
			name: stripChars(strip(m.groups?.name ?? ""), "*_ "),
			text: src.slice(m.index + m[0].length, end),
		};
	});
}

const STEM_WORD = new RegExp(`[${LETTER_I}éÉ0-9]{4,}`, "giu");

function stems(name: string): Set<string> {
	return new Set([...(name || "").matchAll(STEM_WORD)].map((m) => [...m[0].toLowerCase()].slice(0, 5).join("")));
}

export function plain(name: string | null): string {
	return ((name || "").toLowerCase().match(/[a-zåäöé0-9]+/g) ?? []).join(" ");
}

const DRIVER_PREFIX = new RegExp(`^[${S}]*Drivare[${S}]+([${D}]+)[${S}]*:`, "u");

/** The approved driver number with the same name, or else the one whose name
 * shares the largest part of its words with the extraction's name. null when
 * no name shares any, or when two drivers share as much: then the driver is
 * compared with all approved drivers, which can miss a deviation but never
 * invents one. */
export function matchDriver(name: string, named: readonly Block[]): number | null {
	const exact = new Set(named.filter((b) => plain(b.name) === plain(name)).map((b) => b.number));
	if (exact.size === 1) return [...exact][0] ?? null;
	const want = stems(name);
	const scores = new Map<number, number>();
	for (const b of named) {
		const have = stems(b.name);
		if (want.size && have.size) {
			const shared = [...want].filter((w) => have.has(w)).length;
			const score = shared / Math.min(want.size, have.size);
			scores.set(b.number, pyMax(score, scores.get(b.number) ?? 0.0));
		}
	}
	if (!scores.size) return null;
	const top = pyMax(...scores.values());
	const best = [...scores].filter(([, sc]) => sc === top).map(([n]) => n);
	return top > 0 && best.length === 1 ? (best[0] ?? null) : null;
}

// --- comparing one number -------------------------------------------------------

/** The pool holds x, after one of `scales`, within its written precision. */
export function held(x: number, pool: readonly Num[], scales: readonly number[]): boolean {
	return pool.some((n) => scales.some((s) => Math.abs(x - n.value * s) <= numTol(n) * n.value * s + 1e-12));
}

/** x is within FACTOR of one of `refs`, after one of `scales`. */
export function near(x: number, refs: readonly Num[], scales: readonly number[]): boolean {
	return refs.some((n) => scales.some((s) => (n.value * s) / FACTOR <= x && x <= n.value * s * FACTOR));
}

/** The numbers on each line labelled `label` ("A0", "EF0"), and the units its
 * _enhet lines give. */
export function slot(blocks: readonly Block[], label: string): [Num[][], string[]] {
	const lines: Num[][] = [];
	const units: string[] = [];
	for (const b of blocks) {
		for (const line of splitlines(b.text)) {
			const m = SLOT.exec(line);
			if (m && (m[1] ?? "").toUpperCase() === label) {
				if (m[2]) units.push(m[3] ?? "");
				else lines.push(numbers(m[3] ?? ""));
			}
		}
	}
	return [lines, units];
}

export type Param = { name: string; tid: boolean; mangd: boolean } & Record<Scenario, Num[]>;

/** The driver's approved parameters: name, and per scenario the numbers on
 * that scenario's line, the leading one first. */
export function params(blocks: readonly Block[]): Param[] {
	const out: Param[] = [];
	for (const b of blocks) {
		for (const p of parseDriverBody(b.text).parameters) {
			const nums = { min: numbers(p.min), med: numbers(p.med), max: numbers(p.max) };
			if (SCENARIOS.some((sc) => nums[sc].length)) {
				const label = `${p.name} ${p.enhet}`;
				out.push({
					name: p.name,
					tid: TIMING.test(label),
					mangd: !NOT_AMOUNT.test(label) && !isYear(nums),
					...nums,
				});
			}
		}
	}
	return out;
}

// A parameter about when, not how much: a half-life, a start-year share, a
// catch-up year. The extraction puts those on the ramp, never in an effect.
const TIMING = new RegExp(
	`${fold("halveringstid")}|startår|${fold("ikapp")}|end_year|${fold("half_life")}` +
		`|^[${S}]*år(?![${WORD}])|${NOT_AFTER_WORD}år[${S}]*${END}`,
	"iu",
);
// A parameter that cannot be one of the two an amount is multiplied from: an
// emission factor, or a point in time. Narrower than TIMING on purpose: that
// one takes every unit ending in "/år", which is how an amount per year is
// written.
const NOT_AMOUNT = new RegExp(
	`co2|${fold("koldioxid")}|(?<![${LETTER_I}])EF(?![${LETTER_I}])|${fold("emissionsfaktor")}|utsläppsfaktor` +
		`|${fold("halveringstid")}|startår|slutår|målår|årtal|${fold("ikapp")}|end_year|${fold("half_life")}`,
	"iu",
);

/** Every scenario's leading number is a calendar year (2027, 2028, 2030). */
export function isYear(nums: Partial<Record<string, readonly Num[]>>): boolean {
	const lead = Object.values(nums).flatMap((n) => (n?.[0] ? [n[0].value] : []));
	return lead.length > 0 && lead.every((v) => Number.isInteger(v) && 1990 <= v && v <= 2100);
}

const MAX_RECIPE_TOL = 0.08;
// Recipes are tried over this many of a driver's parameters at most (S19).
const RECIPE_PARAMS = 8;

/** scenario -> the approved numbers it must match. A parameter whose lines
 * hold two of the effect's three scenarios is the one the effect was read
 * from; the third scenario must match that parameter's line too. Nothing when
 * a parameter holds all three, or none holds two. */
export function anchors(v: Triple, ps: readonly Param[]): Partial<Record<Scenario, Num[]>> {
	const vals = { min: Math.abs(v.min), med: Math.abs(v.med), max: Math.abs(v.max) };
	const out: Partial<Record<Scenario, Num[]>> = {};
	for (const p of ps) {
		for (const mapping of [SCENARIOS, SCENARIOS.map((s) => SWAP[s])]) {
			const line = (sc: Scenario) => mapping[SCENARIOS.indexOf(sc)] ?? sc;
			const hits = new Set(SCENARIOS.filter((sc) => vals[sc] !== 0 && held(vals[sc], p[line(sc)], SHARE)));
			if (hits.size === 3) return {};
			if (hits.size === 2) {
				for (const sc of SCENARIOS) {
					if (!hits.has(sc) && vals[sc] !== 0 && p[line(sc)].length) (out[sc] ??= []).push(...p[line(sc)]);
				}
			}
		}
	}
	return out;
}

// How a parameter's number is read as a factor: as written, a percent as a
// share, or the complement of either ("60 % kvar" is a 40 % cut).
const KINDS = ["x", "pct", "c", "pct_c"] as const;
type Kind = (typeof KINDS)[number];

/** kind -> [factor, relative tolerance] for a parameter's leading number. */
export function variants(n: Num): Partial<Record<Kind, [number, number]>> {
	const tol = numTol(n);
	const out: Partial<Record<Kind, [number, number]>> = { x: [n.value, tol] };
	if (n.value >= 1) out.pct = [n.value / 100, tol];
	for (const [kind, comp] of [
		["x", "c"],
		["pct", "pct_c"],
	] as const) {
		const e = out[kind];
		if (e && 0 < e[0] && e[0] < 1) {
			const [v, t] = e;
			out[comp] = [1 - v, (t * v) / (1 - v)];
		}
	}
	return out;
}

function combinations(n: number, k: number): number[][] {
	const out: number[][] = [];
	const walk = (start: number, picked: number[]) => {
		if (picked.length === k) {
			out.push(picked);
			return;
		}
		for (let i = start; i < n; i++) walk(i + 1, [...picked, i]);
	};
	walk(0, []);
	return out;
}

function product<T>(items: readonly T[], k: number): T[][] {
	let out: T[][] = [[]];
	for (let i = 0; i < k; i++) out = out.flatMap((acc) => items.map((x) => [...acc, x]));
	return out;
}

function pairs<T>(xs: readonly T[]): [T, T][] {
	const out: [T, T][] = [];
	xs.forEach((a, i) => {
		for (const b of xs.slice(i + 1)) out.push([a, b]);
	});
	return out;
}

export type RecipeRow = Record<Scenario, [number, number] | null>;

/** The ways the extraction combines approved parameters into an effect, each
 * as scenario line -> [value, tolerance] or null: one parameter's leading
 * number, or two or three multiplied, any of them over the driver's own level.
 * A recipe is the same in every scenario, which is what lets two scenarios
 * vouch for the third. Built once per driver. */
export function recipeTable(allParams: readonly Param[], levels: readonly number[]): RecipeRow[] {
	const ps = allParams.filter((p) => !p.tid).slice(0, RECIPE_PARAMS);
	const vr = ps.map((p) => ({
		min: p.min[0] ? variants(p.min[0]) : {},
		med: p.med[0] ? variants(p.med[0]) : {},
		max: p.max[0] ? variants(p.max[0]) : {},
	}));
	const table: RecipeRow[] = [];
	for (const size of [1, 2, 3]) {
		for (const picked of combinations(ps.length, size)) {
			for (const which of product(KINDS, size)) {
				const base: Record<Scenario, [number, number] | null> = { min: null, med: null, max: null };
				for (const sc of SCENARIOS) {
					let v: number | null = 1.0;
					let t = 0.0;
					for (let i = 0; i < size; i++) {
						const e = vr[picked[i] ?? 0]?.[sc][which[i] ?? "x"];
						if (!e) {
							v = null;
							break;
						}
						v = v * e[0];
						t = t + e[1];
					}
					base[sc] = v === null || v === 0 ? null : [v, t];
				}
				if (SCENARIOS.filter((sc) => base[sc] !== null).length < 2) continue;
				for (const lv of [null, ...levels]) {
					const row: RecipeRow = { min: null, med: null, max: null };
					for (const sc of SCENARIOS) {
						const b = base[sc];
						const by = lv !== null && lv !== 0;
						row[sc] = b === null ? null : [by ? b[0] / lv : b[0], pyMin(b[1] + (by ? SLACK : 0), MAX_RECIPE_TOL)];
					}
					table.push(row);
				}
			}
		}
	}
	return table;
}

/** x as two parameters multiplied, each from any scenario's line, either one
 * over the driver's level. Evidens blocks tell the extraction to do this in
 * the outer scenarios, so it explains a min or max value, never a med. */
export function mixed(x: number, allParams: readonly Param[], levels: readonly number[]): boolean {
	const ps = allParams.filter((p) => !p.tid).slice(0, RECIPE_PARAMS);
	for (const [p, q] of pairs(ps)) {
		for (const [s1 = "min", s2 = "min"] of product(SCENARIOS, 2)) {
			const a = p[s1][0];
			const b = q[s2][0];
			if (!(a && b)) continue;
			for (const [va, ta] of Object.values(variants(a))) {
				for (const [vb, tb] of Object.values(variants(b))) {
					for (const lv of [null, ...levels]) {
						const by = lv !== null && lv !== 0;
						const c = by ? (va * vb) / lv : va * vb;
						const t = pyMin(ta + tb + (by ? SLACK : 0), MAX_RECIPE_TOL);
						if (c !== 0 && Math.abs(x - c) <= t * c + 1e-12) return true;
					}
				}
			}
		}
	}
	return false;
}

/** x as the largest amount the scenarios give: two amount parameters
 * multiplied on one outer scenario line, after one unit step. The forecast
 * extraction prompt puts a0 there when a scenario takes more than the whole
 * baseline away (agents/kalkyl_extract, the rule on a delta below -1). Kept
 * narrow: the base is larger than the baseline's own A0, it is the larger of
 * the pair's two outer products, and neither factor is an emission factor or
 * a year. */
export function floorBase(x: number, allParams: readonly Param[], refs: readonly Num[]): boolean {
	if (!refs.length || !refs.every((r) => x > r.value)) return false;
	const amounts = allParams.filter((p) => p.mangd).slice(0, RECIPE_PARAMS);
	// One reading per number: a percent is a share, anything else is as written.
	const factor = (n: Num) => (n.pct ? n.value / 100 : n.value);
	for (const [p, q] of pairs(amounts)) {
		const lines = (["min", "max"] as const).map((ln) => [p[ln][0], q[ln][0]] as const);
		const outer: [number, number][] = [];
		for (const [a, b] of lines) {
			if (!(a && b)) break;
			outer.push([factor(a) * factor(b), pyMin(numTol(a) + numTol(b), MAX_RECIPE_TOL)]);
		}
		const [lo, hi] = outer;
		if (!lo || !hi) continue;
		const [c, t] = hi[0] > lo[0] || (hi[0] === lo[0] && hi[1] > lo[1]) ? hi : lo;
		if (UNIT.some((s) => Math.abs(x - c * s) <= t * c * s + 1e-12)) return true;
	}
	return false;
}

/** scenario -> what a recipe that gives the other two scenarios gives for it.
 * null when one recipe gives all three: the effect is accounted for. */
export function recipeAnchors(v: Triple, table: readonly RecipeRow[]): Partial<Record<Scenario, number[]>> | null {
	const vals = { min: Math.abs(v.min), med: Math.abs(v.med), max: Math.abs(v.max) };
	if (new Set(SCENARIOS.map((sc) => vals[sc]).filter((x) => x !== 0)).size < 2) return {};
	const out: Partial<Record<Scenario, number[]>> = {};
	for (const row of table) {
		for (const swapped of [false, true]) {
			const got = (sc: Scenario) => row[swapped ? SWAP[sc] : sc];
			const hits = SCENARIOS.filter((sc) => {
				const g = got(sc);
				return vals[sc] !== 0 && g !== null && Math.abs(vals[sc] - g[0]) <= g[1] * g[0];
			});
			if (hits.length === 3) return null;
			if (hits.length === 2) {
				for (const sc of SCENARIOS) {
					const g = got(sc);
					if (!hits.includes(sc) && vals[sc] !== 0 && g !== null) (out[sc] ??= []).push(g[0]);
				}
			}
		}
	}
	return out;
}

// --- the check -------------------------------------------------------------------

/** One input number that does not match what the user approved. */
export type Avvikelse = {
	nr: number; // the driver's index in the model
	drivare: string;
	falt: string;
	scenario: string; // "min"/"med"/"max", "" for a single value
	varde: number;
	problem: string; // for the reader, Swedish
};

export function scen(sc: string): string {
	return own({ min: "min", med: "medel", max: "max" }, sc) ?? sc;
}

/** What the comparison could compare with: "ja" (baseline and assumptions),
 * "utan_baslinje" (assumptions only), "inget" (no approved evidens turn with
 * driver blocks: nothing is compared). */
export function omfang(history: readonly unknown[] | null): string {
	const steps = approved(history || []);
	if (!blocks(steps.evidens ?? "").length) return "inget";
	if (!blocks(steps.baslinje ?? "").length) return "utan_baslinje";
	return "ja";
}

type Effect = "delta_a" | "delta_ef" | "attribution";

function effect(d: Driver, falt: Effect | "g_a" | "g_ef"): Triple {
	return d[falt];
}

function climate(d: Driver, falt: string): number {
	if (falt === "terr" || falt === "cons" || falt === "overlap") return d[falt];
	throw new AttributeError(`'Driver' object has no attribute ${repr(falt)}`);
}

/** Every input number of `model` that does not match the approved turns of
 * `history`. Empty when there is no approved evidens turn: then there is
 * nothing to compare with. */
export function granska(model: CalcModel, history: readonly unknown[] | null): Avvikelse[] {
	const steps = approved(history || []);
	if (steps.evidens === undefined) return [];
	const evBlocks = blocks(steps.evidens);
	if (!evBlocks.length) return [];
	const basBlocks = blocks(steps.baslinje ?? "");
	const profile = steps.intake ?? "";
	const out: Avvikelse[] = [];
	model.drivers.forEach((d, nr) => {
		const add = (falt: string, scenario: string, varde: number, problem: string) =>
			out.push({ nr, drivare: d.name, falt, scenario, varde, problem });
		const n = matchDriver(d.name, [...evBlocks, ...basBlocks]);
		// The drivers keep their order and often their "Drivare N:", so the
		// driver in the same place is the calculation's own as well.
		const mine = new Set<number>(n !== null ? [n, nr + 1] : []);
		const prefix = DRIVER_PREFIX.exec(d.name || "");
		if (mine.size && prefix) mine.add(pyInt(prefix[1] ?? ""));
		const ownEv = evBlocks.filter((b) => mine.has(b.number));
		const mineEv = ownEv.length ? ownEv : evBlocks;
		const ownBas = basBlocks.filter((b) => mine.has(b.number));
		const mineBas = ownBas.length ? ownBas : basBlocks;
		const basePool = numbers([...mineBas, ...mineEv].map((b) => b.text).join("\n"));
		const pool = [...basePool, ...numbers(profile)];
		const ps = params(mineEv);
		const floored =
			model.mode !== UPPFOLJNING &&
			(["min", "max"] as const).some((sc) => Math.abs(tripleGet(d.delta_a, sc) + 1.0) < 1e-6);

		for (const [falt, label, unit] of [
			["a0", "A0", d.a0_unit],
			["ef0", "EF0", d.ef0_unit],
		] as const) {
			const raw = d[falt];
			const x = Math.abs(raw);
			const [lines, units] = slot(mineBas, label);
			if (
				x === 0 ||
				!lines.length ||
				lines.some((ln) => !ln[0] || ln[0].value === 0) ||
				units.some((u) => PER_YEAR.test(u) !== PER_YEAR.test(unit || ""))
			) {
				continue;
			}
			// Only the line's leading number is the approved value.
			const refs = lines.flatMap((ln) => (ln[0] ? [ln[0]] : []));
			if (
				!(
					held(x, basePool, UNIT) ||
					near(x, refs, UNIT) ||
					(falt === "a0" && floored && floorBase(x, ps, refs))
				)
			) {
				const first = lines[0]?.[0];
				add(falt, "", raw, `avviker från baslinjen, som anger ${label} ${first ? numText(first) : ""}`);
			}
		}

		// Only the medel trend: the engine runs BAU on it in all three scenarios.
		for (const falt of ["g_a", "g_ef"] as const) {
			const v = effect(d, falt);
			const x = Math.abs(v.med);
			if (x !== 0 && !held(x, pool, SHARE)) {
				add(falt, "med", v.med, `${FALTNAMN[falt]} (${scen("med")}) står inte i baslinjen eller evidenssteget`);
			}
		}

		// The two rules below use one block: the one with the driver's exact
		// name, else the one its "Drivare N:" names, else the one name and
		// place agree on; none when they disagree.
		const exact = new Set(
			[...evBlocks, ...basBlocks].filter((b) => plain(b.name) === plain(d.name)).map((b) => b.number),
		);
		const sure =
			exact.size === 1 ? exact : prefix ? new Set([pyInt(prefix[1] ?? "")]) : mine.size === 1 ? mine : new Set<number>();
		const sureEv = evBlocks.filter((b) => sure.has(b.number));

		// The climate factors, against the driver's own block only.
		for (const [falt, values] of Object.entries(factors(sureEv))) {
			const x = climate(d, falt);
			if (values.some((v) => Math.abs(x - v) <= FACTOR_TOL)) continue;
			const label = own(FACTOR_LABEL, falt);
			if (label === undefined) throw new KeyError(repr(falt));
			add(falt, "", x, `avviker från evidenssteget, som anger ${label} ${decimal(values[0] ?? 0)}`);
		}

		// An effect of 0 in all three scenarios, where the driver's own
		// approved assumptions give one that is not 0, is a misreading.
		if (
			sureEv.length &&
			(["delta_a", "delta_ef"] as const).every((f) => SCENARIOS.every((sc) => tripleGet(effect(d, f), sc) === 0))
		) {
			for (const p of params(sureEv)) {
				const which = (["delta_a", "delta_ef"] as const).filter((f) => NAMED[f].test(p.name || ""));
				const med = p.med[0];
				if (which[0] && med && !p.tid) {
					add(
						which[0],
						"med",
						0.0,
						`effekten är 0 i alla tre scenarier, men det godkända antagandet anger ${numText(med)} för ${scen("med")}`,
					);
					break;
				}
			}
		}

		const levels = [d.a0, d.ef0].filter((x) => x !== 0).map(Math.abs);
		let table: RecipeRow[] | null = null;
		for (const falt of ["delta_a", "delta_ef", "attribution"] as const) {
			const v = effect(d, falt);
			if (falt === "attribution" && v.min === 1.0 && v.med === 1.0 && v.max === 1.0) continue;
			const named = ps.filter((p) => NAMED[falt].test(p.name || ""));
			const flagged = new Set<Scenario>();
			const anc = anchors(v, named.length ? named : ps);
			const approvedOn = (sc: Scenario) =>
				ps.flatMap((p) => (sc === "med" ? ["med" as const] : (["min", "max"] as const)).flatMap((ln) => p[ln]));
			for (const sc of SCENARIOS) {
				const refs = anc[sc];
				if (refs === undefined) continue;
				const x = Math.abs(tripleGet(v, sc));
				if (held(x, approvedOn(sc), SHARE) || near(x, refs, SHARE)) continue;
				flagged.add(sc);
				const first = refs[0];
				add(
					falt,
					sc,
					tripleGet(v, sc),
					`avviker från det godkända antagandet, som för ${scen(sc)} anger ${first ? numText(first) : ""}`,
				);
			}
			table ??= recipeTable(ps, levels);
			const ra = recipeAnchors(v, table);
			for (const sc of SCENARIOS) {
				const cands = ra?.[sc];
				if (!cands?.length || flagged.has(sc)) continue;
				const x = Math.abs(tripleGet(v, sc));
				if (
					held(x, approvedOn(sc), SHARE) ||
					cands.some((c) => c / FACTOR <= x && x <= c * FACTOR) ||
					(sc !== "med" && mixed(x, ps, levels))
				) {
					continue;
				}
				add(
					falt,
					sc,
					tripleGet(v, sc),
					`avviker från det de godkända antagandena ger för ${scen(sc)}, omkring ${numText({ value: cands[0] ?? 0, digits: 2, neg: false, pct: false })}`,
				);
			}
		}
	});
	return out;
}
