// Port of next/src/caia/calc/units.py. Unit words the calc can reason about,
// shared by the source check (kallmarkering) and the calc's own warnings
// (calc/engine).
//
// Units are free text written by the extraction model ("ton nyvara/år",
// "kg CO2e/kWh el"). Only the first word of a unit part is read, and only the
// words in PREFIX are understood. Everything else is treated as a count word
// (handlare, resor, fordonskm) that this module cannot convert.

import { D, S, decimal, splitOnce, strip, words } from "../py.ts";

export type Quantity = "massa" | "energi";
type Known = readonly [Quantity, number];

// word -> (quantity, size in the quantity's base unit: kg or kWh)
export const PREFIX: Readonly<Record<string, Known>> = {
	g: ["massa", 1e-3],
	kg: ["massa", 1.0],
	t: ["massa", 1e3],
	ton: ["massa", 1e3],
	wh: ["energi", 1e-3],
	kwh: ["energi", 1.0],
	mwh: ["energi", 1e3],
	gwh: ["energi", 1e6],
};

export const QUANTITY_TEXT: Readonly<Record<Quantity, string>> = { massa: "vikt", energi: "energi" };

const L = "a-zåäöéü";

function lookup<T>(table: Readonly<Record<string, T>>, key: string): T | null {
	return Object.hasOwn(table, key) ? (table[key] ?? null) : null;
}

/** The quantity and size of the first word of `part`, or null. */
export function prefix(part: string): Known | null {
	const ws = words(part.replaceAll("(", " "));
	return ws[0] === undefined ? null : lookup(PREFIX, ws[0].toLowerCase());
}

// "/" or the word "per" separates a quantity from what it is per.
const PER = new RegExp(`[${S}]*/[${S}]*|[${S}]+per[${S}]+`, "iu");
// Ton-kilometres in any spelling ("ton km", "ton-km", "t·km", "tkm") are one
// count word, never ton.
const TONKM = new RegExp(`(?<![a-zåäö])(?:ton|t)[${S}]*[-·*×.]?[${S}]*km(?![a-zåäö])`, "giu");
// A unit word: a letter, then letters (Swedish included), digits and ²/³.
// Hyphens and underscores end it, so "kWh-el" and "kWh_el" read as kWh.
const WORD = new RegExp(`[${L}][0-9${L}²³₂]*`, "giu");
const FIRST = new RegExp(`^[${S}]*\\(?[${S}]*([${L}][0-9${L}²³₂]*)`, "iu");
// Other spellings of the words in PREFIX, and the CO2e glued to a mass
// ("tCO2e", "kgCO2e"). Read only here: the source check's table is PREFIX.
const ALIAS: Readonly<Record<string, string>> = {
	gram: "g",
	kilo: "kg",
	kilogram: "kg",
	tonne: "ton",
	tonnes: "ton",
	wattimme: "wh",
	wattimmar: "wh",
	kilowattimme: "kwh",
	kilowattimmar: "kwh",
	megawattimme: "mwh",
	megawattimmar: "mwh",
	gigawattimme: "gwh",
	gigawattimmar: "gwh",
};
// Python's `$` also matches before a final newline; a unit word never has one.
const CO2 = /co(?:2|₂)(?:e|ekv|-?ekv)?$/iu;

function known(word: string): Known | null {
	let w = word.toLowerCase();
	if (!Object.hasOwn(PREFIX, w) && !Object.hasOwn(ALIAS, w) && CO2.test(w)) {
		w = w.replace(CO2, "");
	}
	return lookup(PREFIX, lookup(ALIAS, w) ?? w);
}

// A bare t or g joined to a word by a hyphen ("T-shirts", "t-bana") is part
// of that word, not a ton or a gram.
const BARE_HYPHEN = new RegExp(`(?<![0-9${L}])([tg])-(?=[${L}])`, "giu");

function norm(part: string): string {
	return (part || "").replace(TONKM, "tonkm").replace(BARE_HYPHEN, "$1");
}

function word(part: string): string {
	return FIRST.exec(norm(part))?.[1] ?? "";
}

/** The first mass or energy word anywhere in `part`, or "". */
function knownAnywhere(part: string): string {
	for (const [w] of norm(part).matchAll(WORD)) {
		if (known(w)) return w;
	}
	return "";
}

// Words that name no unit: "kg CO2e/enhet" is the schema's default when the
// extraction gives no unit, and says nothing about which unit is meant.
const GENERIC = new Set(["enhet", "enheten", "enheter", "unit"]);

function a0Part(a0Unit: string): string {
	return splitOnce(PER, norm(a0Unit))[0] ?? "";
}

/** The unit the activity is counted in: the first word before '/år'. */
export function a0Word(a0Unit: string): string {
	return word(a0Part(a0Unit));
}

function ef0Split(ef0Unit: string): string[] {
	return splitOnce(PER, norm(ef0Unit));
}

/** (numerator word, denominator word) of an emission factor unit, or null
 * when the unit has no denominator to compare. */
