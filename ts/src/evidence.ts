// Port of next/src/caia/evidence.py. Parse the evidens agent's output into
// drivers, factors and assumption spans.
//
// The evidens step is the second approval gate: what the user says yes to
// here becomes the numbers the calculation runs on. The agent writes prose
// with fixed field labels (agents/evidens), and this turns it back into the
// table it always was. Whatever the parser does not recognise is kept as a
// prose section, so a model that drifts from the template loses formatting,
// never content.
//
// How the patterns stay linear (security review S3): every run of blanks is
// possessive in the Python, written here with py.possessive, and a free-text
// tail is TEXT, words separated by blanks ending on a non-blank. With
// IGNORECASE Python also matches the dotless ı and the dotted İ for i, which
// JavaScript does not, so the i in a word is spelled out.

import {
	BOL,
	casefold,
	D,
	decimal,
	END,
	EOL,
	finditer,
	possessive,
	pyFloat,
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
const fold = (word: string) => word.replace(/[iI]/g, "[iIıİ]");

/** "Drivare 1: Kvarvarande fossila uppvärmningssystem", with optional
 * markdown. Python's re.MULTILINE | re.IGNORECASE: exec is re.search, and
 * py.finditer is re.finditer. */
export const DRIVER = new RegExp(
	`${BOL}${W0}(?:#{1,6}${W0})?${EMPH}?${W0}${fold("Drivare")}${W0}(?<number>[${D}]+)${W0}${EMPH}?${W0}[:\\-–]${W0}` +
		`(?<name>${TEXT})${W0}${EMPH}?${W0}${EOL}`,
	"iu",
);

/** "  Parameter: ΔA" starts a parameter block inside a driver. Python's
 * re.IGNORECASE; anchored, for exec as re.match. */
export const PARAMETER = new RegExp(
	`^${W0}(?:[-*+]${W1})?${EMPH}?${W0}Parameter${W0}${EMPH}?${W0}:${W0}(?<name>${TEXT})${W0}${END}`,
	"iu",
);

/** "    Antagande_min: -0,05 (5 % minskning)" and friends. Anchored, for exec
 * as re.match. */
export const LABELLED = new RegExp(
	`^${W0}(?:[-*+]${W1})?${EMPH}?${W0}(?<label>[A-Za-zÅÄÖåäö_][A-Za-zÅÄÖåäö_ ]{0,40}?)` +
		`${W0}${EMPH}?${W0}:${W0}(?<value>[^\\n]*)${END}`,
	"u",
);

const TITLES = [
	"Kort om detta steg",
	"Underlag från tidigare steg",
	"Påverkade drivare och parametrar",
	"Antaganden per drivare",
	`Nyckelantaganden${W0}[–\\-]${W0}överblick`,
	"Nyckelantaganden",
	"Övergripande antaganden och scenariologik",
	"Dataluckor för detta steg",
	"Externa källor och studier",
	"Samstämmighetskontroll",
].map(fold);

/** The section headings the template asks for, which keep leftover prose
 * readable. Python's re.MULTILINE | re.IGNORECASE. */
export const SECTION = new RegExp(
	`${BOL}${W0}(?:#{1,6}${W0})?(?:[${D}]\\)${W0})?${EMPH}?${W0}(?<title>${TITLES.join("|")})${W0}:?${W0}${EMPH}?${W0}${EOL}`,
	"iu",
);

const FACTOR_LABELS: Readonly<Record<string, Factor>> = {
	territoriell_faktor: "territoriell",
	konsumtion_faktor: "konsumtion",
	overlap_faktor: "overlap",
	överlapp_faktor: "overlap",
};
const SPAN_LABELS: Readonly<Record<string, "min" | "med" | "max">> = {
	antagande_min: "min",
	antagande_med: "med",
	antagande_medel: "med",
	antagande_max: "max",
};
const PARAM_LABELS: Readonly<Record<string, "enhet" | "tidsaspekt" | "kallor" | "kvalitet" | "lokaliserbarhet" | "kommentar">> = {
	enhet: "enhet",
	tidsaspekt: "tidsaspekt",
	källor: "kallor",
	kallor: "kallor",
	kvalitet: "kvalitet",
	lokaliserbarhet: "lokaliserbarhet",
	kommentar_antagande: "kommentar",
	kommentar: "kommentar",
};

function lookup<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
	return Object.hasOwn(table, key) ? table[key] : undefined;
}

type Factor = "territoriell" | "konsumtion" | "overlap";
type TextField = "min" | "med" | "max" | "enhet" | "tidsaspekt" | "kvalitet" | "lokaliserbarhet" | "kommentar";

export type Parameter = {
	name: string;
	detail: string;
	min: string;
	med: string;
	max: string;
	enhet: string;
	tidsaspekt: string;
	kallor: string[];
	kvalitet: string;
	lokaliserbarhet: string;
	kommentar: string;
};

export type DriverBody = {
	mekanism: string;
	factors: { territoriell: number | null; konsumtion: number | null; overlap: number | null; motivering: string };
	factors_text: { territoriell: string; konsumtion: string; overlap: string };
	parameters: Parameter[];
	extra: { label: string; value: string }[];
};

export type Driver = DriverBody & { number: number; name: string };

export type Evidence = {
	title: string;
	drivers: Driver[];
	sections: { title: string; body: string }[];
};

export function norm(label: string): string {
	return casefold(stripChars(words(label).join(" "), "*_ "));
}

const NUMBER = new RegExp(`^[ \\t]*(-?[${D}]+(?:[.,][${D}]+)?)`, "u");

