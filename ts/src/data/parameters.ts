// Port of next/src/caia/data/parameters.py. The parameter library and the
// data files, read for the agents' context.
//
// Both come from the municipality's profile: the library is its
// parameters_library.md, and the data files are the ones its section-12
// register names, read from its data/ folder. The Python reads the active
// profile from disk; here every function that reads the profile takes it as
// its first argument, and a file that is not in `kommun.data` is a file that
// is not on disk. Nothing here knows which municipality it is reading.
//
// The Python logs a LOOKUP it cannot resolve and a cell it cannot read; the
// port keeps no log, and the parameter view says the same in its rows.

import { type Kommun, KommunProfilError } from "../kommun.ts";
import {
	AttributeError,
	casefold,
	D,
	END,
	fixed,
	intText,
	isdigit,
	pyFloat,
	pyLen,
	pyStr,
	pySum,
	pyRound,
	S,
	splitlines,
	strip,
	stripChars,
	typeName,
	ValueError,
	words,
} from "../py.ts";

/** The parameter library's markdown. */
export function loadParameterLibrary(kommun: Kommun): string {
	return kommun.parametersLibrary;
}

// The fifth column holds the municipality's own value. Its header is the
// profile's business ("Karlstad_specifikt"); the parser reads columns by
// position and calls it `lokalt` whatever the header says.
const COLUMNS = [
	"id",
	"kategori",
	"beskrivning",
	"standard",
	"lokalt",
	"enhet",
	"ar",
	"gas",
	"use_bau",
	"use_atgard",
	"anvandning",
	"kommentar",
] as const;
const EMPTY = new Set(["", "?", "-", "–", "—"]);

// The library holds two kinds of table, told apart by the first header cell.
// Section 12 is a register of data files, not parameters. A table whose
// header is neither is skipped rather than guessed at.
const PARAM_HEADER = "Parameter_ID";
const REGISTER_HEADER = "Logiskt_Namn";

// With IGNORECASE Python's [A-Za-z] also takes the dotless ı and the dotted İ.
const LOOKUP = new RegExp(`LOOKUP\\([${S}]*([A-Za-z0-9_ıİ]+)`, "iu");

export type Provenance = "lokal" | "datafil" | "schablon";

export type RegisterEntry = {
	name: string;
	filename: string;
	beskrivning: string;
	variabler: string;
	ar: string;
	exists: boolean;
	read: boolean;
};
export type Register = Record<string, RegisterEntry>;

export type ParameterRow = Record<(typeof COLUMNS)[number], string> & {
	provenance: Provenance;
	lookup_source?: string;
	lookup_resolved?: boolean;
	value_used: string;
	value_display?: string;
	value_note?: string;
};
export type Section = { title: string; rows: ParameterRow[] };

// A dict keyed by text from the library: "__proto__" is a name like any other.
function put<T>(table: Record<string, T>, key: string, value: T): void {
	Object.defineProperty(table, key, { value, enumerable: true, writable: true, configurable: true });
}

function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
	return Object.hasOwn(table, key) ? table[key] : undefined;
}

export function isSeparator(cell: string): boolean {
	return /^[-:]+$/.test(cell);
}

/** [section title, header's first cell, cells] for every data row in the
 * library. Header and separator rows set the table kind and are not rows. */
