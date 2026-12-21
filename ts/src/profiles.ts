// Port of next/src/caia/profiles.py. Parse the intake agent's åtgärdsprofil
// text into structured profiles:
//
//     ÅTGÄRDSPROFIL 1
//     *Namn:* Bilpool för anställda
//     *Sektor:* transporter
//     *Rådighet:* direkt (ANTAGANDE: kommunen äger fordonen)
//
// The parser is forgiving: the source is a language model, so anything it
// does not recognise is kept rather than dropped. An empty profile list means
// the parse failed, and the caller shows the raw text.
//
// The patterns are Python's. Python's possessive blank runs ([ \t]*+) are
// written here as a greedy run that must end before a non-blank, which
// matches the same and stays linear (security review S3). With IGNORECASE
// Python also matches the dotless ı and the dotted İ for i, which JavaScript
// does not.

import {
	BOL,
	casefold,
	D,
	decimal,
	END,
	EOL,
	finditer,
	possessive,
	pyLen,
	rstrip,
	S,
	splitlines,
	strip,
	stripChars,
	words,
} from "./py.ts";

const W0 = possessive("[ \\t]", "*");
const W1 = possessive("[ \\t]", "+");
const TEXT = `(?:${W0}[^ \\t\\n])*?`;
const EMPH = "(?:\\*{1,2}|_{1,2})";

// "ÅTGÄRDSPROFIL", "**ÅTGÄRDSPROFIL 2**", "## ÅTGÄRDSPROFIL 2:", and
// "ÅTGÄRDSPROFIL 1: Bilpool för anställda", where the title stands in for a
// missing Namn.
const HEADING = new RegExp(
	`${BOL}${W0}(?:#{1,6}${W0})?${EMPH}?${W0}ÅTGÄRDSPROF[iIıİ]L(?:${W0}(?<number>[${D}]+))?` +
		`${W0}(?:[:\\-–]${W0}(?<title>${TEXT}))?${W0}${EMPH}?${W0}${EOL}`,
	"iu",
);

// "*Namn:* value", "**Namn:** value", "- **Namn:** value", "Namn: value".
// `marked` records whether the line carried a bullet or emphasis.
const FIELD = new RegExp(
	`^${W0}(?<marked>(?:[-*+]${W1})?${EMPH}?)${W0}(?<label>[A-Za-zÅÄÖåäö][^:*_\\n]{0,60}?)` +
		`${W0}:?${W0}${EMPH}?${W0}:${W0}(?<value>[^\\n]*)${END}`,
	"u",
);

// Start of "(ANTAGANDE: tidsram 2026-2030)". Where the marker ends is found by
// scanning: a note may quote "(KF 2019:44)".
const ASSUMPTION_START = new RegExp(`\\([${S}]*ANTAGANDEN?[${S}]*[:.]?[${S}]*`, "giu");

/** The fields the template defines, in template order. Unknown fields are
 * kept and put after them. */
export const FIELD_ORDER = [
	"Namn",
	"Beskrivning",
	"Omfattning",
	"Sektor",
	"Drivare",
	"Målgrupp",
	"Utsläpp som påverkas",
	"Rådighet",
	"Nivå",
	"Instrumentkategori",
	// Before 1.1 the profile had a type list of its own here; saved analyses
	// still carry it.
	"Typ av åtgärd",
	"Mognad",
	"Tidsram",
	"Verkningstid",
	"Kommun",
	"Kommentarer",
];
const ORDER_INDEX = new Map(FIELD_ORDER.map((label, i) => [casefold(label), i]));

export type Field = { label: string; value: string; assumptions: string[] };
export type Profile = {
	index: number;
	position: number;
	name: string;
	fields: Field[];
	assumption_count: number;
	unparsed: string;
};
export type Parsed = { preamble: string; profiles: Profile[] };

/** Lift "(ANTAGANDE: ...)" markers out of a field value: [value, notes]. An
 * empty marker still counts, and one that is never closed runs to the end. */