export function ef0Parts(ef0Unit: string): [string, string] | null {
	const [n, d] = ef0Split(ef0Unit);
	if (d === undefined) return null;
	const num = word(n ?? "");
	const den = word(d);
	return den ? [num, den] : null;
}

export type Mismatch = {
	kind: "quantity" | "prefix" | "count";
	a0: string;
	ef0: string;
	factor: number | null;
};

function compare(aWord: string, den: string): Mismatch | null {
	const a = known(aWord) as Known;
	const e = known(den) as Known;
	if (a[0] !== e[0]) return { kind: "quantity", a0: aWord, ef0: den, factor: null };
	if (a[1] !== e[1]) {
		return { kind: "prefix", a0: aWord, ef0: den, factor: Math.max(a[1], e[1]) / Math.min(a[1], e[1]) };
	}
	return null;
}

/** Why the activity's unit and the emission factor's unit do not fit
 * together, or null. See mismatch() in units.py for the three kinds. */
export function mismatch(a0Unit: string, ef0Unit: string): Mismatch | null {
	const split = ef0Split(ef0Unit);
	const parts = ef0Parts(ef0Unit);
	let aWord = a0Word(a0Unit);
	if (parts === null || !aWord) return null;
	let den = parts[1];
	if (GENERIC.has(aWord.toLowerCase()) || GENERIC.has(den.toLowerCase())) return null;
	const a = known(aWord);
	const e = known(den);
	if (a === null && e === null) return null;
	if (a === null) aWord = knownAnywhere(a0Part(a0Unit)) || aWord;
	else if (e === null) den = knownAnywhere(split[1] ?? "") || den;
	if (known(aWord) && known(den)) return compare(aWord, den);
	return { kind: "count", a0: aWord, ef0: den, factor: null };
}

/** What A0 must be multiplied by to be counted in the unit EF0 is per, when
 * the two are the same quantity at different sizes, or null. */
export function a0Scale(a0Unit: string, ef0Unit: string): { factor: number; a0: string; ef0: string } | null {
	const m = mismatch(a0Unit, ef0Unit);
	if (m === null || m.kind !== "prefix") return null;
	const a = known(m.a0) as Known;
	const e = known(m.ef0) as Known;
	return { factor: a[1] / e[1], a0: m.a0, ef0: m.ef0 };
}

// Size words and numbers in front of a unit word: "tusen km", "2 miljoner
// kWh", "kg CO2e per 100 km".
export const SIZE_WORDS: Readonly<Record<string, number>> = {
	hundra: 1e2,
	tusen: 1e3,
	miljon: 1e6,
	miljoner: 1e6,
	milj: 1e6,
	miljard: 1e9,
	miljarder: 1e9,
	mdr: 1e9,
	hundred: 1e2,
	thousand: 1e3,
	million: 1e6,
	millions: 1e6,
};
const SIZE = new RegExp(
	`^[${S}]*(?:(?<n>[${D}]+(?:[ \\u00a0][${D}]{3})*(?:[.,][${D}]+)?)[${S}]+` +
		`|(?<w>${Object.keys(SIZE_WORDS)
			.sort((x, y) => y.length - x.length)
			.join("|")})(?![${L}])\\.?[${S}]*)(?=[${L}(])`,
	"iu",
);

/** (size, the size as written, the rest) of a unit part. "tusen km" ->
 * (1000, "tusen", "km"); "100 km" -> (100, "100", "km"); "km" -> (1, "",
 * "km"). */
export function sizeOf(part: string): [number, string, string] {
	let text = norm(part);
	let size = 1.0;
	const said: string[] = [];
	for (let m = SIZE.exec(text); m !== null; m = SIZE.exec(text)) {
		const n = m.groups?.n;
		const v = n ? decimal(n.replace(/[  ]/gu, "").replace(",", ".")) : (SIZE_WORDS[(m.groups?.w ?? "").toLowerCase()] ?? 0);
		if (v <= 0) break;
		size *= v;
		said.push(strip(m[0]));
		text = text.slice(m[0].length);
	}
	return [size, said.join(" "), strip(text)];
}

function withoutSizes(a0Unit: string, ef0Unit: string) {
	const [aSize, aSaid, aRest] = sizeOf(a0Part(a0Unit));
	const split = ef0Split(ef0Unit);
	if (split.length > 1) {
		const [eSize, eSaid, denRest] = sizeOf(split[1] ?? "");
		return { aSize, aSaid, aRest, eSize, eSaid, denRest, efPlain: `${strip(split[0] ?? "")}/${denRest}` };
	}
	return { aSize, aSaid, aRest, eSize: 1.0, eSaid: "", denRest: "", efPlain: ef0Unit };
}

/** mismatch() on the units with their size words taken away. */
export function plainMismatch(a0Unit: string, ef0Unit: string): Mismatch | null {
	const { aRest, efPlain } = withoutSizes(a0Unit, ef0Unit);
	return mismatch(aRest, efPlain);
}