function tables(kommun: Kommun): [string, string | null, string[]][] {
	const out: [string, string | null, string[]][] = [];
	let section: string | null = null;
	let header: string | null = null;
	for (const raw of splitlines(loadParameterLibrary(kommun))) {
		const line = strip(raw);
		if (line.startsWith("## ")) {
			section = strip(line.replace(/^[# ]+/, ""));
			header = null;
			continue;
		}
		if (!line.startsWith("|") || section === null) continue;
		const cells = stripChars(line, "|").split("|").map(strip);
		const first = cells[0] ?? "";
		if (!first || isSeparator(first)) continue;
		if (first === PARAM_HEADER || first === REGISTER_HEADER) {
			header = first;
			continue;
		}
		out.push([section, header, cells]);
	}
	return out;
}

// The sources a loader here reads into the agents' data context. Any other
// registered source (a report PDF, a helper script) is read by nothing, so
// its file being in data/ puts no value in front of an agent.
export const READ_SOURCES = [
	"DATA_EMISSIONS_TOTAL",
	"DATA_ENERGY_RESIDENTIAL",
	"DATA_CONSUMPTION_FOOTPRINT",
	"DATA_HOUSEHOLD_TIME_SERIES",
	"DATA_MUNICIPAL_ORG",
	"DATA_CITIZEN_SURVEY",
] as const;

export function isRead(name: string): boolean {
	return READ_SOURCES.some((p) => name === p || name.startsWith(`${p}_`));
}

/** Section 12: logical data-source name -> {filename, beskrivning, exists,
 * read}. A LOOKUP is local data only when its file exists and a loader reads
 * it; otherwise nobody can resolve it. */
export function parseFileRegister(kommun: Kommun): Register {
	const register: Register = {};
	for (const [, header, cells] of tables(kommun)) {
		if (header !== REGISTER_HEADER) continue;
		const cell = (i: number) => cells[i] ?? "";
		const filename = strip(stripChars(cell(1), "`"));
		const name = cell(0);
		put(register, name, {
			name,
			filename,
			beskrivning: cell(2),
			variabler: cell(3),
			ar: cell(4),
			exists: dataFile(kommun, filename) !== null,
			read: isRead(name),
		});
	}
	return register;
}

// Where the Python's data folder sits, for resolving a register entry's
// "../" the way Path.resolve() does.
const DATA_DIR = (kommun: Kommun) => ["next", "src", "caia", "kommuner", kommun.slug, "data"];

/** The text of a file in the profile's data folder, or null when it is not
 * there. A register entry may not point outside the folder: the register is
 * text a municipality edits. */
export function dataFile(kommun: Kommun, filename: string): string | null {
	if (!filename || filename.startsWith("/")) return null;
	const base = DATA_DIR(kommun);
	const path = [...base];
	for (const part of filename.split("/")) {
		if (part === "" || part === ".") continue;
		if (part !== "..") path.push(part);
		else if (!path.pop()) return null;
	}
	const name = path[base.length];
	if (path.length !== base.length + 1 || name === undefined || base.some((p, i) => path[i] !== p)) return null;
	return own(kommun.data, name) ?? null;
}

/** A data source by its logical register name: [file text or null, entry].
 * Matched on prefix, so DATA_CITIZEN_SURVEY_2024 answers DATA_CITIZEN_SURVEY. */
function sourceFile(kommun: Kommun, prefix: string): [string | null, Partial<RegisterEntry>] {
	for (const [name, entry] of Object.entries(parseFileRegister(kommun))) {
		if (name === prefix || name.startsWith(`${prefix}_`)) return [dataFile(kommun, entry.filename), entry];
	}
	return [null, {}];
}

/** The logical source name a LOOKUP(...) cell refers to, or null. */
export function lookupSource(lokalt: string | null): string | null {
	return LOOKUP.exec(lokalt || "")?.[1] ?? null;
}

/** How trustworthy is the value used? lokal = verified local data, datafil =
 * looked up from a data file that is there and read, schablon = a national
 * or EU default, not locally verified. A LOOKUP whose file is missing is a
 * schablon: nothing resolves it, so the standard value is what is used. */
export function provenance(kommun: Kommun, lokalt: string | null, register: Register | null = null): Provenance {
	const k = strip(lokalt || "");
	if (EMPTY.has(k)) return "schablon";
	const source = lookupSource(k);
	if (source !== null) {
		const entry = own(register ?? parseFileRegister(kommun), source);
		return entry?.exists && entry.read ? "datafil" : "schablon";
	}
	return "lokal";
}

/** The library's parameter tables as sections of rows with provenance.
 * Every row carries `provenance` and `value_used`, and a LOOKUP row
 * `lookup_source` and `lookup_resolved`. */
export function parseParameterLibrary(kommun: Kommun): Section[] {
	const register = parseFileRegister(kommun);
	const sections: Section[] = [];
	const byTitle = new Map<string, Section>();
	for (const [title, header, cells] of tables(kommun)) {
		if (header !== PARAM_HEADER) continue;
		let current = byTitle.get(title);
		if (!current) {
			current = { title, rows: [] };
			byTitle.set(title, current);
			sections.push(current);
		}
		const columns = Object.fromEntries(COLUMNS.map((c, i) => [c, cells[i] ?? ""])) as Record<
			(typeof COLUMNS)[number],
			string
		>;
		const prov = provenance(kommun, columns.lokalt, register);
		const row: ParameterRow = { ...columns, provenance: prov, value_used: "" };
		const source = lookupSource(columns.lokalt);
		if (source !== null) {
			row.lookup_source = source;
			row.lookup_resolved = prov === "datafil";
		}
		row.value_used = prov !== "schablon" ? columns.lokalt : columns.standard;
		current.rows.push(row);
	}
	return sections.filter((s) => s.rows.length);
}

// --- Label repair for the national emissions export -------------------------
//
// The national emissions export (DATA_EMISSIONS_TOTAL) reaches us with its
// Swedish letters destroyed upstream: å/ä/ö appear as U+FFFD or folded to a/o.
// The labels are repaired at load time; numbers are never touched. An
// observed label matches a canonical one when they are the same length and
// every differing position is a letter the mangling could have produced; a
// label that matches none or several is left as it came. The county's own
// name comes from the profile (`lan`).
const SECTOR_LABELS = [
	"Användning av fluorerade gaser",
	"Användning av konstgödsel",
	"Avdunsting från vägfordon", // upstream's own typo (Avdunstning) kept
	"Bostäder",
	"Djurs matsmältning",
	"Egen uppvärmning av bostäder och lokaler",
	"El och fjärrvärme",
	"Fiskebåtar",
	"Färg - hushåll",
	"Färg - verksamheter",
	"Fårgödsel m.m. (lagring, användning och bete)",
	"Hästgödsel (lagring, användning och bete)",
	"Hushållens arbetsmaskiner",
	"Hönsgödsel (lagring, användning och bete)",
	"Indirekta utsläpp av lustgas från brukad mark",
	"Industri- och byggsektorns arbetsmaskiner (inkl vägarbeten)",
	"Järnväg",
	"Kalkning av åkermark",
	"Kogödsel (lagring, användning och bete)",
	"Krematorier och förbranning av farligt avfall", // upstream typo kept
	"Lustgas från produktanvändning",
	"Län",
	"Lösningsmedelsanvändning - hushåll",
	"Lösningsmedelsanvändning - verksamheter",
	"Lätta lastbilar",
	"Oavsiktliga bränder",
	"Produktanvändning (inkl. lösningsmedel)",
	"Skörderester som gödsel",
	"Slitage från däck och bromsar",
	"Slitage från vägbanan",
	"Smörjmedel",
	"Svingödsel (lagring, användning och bete)",
	"Urea för katalysatorer",
	"Utrikes flyg under 1000 m höjd i svenskt luftrum",
	"Utrikes sjöfart inom Sveriges gränser",
	"inrikes civil sjöfart (inkl privata fritidsbåtar)",
	"Övrig avfallshantering",
	"Övrig produktanvändning",
	"Övrigt (flygplatser, hamnar, m.m.)",
	"Övrigt gödselmedel m.m",
];

const REPLACEMENT = "�";
const MANGLED: Readonly<Record<string, readonly string[]>> = {
	å: [REPLACEMENT, "a"],
	ä: [REPLACEMENT, "a"],
	ö: [REPLACEMENT, "o"],
	Å: [REPLACEMENT, "A"],
	Ä: [REPLACEMENT, "A"],
	Ö: [REPLACEMENT, "O"],
};

export function labelMatches(observed: string, canonical: string): boolean {
	const o = [...observed];
	const c = [...canonical];
	if (o.length !== c.length) return false;
	return o.every((ch, i) => ch === c[i] || (own(MANGLED, c[i] ?? "")?.includes(ch) ?? false));
}

/** Restore Swedish letters in a mangled sector label. Unknown or already
 * clean labels are returned untouched. Every label goes through the matcher:
 * some lost their letter with no residue at all ("Urea for katalysatorer"). */
export function repairLabel(kommun: Kommun, label: string): string {
	const hits = [...SECTOR_LABELS, kommun.lan].filter((c) => labelMatches(label, c));
	return hits.length === 1 ? (hits[0] ?? label) : label;
}

/** A Swedish-decimal value ('224950,7472'), or null when not numeric. A
 * non-breaking space and an ordinary one both show up as thousands
 * separators in the export. */
export function toNumber(raw: string): number | null {
	try {
		return pyFloat(strip(raw).replaceAll(" ", "").replaceAll(" ", "").replaceAll(",", "."));
	} catch (e) {
		if (e instanceof ValueError) return null;
		throw e;
	}
}

/** Swedish thousands grouping, with an ordinary space. Applied to the number
 * alone, never to a sentence: that ate the commas inside category names. */
export function thousands(n: number): string {
	return intText(n).replaceAll(",", " ");
}

/** The emissions export as [years, sector rows]. A row's values start at
 * column 4 and line up with `years`. Layout: 5 metadata lines, a year row, a
 * column header row, then one row per sector. */
function emissionsTable(text: string): [string[], string[][]] {
	let years: string[] = [];
	const rows: string[][] = [];
	for (const line of splitlines(text).slice(5)) {
		const parts = line.split(";");
		const first = strip(parts[0] ?? "");
		if (!first) {
			// the year row is the only leading-blank line that carries years
			const candidates = parts.map(strip).filter((p) => isdigit(p));
			if (candidates.length && !years.length) years = candidates;
			continue;
		}
		if (first === "Huvudsektor") continue;
		if (parts.length >= 2) rows.push(parts);
	}
	return [years, rows];
}

// Python's list[-k:].
function lastOf<T>(list: T[], k: number): T[] {
	return list.slice(k > 0 ? Math.max(0, list.length - k) : Math.min(-k, list.length));
}

/** The territorial emissions as text: every sector row, every value with
 * its year. Dropping rows here silently removes sectors from what the agents
 * can reason about. */
export function loadEmissionsData(kommun: Kommun, recentYears = 3): string {
	const [text] = sourceFile(kommun, "DATA_EMISSIONS_TOTAL");
	if (text === null) return "";
	const [years, rows] = emissionsTable(text);
	if (!rows.length) return "";

	let summary = `## Territoriella växthusgasutsläpp ${kommun.ort} (ton/år)\n`;
	for (const row of rows) {
		const huvud = repairLabel(kommun, strip(row[0] ?? ""));
		const under = row.length > 1 ? repairLabel(kommun, strip(row[1] ?? "")) : "";
		let name = under === "" || under === "Alla" || under === huvud ? huvud : `${huvud} / ${under}`;
		if (huvud === "Alla" && under === "Alla") name = "Alla sektorer (totalt)";

		const pairs: string[] = [];
		row.slice(4).forEach((raw, idx) => {
			const num = toNumber(raw);
			if (num === null) return;
			pairs.push(`${years[idx] ?? "?"}: ${thousands(num)}`);
		});
		if (pairs.length) summary += `- ${name}: ${lastOf(pairs, recentYears).join(", ")}\n`;
	}
	return summary;
}

// --- csv and json, as Python's modules read them -----------------------------

class CsvError extends Error {
	override name = "Error";
}

class JsonDecodeError extends Error {
	override name = "JSONDecodeError";
}

const FIELD_LIMIT = 131072;

/** csv.reader's records, excel dialect: every record, a blank line as []. */
function csvRecords(text: string): string[][] {
	const records: string[][] = [];
	let fields: string[] = [];
	let field = "";
	let length = 0;
	// A field, not a variable: the closures below change it.
	const at: { state: "record" | "field" | "unquoted" | "quoted" | "quote" | "crnl" } = { state: "record" };
	const save = () => {
		fields.push(field);
		field = "";
		length = 0;
	};
	const add = (c: string) => {
		if (length >= FIELD_LIMIT) throw new CsvError(`field larger than field limit (${FIELD_LIMIT})`);
		field += c;
		length += 1;
	};
	const end = (c: string) => {
		save();
		at.state = c === "" ? "record" : "crnl";
	};
	// "" stands for the end of a line, after its \n.
	const step = (c: string) => {
		const newline = c === "\n" || c === "\r";
		if (at.state === "record") {
			if (c === "") return;
			if (newline) {
				at.state = "crnl";
				return;
			}
			at.state = "field";
		}
		if (at.state === "field") {
			if (newline || c === "") end(c);
			else if (c === '"') at.state = "quoted";
			else if (c === ",") save();
			else {
				add(c);
				at.state = "unquoted";
			}
		} else if (at.state === "unquoted") {
			if (newline || c === "") end(c);
			else if (c === ",") {
				save();
				at.state = "field";
			} else add(c);
		} else if (at.state === "quoted") {
			if (c === '"') at.state = "quote";
			else if (c !== "") add(c);
		} else if (at.state === "quote") {
			if (c === '"') {
				add(c);
				at.state = "quoted";
			} else if (c === ",") {
				save();
				at.state = "field";
			} else if (newline || c === "") end(c);
			else {
				add(c);
				at.state = "unquoted";
			}
		} else if (c === "") at.state = "record";
		else if (!newline) {
			throw new CsvError("new-line character seen in unquoted field - do you need to open the file with newline=''?");
		}
	};
	for (const line of text.split(/(?<=\n)/)) {
		if (!line) continue;
		for (const c of line) step(c);
		step("");
		if (at.state === "record") {
			records.push(fields);
			fields = [];
		}
	}
	if (length !== 0 || at.state === "quoted") {
		save();
		records.push(fields);
	}
	return records;
}

type CsvRow = Map<string, string | null>;

/** csv.DictReader's rows: the first record names the columns, a short row
 * gets None for the rest, blank lines are skipped. */
function csvDicts(text: string): CsvRow[] {
	const [names, ...records] = csvRecords(text);
	if (!names) return [];
	return records
		.filter((r) => r.length)
		.map((record) => {
			const row: CsvRow = new Map();
			names.forEach((name, i) => {
				if (i < record.length) row.set(name, record[i] ?? "");
			});
			for (const name of names.slice(record.length)) row.set(name, null);
			return row;
		});
}

function csvGet(row: CsvRow, key: string, fallback: string | null): string | null {
	const v = row.get(key);
	return v === undefined ? fallback : v;
}

function loads(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch (e) {
		throw new JsonDecodeError(e instanceof Error ? e.message : String(e));
	}
}

type Dict = Record<string, unknown>;

function isDict(v: unknown): v is Dict {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

// dict.get, on a value that has to be a dict.
function get(item: unknown, key: string, fallback: unknown = null): unknown {
	if (!isDict(item)) throw new AttributeError(`'${typeName(item)}' object has no attribute 'get'`);
	return Object.hasOwn(item, key) ? item[key] : fallback;
}

// `for x in v` over a JSON value.
function iterate(v: unknown): unknown[] {
	if (Array.isArray(v)) return v;
	if (isDict(v)) return Object.keys(v);
	if (typeof v === "string") return [...v];
	throw new TypeError(`'${typeName(v)}' object is not iterable`);
}

function truthy(v: unknown): boolean {
	if (Array.isArray(v) || typeof v === "string") return v.length > 0;
	if (isDict(v)) return Object.keys(v).length > 0;
	return Boolean(v) || Number.isNaN(v);
}

function byCodePoint(a: string, b: string): number {
	const x = [...a];
	const y = [...b];
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		const d = (x[i]?.codePointAt(0) ?? 0) - (y[i]?.codePointAt(0) ?? 0);
		if (d) return d;
	}
	return x.length - y.length;
}

/** The residential energy use as text. */
export function loadEnergyData(kommun: Kommun): string {
	const [text] = sourceFile(kommun, "DATA_ENERGY_RESIDENTIAL");
	if (text === null) return "";
	let summary = `## Energianvandning bostader ${kommun.ort} (MWh)\n`;
	for (const row of csvDicts(text)) {
		const kategori = csvGet(row, "Kategori", "");
		const mwh = csvGet(row, "MWh", "");
		if (kategori && mwh) summary += `- ${kategori}: ${mwh} MWh\n`;
	}
	return summary;
}

/** The consumption-based emissions as text. Empty when the profile has none
 * of the three files: a heading with nothing under it tells the agents there
 * is local consumption data when there is not. */
export function loadConsumptionData(kommun: Kommun): string {
	const ort = kommun.ort;
	const heading = `## Konsumtionsbaserade utslapp ${ort}\n`;
	let summary = heading;

	// Footprint per category. The export has one column per region, named
	// after it; the municipality's own is the one named like the profile's `ort`.
	let [text] = sourceFile(kommun, "DATA_CONSUMPTION_FOOTPRINT");
	if (text !== null) {
		const data = loads(text);
		summary += "\n### Fotavtryck per konsumtionskategori (kg CO2e/person/ar):\n";
		for (const item of iterate(data)) {
			const label = get(item, "label", "");
			const lokalt = get(item, ort, "");
			const per100 = get(item, "per100sek", "");
			if (truthy(label)) {
				summary += `- ${pyStr(label)}: ${pyStr(lokalt)} kg CO2e/pers/ar`;
				if (truthy(per100)) summary += ` (${pyStr(per100)} kg CO2e/100 SEK)`;
				summary += "\n";
			}
		}
	}

	// Household emissions over time: the municipality, the county and Sweden,
	// each labelled, or the agents cannot tell which benchmark they read.
	[text] = sourceFile(kommun, "DATA_HOUSEHOLD_TIME_SERIES");
	if (text !== null) {
		const data = loads(text);
		summary += "\n### Hushållens totala utsläpp över tid (kg CO2e/person/år):\n";
		for (const item of iterate(data)) {
			if (!isDict(item)) throw new AttributeError(`'${typeName(item)}' object has no attribute 'items'`);
			const years = new Map(Object.entries(item).filter(([k]) => isdigit(k)));
			if (!years.size) continue;
			const region = [get(item, "region"), get(item, "code")].find(truthy) ?? "okänd region";
			const latest = lastOf([...years.keys()].sort(byCodePoint), 3);
			const vals = latest.map((y) => `${y}: ${fixed(pyRound(pyFloat(years.get(y))), 0)}`).join(", ");
			summary += `- ${pyStr(region)}: ${vals}\n`;
		}
	}

	// The municipal organisation's own emissions, grouped by main category.
	[text] = sourceFile(kommun, "DATA_MUNICIPAL_ORG");
	if (text !== null) {
		const data = loads(text);
		const items = isDict(data) ? get(data, "data", []) : data;
		const grouped = new Map<string, [string, number][]>();
		for (const item of iterate(items)) {
			if (!isDict(item)) continue;
			const main = strip(pyStr(get(item, "Huvudkategori", ""))) || "Övrigt";
			const cat = strip(pyStr(get(item, "Kategori", "")));
			const kg = get(item, "Kg CO2e");
			if (!cat || (typeof kg !== "number" && typeof kg !== "boolean")) continue;
			const rows = grouped.get(main) ?? [];
			rows.push([cat, pyFloat(kg)]);
			grouped.set(main, rows);
		}
		if (grouped.size) {
			const total = pySum([...grouped.values()].flatMap((rows) => rows.map(([, v]) => v)));
			summary += `\n### Kommunkoncernens egna konsumtionsbaserade utsläpp (ton CO2e, totalt ${thousands(total / 1000)})\n`;
			for (const [main, rows] of grouped) {
				const subtotal = pySum(rows.map(([, v]) => v));
				summary += `\n**${main}** (totalt ${thousands(subtotal / 1000)} ton):\n`;
				const sorted = [...rows].sort(([, a], [, b]) => (-a < -b ? -1 : -b < -a ? 1 : 0));
				for (const [cat, kg] of sorted) summary += `- ${cat}: ${thousands(kg / 1000)} ton\n`;
			}
		}
	}

	return summary === heading ? "" : summary;
}

/** The citizen survey as text. The year in the heading is the register's
 * year column for the survey. */
export function loadCitizenSurvey(kommun: Kommun): string {
	const [text, entry] = sourceFile(kommun, "DATA_CITIZEN_SURVEY");
	if (text === null) return "";
	const ar = strip(entry.ar ?? "");
	const year = ar && !EMPTY.has(ar) ? ` ${ar}` : "";
	let summary = `## Medborgarundersokning ${kommun.ort}${year}\n`;
	let currentQ: string | null = "";
	for (const row of csvDicts(text)) {
		const q = csvGet(row, "Question", "");
		const opt = csvGet(row, "Response_Option", "");
		const pct = csvGet(row, "Percentage", "");
		if (q !== currentQ) {
			currentQ = q;
			summary += `\n### ${q ?? "None"}:\n`;
		}
		if (opt && pct) summary += `- ${opt}: ${pct}%\n`;
	}
	return summary;
}

/** All data summaries in one context string for the agents.
 *
 * The Python also stops on a data file that is not UTF-8; the profile here is
 * already text. Its message names the folder on disk, where this names the
 * profile's folder. */
export function getDataContext(kommun: Kommun): string {
	let parts: string[];
	try {
		parts = [loadEmissionsData(kommun), loadEnergyData(kommun), loadConsumptionData(kommun), loadCitizenSurvey(kommun)];
	} catch (e) {
		if (e instanceof JsonDecodeError || e instanceof CsvError) {
			throw new KommunProfilError(
				`En datafil i kommuner/${kommun.slug}/data går inte att läsa: ${e.message}. Formaten står i docs/DATAFORMAT.md.`,
				{ cause: e },
			);
		}
		throw e;
	}
	return parts.filter((p) => p).join("\n\n");
}

// --- What the parameter view prints for a LOOKUP row -------------------------
//
// A row whose local value is LOOKUP(...) holds no number in the library. The
// view prints the number the expression points at, when that is one cell in a
// file this module reads, and says in words where it came from. An expression
// that is not one cell gets the words and no number. Display only:
// `value_used` stays the expression, because the source check and the
// prompts read it.

const LOOKUP_EXPR = new RegExp(
	`^[${S}]*LOOKUP\\([${S}]*([A-Za-z0-9_ıİ]+)[${S}]*,([\\s\\S]*)\\)[${S}]*(?:([*/])[${S}]*([A-Za-z0-9_.,ıİ]+))?[${S}]*${END}`,
	"iu",
);
const ARG_SPLIT = new RegExp(`,(?=(?:[^"]*"[^"]*")*[^"]*${END})`, "u");
const NOT_FOR_READERS = /[()]|LOOKUP|DATA_[A-Zıİ]/iu;
export const READS_AT_ANALYSIS = "Läses ur datafilen vid varje analys";

/** What to call a data file for a reader: its description in the register,
 * else its file name, else the register name. */
export function datafilName(source: string, entry: Partial<RegisterEntry>): string {
	return entry.beskrivning || entry.filename || source;
}

/** The arguments after the source name, quotes stripped, or null when the
 * text is not a plain comma-separated list. */
export function lookupArgs(raw: string): string[] | null {
	const args: string[] = [];
	for (const piece of raw.split(ARG_SPLIT)) {
		const part = strip(piece);
		const quoted = /^"([^"]*)"$/u.exec(part);
		if (quoted) args.push(strip(quoted[1] ?? ""));
		else if (part && !part.includes('"') && !part.includes(" ")) args.push(part);
		else return null;
	}
	return args;
}

const SPACES = new RegExp(`[${S}]`, "gu");
const PLAIN_NUMBER = new RegExp(`^-?([${D}]+)(?:[.,]([${D}]+))?$`, "u");

/** A number written so it can be read only one way, else null. '97 233',
 * '6.67' and '0,828' are; '97.233', '97,233' and '1.000' are not. */
export function plainNumber(text: string | null): number | null {
	const s = (text || "").replace(SPACES, "");
	const m = PLAIN_NUMBER.exec(s);
	if (!m) return null;
	const whole = m[1] ?? "";
	const frac = m[2];
	if (frac !== undefined && pyLen(frac) === 3 && pyLen(whole) <= 3 && [...whole][0] !== "0") return null;
	return pyFloat(s.replace(",", "."));
}

type Cell = [number | null, string | null];

/** ("Totala utsläpp", <year>): the all-sectors row for that year. */
function cellEmissions(text: string, args: string[]): Cell {
	const [what, year] = args;
	if (args.length !== 2 || what === undefined || year === undefined || casefold(what) !== "totala utsläpp") {
		return [null, null];
	}
	const [years, rows] = emissionsTable(text);
	const totals = rows.filter((r) => strip(r[0] ?? "") === "Alla" && strip(r[1] ?? "") === "Alla");
	const total = totals[0];
	if (totals.length !== 1 || !total || years.filter((y) => y === year).length !== 1) return [null, null];
	const values = total.slice(4);
	while (values.length && !strip(values[values.length - 1] ?? "")) values.pop();
	// A year header the table dropped ("2015*") would shift every later year
	// one column, so the row must have exactly one value per year it kept.
	if (values.length !== years.length) return [null, null];
	return [toNumber(values[years.indexOf(year)] ?? ""), null];
}

/** ("<column>", "<Kategori>"): one cell of the residential energy table. */
function cellEnergy(text: string, args: string[]): Cell {
	const [column, kategori] = args;
	if (args.length !== 2 || column === undefined || kategori === undefined) return [null, null];
	const hits = csvDicts(text)
		.filter((row) => strip(csvGet(row, "Kategori", null) || "") === kategori)
		.map((row) => csvGet(row, column, null));
	const hit = hits[0];
	if (hits.length !== 1 || typeof hit !== "string") return [null, null];
	return [plainNumber(hit), null];
}

/** ("<column>", "coicop=<code>"): one category's value in one column. */
function cellFootprint(text: string, args: string[]): Cell {
	const [column, which] = args;
	if (args.length !== 2 || column === undefined || which === undefined || !casefold(which).startsWith("coicop=")) {
		return [null, null];
	}
	const code = strip(which.slice(which.indexOf("=") + 1));
	const data = loads(text);
	const hits = Array.isArray(data)
		? data.filter((item) => isDict(item) && strip(pyStr(get(item, "coicop", ""))) === code)
		: [];
	const hit = hits[0];
	if (hits.length !== 1) return [null, null];
	const label = strip(pyStr(get(hit, "label", "")));
	const [first = "", ...rest] = label;
	const spec = label ? `${first.toUpperCase()}${rest.join("")} (COICOP ${code}), ${column}` : null;
	const value = get(hit, column);
	if (typeof value !== "number") return [null, spec];
	return [value, spec];
}

const CELL_READERS: [string, (text: string, args: string[]) => Cell][] = [
	["DATA_EMISSIONS_TOTAL", cellEmissions],
	["DATA_ENERGY_RESIDENTIAL", cellEnergy],
	["DATA_CONSUMPTION_FOOTPRINT", cellFootprint],
];

// float(f"{x:.3g}"): three significant figures, the exact value rounded half
// to even as Python formats it.
function threeFigures(x: number): number {
	if (x === 0 || !Number.isFinite(x)) return x;
	const exact = fixed(Math.abs(x), 1074);
	const point = exact.indexOf(".");
	const digits = exact.replace(".", "");
	const first = digits.search(/[1-9]/);
	let n = BigInt(digits.slice(first, first + 3).padEnd(3, "0"));
	const rest = digits.slice(first + 3);
	const next = rest[0] ?? "0";
	if (next > "5" || (next === "5" && (/[1-9]/.test(rest.slice(1)) || n % 2n === 1n))) n += 1n;
	return Math.sign(x) * Number(`${n}e${point - first - 3}`);
}

/** Three significant figures below a thousand, whole numbers from there up,
 * decimal comma: 224 951, 6 670, 666, 19,9, 2,31, 0,828. */
export function displayNumber(x: number): string {
	const y = threeFigures(x);
	if (y === 0) return "0";
	if (Math.abs(y) >= 1000) return thousands(x);
	if (Number.isNaN(y)) throw new ValueError("cannot convert float NaN to integer");
	const decimals = Math.max(0, 2 - Math.floor(Math.log10(Math.abs(y))));
	return fixed(y, decimals).replace(".", ",");
}

/** The factor after a LOOKUP: another parameter (when its value is one plain
 * number) or a number. [value, what to call it in the note]. */
export function operand(token: string, rowsById: Record<string, Partial<ParameterRow>>): [number | null, string] {
	const row = own(rowsById, token);
	if (row === undefined) {
		const number = plainNumber(token);
		return [number, number !== null ? displayNumber(number) : token];
	}
	const name = row.beskrivning || token;
	// The result stands under "from a local data file". A national default as
	// divisor would pass for local there, and a percentage would multiply as a
	// whole number: neither gives a number.
	if (row.provenance !== "lokal" || (row.enhet || "").includes("%")) return [null, name];
	return [plainNumber(row.value_used ?? ""), name];
}

/** [value text, note] for a row that takes its value from a data file. */
export function lookupView(
	kommun: Kommun,
	row: ParameterRow,
	register: Register,
	rowsById: Record<string, Partial<ParameterRow>>,
): [string, string] {
	const source = row.lookup_source ?? "";
	const entry: Partial<RegisterEntry> = own(register, source) ?? {};
	const origin = `Datafil: ${datafilName(source, entry)}.`;
	const m = LOOKUP_EXPR.exec(row.lokalt);
	if (!m) return [READS_AT_ANALYSIS, origin];
	const rawArgs = m[2] ?? "";
	const op = m[3];
	const token = m[4] ?? "";
	const args = lookupArgs(rawArgs);
	let spec = args !== null ? args.join(", ") : words(rawArgs.replaceAll('"', "")).join(" ");
	// A second LOOKUP or a parenthesis inside the arguments: what is left is a
	// fragment of an expression, not a description of anything.
	if (NOT_FOR_READERS.test(spec)) return [READS_AT_ANALYSIS, origin];
	let value: number | null = null;
	const reader = CELL_READERS.find(([prefix]) => source === prefix || source.startsWith(`${prefix}_`))?.[1];
	const text = dataFile(kommun, entry.filename ?? "");
	if (args !== null && reader && text !== null) {
		let named: string | null;
		try {
			[value, named] = reader(text, args);
		} catch {
			// Whatever is wrong with the file, this row loses its number, not
			// the list its row stands in.
			[value, named] = [null, null];
		}
		spec = named || spec;
	}
	if (op) {
		const [factor, name] = operand(token, rowsById);
		spec += `, ${op === "/" ? "delat med" : "gånger"} ${name}`;
		if (value === null || factor === null || (op === "/" && factor === 0)) value = null;
		else value = op === "/" ? value / factor : value * factor;
	}
	const note = `${spec}. ${origin}`;
	if (value === null || !Number.isFinite(value)) return [READS_AT_ANALYSIS, note];
	return [displayNumber(value), note];
}

/** parseParameterLibrary() with two more keys per row for the value column
 * of the parameter view: `value_display` (what to print) and `value_note`
 * (where a data-file value came from; empty for other rows). */
export function parameterView(kommun: Kommun): Section[] {
	const sections = parseParameterLibrary(kommun);
	const register = parseFileRegister(kommun);
	const rowsById: Record<string, ParameterRow> = {};
	for (const s of sections) for (const r of s.rows) put(rowsById, r.id, r);
	for (const section of sections) {
		for (const row of section.rows) {
			row.value_display = row.value_used;
			row.value_note = "";
			if (row.lookup_resolved) [row.value_display, row.value_note] = lookupView(kommun, row, register, rowsById);
		}
	}
	return sections;
}