export function splitAssumptions(value: string): [string, string[]] {
	const notes: string[] = [];
	const out: string[] = [];
	let pos = 0;
	for (;;) {
		ASSUMPTION_START.lastIndex = pos;
		const match = ASSUMPTION_START.exec(value);
		if (!match) {
			out.push(value.slice(pos));
			break;
		}
		out.push(value.slice(pos, match.index));
		const end = match.index + match[0].length;
		let depth = 1;
		let i = end;
		while (i < value.length && depth) {
			if (value[i] === "(") depth += 1;
			else if (value[i] === ")") {
				depth -= 1;
				if (!depth) break;
			}
			i += 1;
		}
		notes.push(words(value.slice(end, i)).join(" "));
		pos = i < value.length ? i + 1 : value.length;
	}
	let cleaned = strip(out.join("").replace(/[ \t]{2,}/g, " "));
	cleaned = strip(cleaned.replace(new RegExp(`[ \\t]*([,;])[ \\t]*${END}`, "gu"), ""));
	return [cleaned, notes];
}

/** Guard against a wrapped sentence being read as a new field: an unmarked
 * "Label: value" line counts only for a label the template defines. */
export function isLabel(candidate: string, marked: boolean): boolean {
	if (!candidate || pyLen(candidate) > 40) return false;
	if (candidate.endsWith(".")) return false;
	if (!marked) return ORDER_INDEX.has(casefold(candidate));
	return words(candidate).length <= 4;
}

/** The "*Label:* value" lines of one profile block. A continuation line is
 * added to the field above it. */
export function parseFields(body: string): Field[] {
	const fields: { label: string; value: string }[] = [];
	for (const rawLine of splitlines(body)) {
		const line = rstrip(rawLine);
		if (!strip(line)) continue;
		const match = FIELD.exec(line);
		if (match?.groups) {
			const label = stripChars(words(match.groups.label ?? "").join(" "), "*_ ");
			const value = strip(stripChars(strip(match.groups.value ?? ""), "*_ "));
			if (isLabel(label, strip(match.groups.marked ?? "") !== "")) {
				fields.push({ label, value });
				continue;
			}
		}
		const last = fields[fields.length - 1];
		if (last) last.value = strip(`${last.value} ${strip(line)}`);
	}
	return fields.map((field) => {
		const [value, assumptions] = splitAssumptions(field.value);
		return { label: field.label, value, assumptions };
	});
}

export function sortKey(field: { label: string }, position: number): [number, number] {
	return [ORDER_INDEX.get(casefold(field.label)) ?? FIELD_ORDER.length, position];
}

/** Split intake output into a preamble and structured profiles.
 *
 * `profiles` is empty when the text holds no recognisable profile; the
 * caller then shows the raw text. A heading whose body holds text but no
 * recognisable field is kept as an `unparsed` profile rather than dropped,
 * so a measure never disappears from the panel while it still travels on to
 * the downstream agents. */
export function parseProfiles(text: string | null): Parsed {
	const src = text || "";
	const headings = finditer(HEADING, src);
	const first = headings[0];
	if (!first) return { preamble: strip(src), profiles: [] };

	const preamble = strip(src.slice(0, first.index));
	const profiles: Profile[] = [];
	headings.forEach((heading, i) => {
		const next = headings[i + 1];
		const body = src.slice(heading.index + heading[0].length, next ? next.index : src.length);
		const fields = parseFields(body);
		const stated = heading.groups?.number;
		const headingTitle = stripChars(strip(heading.groups?.title ?? ""), "*_ ");
		const index = stated ? decimal(stated) : profiles.length + 1;

		if (!fields.length) {
			const leftover = strip(body);
			if (!leftover && !headingTitle) return;
			profiles.push({
				index,
				position: profiles.length + 1,
				name: headingTitle || "Åtgärd utan namn",
				fields: [],
				assumption_count: 0,
				unparsed: leftover,
			});
			return;
		}

		const ordered = fields
			.map((f, pos) => [sortKey(f, pos), f] as const)
			.sort(([a], [b]) => a[0] - b[0] || a[1] - b[1])
			.map(([, f]) => f);
		const name = ordered.find((f) => casefold(f.label) === "namn")?.value ?? "";

		profiles.push({
			index,
			position: profiles.length + 1,
			name: name || headingTitle || "Åtgärd utan namn",
			fields: ordered.filter((f) => casefold(f.label) !== "namn"),
			assumption_count: ordered.reduce((n, f) => n + f.assumptions.length, 0),
			unparsed: "",
		});
	});
	return { preamble, profiles };
}