export type Conversion = {
	a0_factor: number;
	a0_from: string;
	a0_to: string;
	ef0_factor: number;
	ef0_from: string;
	ef0_per: string;
	ef0_to: string;
	size: boolean;
	mismatch: Mismatch | null;
};

/** How the engine converts A0 and EF0 so that A0 × EF0 is kg CO2e, read from
 * the units as written, or null when nothing needs converting. */
export function conversion(a0Unit: string, ef0Unit: string): Conversion | null {
	let { aSize, aSaid, aRest, eSize, eSaid, denRest, efPlain } = withoutSizes(a0Unit, ef0Unit);
	// EF0 per "enhet", or per nothing, is per the unit A0 is counted in,
	// whatever its size.
	const denWord = word(denRest).toLowerCase();
	if (!denWord || GENERIC.has(denWord)) {
		aSize = 1.0;
		aSaid = "";
	}
	// "100 kr" against "kg CO2e per 100 kr" already agree.
	const same = aSize !== eSize ? "" : eSaid;
	if (same) {
		aSize = 1.0;
		eSize = 1.0;
	}
	const m = mismatch(aRest, efPlain);
	let prefixFactor = 1.0;
	if (m !== null && m.kind === "prefix") {
		prefixFactor = (known(m.a0) as Known)[1] / (known(m.ef0) as Known)[1];
	}
	const aFactor = aSize * prefixFactor;
	const eFactor = 1.0 / eSize;
	if (aFactor === 1.0 && eFactor === 1.0) return null;
	const scaled = prefixFactor !== 1.0 && m !== null;
	const aWord = (scaled ? m.a0 : word(aRest)) || aRest || "enheter";
	return {
		a0_factor: aFactor,
		a0_from: strip(`${aSaid} ${aWord}`),
		a0_to: strip(`${same} ${scaled ? m.ef0 : aWord}`),
		ef0_factor: eFactor,
		ef0_from: strip(ef0Unit),
		ef0_per: strip(`${eSaid} ${scaled ? m.ef0 : word(denRest) || denRest}`),
		ef0_to: efPlain,
		size: aSize !== 1.0 || eSize !== 1.0,
		mismatch: m,
	};
}

// Money as an activity: "kr", "kronor", "SEK", "tkr".
const MONEY: Readonly<Record<string, number>> = {
	kr: 1.0,
	kronor: 1.0,
	krona: 1.0,
	sek: 1.0,
	tkr: 1e3,
	ksek: 1e3,
	mkr: 1e6,
	mnkr: 1e6,
	msek: 1e6,
};
// A count before the money word: "100 kr", "1 000 kr", "tusen kronor".
const COUNT_OF = new RegExp(`^[${S}]*([${D}]+(?:[ \\u00a0][${D}]{3})*|tusen|miljon|miljoner)[${S}]+([a-zåäö]+)`, "iu");
const COUNT_WORD: Readonly<Record<string, number>> = { tusen: 1e3, miljon: 1e6, miljoner: 1e6 };

/** Kronor per unit of one unit part ("kr", "tkr", "100 kr"), or null. */
function kronorOf(part: string): number | null {
	const per = lookup(MONEY, word(part).toLowerCase());
	if (per !== null) return per;
	const [size, , rest] = sizeOf(part);
	const restPer = lookup(MONEY, word(rest).toLowerCase());
	if (size !== 1.0 && restPer !== null) return size * restPer;
	const m = COUNT_OF.exec(norm(part));
	if (m?.[1] !== undefined && m[2] !== undefined) {
		const unit = lookup(MONEY, m[2].toLowerCase());
		if (unit !== null) {
			const count = lookup(COUNT_WORD, m[1].toLowerCase()) || decimal(m[1].replace(/\P{Nd}/gu, ""));
			return count * unit;
		}
	}
	return null;
}

/** Kronor per unit when the activity is counted in money, else null. */
export function kronorPerUnit(a0Unit: string): number | null {
	return kronorOf(a0Part(a0Unit));
}

/** Kronor per unit of what an emission factor is per ("kg CO2e/tkr": 1000),
 * or null when it is not per an amount of money. */
export function ef0Kronor(ef0Unit: string): number | null {
	const parts = ef0Split(ef0Unit);
	return parts.length > 1 ? kronorOf(parts[1] ?? "") : null;
}

/** Whether the activity is counted in money. */
export function isMoney(a0Unit: string): boolean {
	return kronorPerUnit(a0Unit) !== null;
}

/** The emission factor's numerator when it is a mass other than kg. */
export function numeratorMismatch(ef0Unit: string): { kind: "numerator"; ef0: string; factor: number } | null {
	const parts = ef0Parts(ef0Unit);
	if (parts === null) return null;
	const n = known(parts[0]);
	if (n === null || n[0] !== "massa" || n[1] === 1.0) return null;
	return { kind: "numerator", ef0: parts[0].replace(CO2, "") || parts[0], factor: Math.max(n[1], 1 / n[1]) };
}