/** The leading number of "0,9 (90 % av territoriell effekt)", or null. */
export function number(value: string | null): number | null {
	const match = NUMBER.exec(value || "");
	if (!match) return null;
	return pyFloat((match[1] ?? "").replace(",", "."));
}

/** Sources arrive as a comma or semicolon separated run of names. A
 * separator inside parentheses does not split: the next parenthesis after it
 * is a closing one, worked out once from the right. */
export function splitSources(value: string | null): string[] {
	const v = value || "";
	const nextParen: string[] = new Array<string>(v.length).fill("");
	let seen = "";
	for (let i = v.length - 1; i >= 0; i--) {
		nextParen[i] = seen;
		if (v[i] === "(" || v[i] === ")") seen = v[i] ?? "";
	}
	const parts: string[] = [];
	let start = 0;
	for (let i = 0; i < v.length; i++) {
		if ((v[i] === ";" || v[i] === ",") && nextParen[i] !== ")") {
			parts.push(v.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(v.slice(start));
	return parts.filter((p) => p && strip(p)).map((p) => words(p).join(" "));
}

/** A parameter's short name and its parenthetical gloss: "adoption (andel
 * av ...)" is ["adoption", "andel av ..."]. */
export function splitParamName(raw: string | null): [string, string] {
	const name = words(raw || "").join(" ");
	if (!name) return ["Parameter", ""];
	const at = name.indexOf("(");
	const head = stripChars(at < 0 ? name : name.slice(0, at), " :-–");
	if (at >= 0 && head) return [head, strip(name.slice(at + 1).replace(/[) ]+$/, ""))];
	return [name, ""];
}

const DASH = new RegExp(`^[–\\-—][${S}]*`, "u");

/** One driver block: mechanism, climate factors, parameter spans. */
export function parseDriverBody(body: string): DriverBody {
	const driver: DriverBody = {
		mekanism: "",
		factors: { territoriell: null, konsumtion: null, overlap: null, motivering: "" },
		// What the agent wrote per factor. It does not always write a number:
		// "– (kvantifieras ej separat)" belongs on the card.
		factors_text: { territoriell: "", konsumtion: "", overlap: "" },
		parameters: [],
		extra: [],
	};
	let current: Parameter | null = null;
	let last: TextField | null = null;

	for (const raw of splitlines(body)) {
		const line = rstrip(raw);
		if (!strip(line)) continue;

		const start = PARAMETER.exec(line);
		if (start) {
			const [name, detail] = splitParamName(stripChars(strip(start.groups?.name ?? ""), "*_ "));
			current = {
				name,
				detail,
				min: "",
				med: "",
				max: "",
				enhet: "",
				tidsaspekt: "",
				kallor: [],
				kvalitet: "",
				lokaliserbarhet: "",
				kommentar: "",
			};
			last = null;
			driver.parameters.push(current);
			continue;
		}

		const match = LABELLED.exec(line);
		if (!match) {
			// Continuation of whatever field came last.
			if (current && last) current[last] += ` ${strip(line)}`;
			continue;
		}

		const rawLabel = match.groups?.label ?? "";
		const label = norm(rawLabel);
		const value = strip(stripChars(strip(match.groups?.value ?? ""), "*_ "));

		if (label === "mekanism") {
			driver.mekanism = value;
			current = null;
			continue;
		}
		const factor = lookup(FACTOR_LABELS, label);
		if (factor) {
			driver.factors[factor] = number(value);
			driver.factors_text[factor] = strip(value.replace(DASH, ""));
			continue;
		}
		if (label === "motivering_faktorer" || label === "motivering") {
			driver.factors.motivering = value;
			continue;
		}
		if (label.startsWith("klimatfaktorer")) continue;

		if (current === null) {
			driver.extra.push({ label: strip(rawLabel), value });
			continue;
		}

		const span = lookup(SPAN_LABELS, label);
		const key = lookup(PARAM_LABELS, label);
		if (span) {
			current[span] = value;
			last = span;
		} else if (key === "kallor") {
			current.kallor = splitSources(value);
			last = null;
		} else if (key) {
			current[key] = value;
			last = key;
		} else {
			driver.extra.push({ label: strip(rawLabel), value });
		}
	}
	return driver;
}

/** Split evidens output into drivers and the prose around them. `drivers` is
 * empty when nothing matched, and the caller falls back to the raw markdown.
 * The prose sections are always returned. */
export function parseEvidence(text: string | null): Evidence {
	const src = text || "";
	const found = finditer(DRIVER, src);

	let title = "";
	for (const line of splitlines(src)) {
		if (strip(line)) {
			title = stripChars(strip(line), "*_# ");
			break;
		}
	}

	const drivers = found.map((match, i): Driver => {
		const next = found[i + 1];
		let body = src.slice(match.index + match[0].length, next ? next.index : src.length);
		// A driver block ends where the next top-level section begins.
		const section = SECTION.exec(body);
		if (section) body = body.slice(0, section.index);
		const n = decimal(match.groups?.number ?? "");
		const name = stripChars(strip(match.groups?.name ?? ""), "*_ ");
		return { ...parseDriverBody(body), number: n, name: name || `Drivare ${n}` };
	});

	// Prose sections, so nothing the agent wrote is lost when drivers parse.
	const sections: Evidence["sections"] = [];
	const headings = finditer(SECTION, src);
	headings.forEach((match, i) => {
		const next = headings[i + 1];
		let body = src.slice(match.index + match[0].length, next ? next.index : src.length);
		// Driver blocks render as cards.
		const driver = DRIVER.exec(body);
		if (driver) body = body.slice(0, driver.index);
		body = strip(body);
		if (body) sections.push({ title: words(match.groups?.title ?? "").join(" "), body });
	});

	return { title, drivers, sections };
}
