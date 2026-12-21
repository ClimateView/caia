// Port of next/src/caia/appendix.py. The report's calculation appendix: taken
// from the kalkyl step, never written by the rapport agent.
//
// The kalkyl step ends with an appendix the engine wrote (calc/engine
// renderAppendix). The report copies it unchanged and drops any appendix the
// model wrote itself. When the kalkyl was the language model's fallback there
// is no engine appendix; the report then carries the kalkyl step's own text,
// labelled as such. The kalkyl step's "Vad åtgärden ändrar i verksamheten"
// (calc/engine renderActivity) moves, verbatim, to after the result section.

import { ACTIVITY_HEADING, ACTIVITY_STAMP, APPENDIX_HEADING, APPENDIX_STAMP } from "./calc/engine.ts";
import { BRIDGE } from "./pipeline.ts";
import { AttributeError, D, END, possessive, pyLen, rstrip, S, splitlines, strip, stripChars, typeName, words } from "./py.ts";

export const FALLBACK_NOTE =
	"Kalkylen räknades av språkmodellen, eftersom CAIA:s kalkylmotor inte kunde " +
	"läsa talen ur analysen. Nedan står kalkylstegets text oförändrad. Den är " +
	"inte kontrollerad av motorn.";
export const MISSING_NOTE = "Kalkylstegets text fanns inte i analysens historik, så ingen beräkningsbilaga kunde bifogas.";
// The tool was called Zaid until October 2026, and a kalkyl step from before
// the rename still carries that stamp; its appendix is the engine's all the same.
const STAMPS = [APPENDIX_STAMP, APPENDIX_STAMP.replace("CAIA:s kalkylmotor", "Zaids kalkylmotor")];

// Runs of blanks are possessive in the Python (security review S3), here
// possessive().
const SP = `[${S}]`;
const SP0 = possessive(SP, "*");
const SP1 = possessive(SP, "+");
const NOT_SP = `[^${S}]`;

// A heading the model writes for its own appendix: "**Teknisk bilaga: ...**",
// "## Teknisk bilaga", "10) Beräkningsbilaga", "Bilaga 1: Beräkningssteg".
const APPENDIX_WORDS_SRC = `(?:teknisk${SP1}bilaga|beräkningsbilaga|bilaga${SP0}${possessive(`[${D}]`, "*")}${SP0}:?${SP0}beräkningssteg)`;
const APPENDIX_WORDS = new RegExp(`^${APPENDIX_WORDS_SRC}`, "iu");
// The whole title is the appendix phrase, as in "Teknisk bilaga: Beräkningssteg".
const APPENDIX_TITLE = new RegExp(`^${APPENDIX_WORDS_SRC}(?:${SP0}:${SP0}beräkningssteg)?${SP0}:?${SP0}${END}`, "iu");
const NUMBERED = `(?:[${D}]+${SP0}[.)]${SP0})?`;
const PREFIX = new RegExp(`^(?:[-*>]${SP1})?${NUMBERED}`, "u");
const ATX = new RegExp(`^#{1,6}${SP1}${NUMBERED}(?<text>[^\\n]*)${END}`, "u");
// Blanks other than a newline: Python's [^\S\n].
const BLANK = `[${S.replace("\\n", "")}]`;
const BOLD_LINE = new RegExp(
	`^(?:\\*\\*|__)${SP0}${NUMBERED}(?<text>(?:${possessive(BLANK, "*")}${NOT_SP})+?)${SP0}(?:\\*\\*|__)${SP0}:?${END}`,
	"u",
);
// The appendix is the report's last section, 85-88 % into the reports
// measured. A match before the middle is a table of contents or a reference.
const MIN_START = 0.5;

type Turn = Record<string, unknown>;

// turn.get("content", ""), which the Python strips or finds in as a str.
function content(turn: Turn, nullable: boolean): string | null {
	const v = Object.hasOwn(turn, "content") ? turn.content : "";
	if (typeof v === "string" || (nullable && v === null)) return v;
	throw new AttributeError(`'${typeName(v)}' object has no attribute '${nullable ? "find" : "strip"}'`);
}

/** The kalkyl step's output: the assistant turn right before the last
 * "Kalkylen är klar" bridge. null if the history has no such turn. */
export function kalkylOutput(history: Turn[]): string | null {
	const bridge = BRIDGE.kalkyl;
	for (let i = history.length - 1; i > 0; i--) {
		const turn = history[i];
		if (turn?.role === "user" && strip(content(turn, false) ?? "") === bridge) {
			const prev = history[i - 1];
			return prev?.role === "assistant" ? content(prev, true) : null;
		}
	}
	return null;
}

/** The appendix the report ends with, taken verbatim from the kalkyl step. */
export function appendixForReport(history: Turn[]): string {
	const kalkyl = kalkylOutput(history);
	if (kalkyl === null) return `${APPENDIX_HEADING}\n\n${MISSING_NOTE}`;
	const start = kalkyl.indexOf(APPENDIX_HEADING);
	if (start >= 0 && STAMPS.some((stamp) => kalkyl.slice(start).includes(stamp))) return strip(kalkyl.slice(start));
	return `${APPENDIX_HEADING}\n\n${FALLBACK_NOTE}\n\n${strip(kalkyl)}`;
}

function boldTitle(rest: string): string | null {
	const text = BOLD_LINE.exec(rest)?.groups?.text;
	return text !== undefined && !text.includes("**") && !text.includes("__") ? text : null;
}

/** A line that opens an appendix, as opposed to prose that mentions one: a #
 * heading, a line bold from end to end, or a bare line that is nothing but
 * the appendix title, perhaps after a bullet, quote mark or section number.
 * "Se Teknisk bilaga för detaljer." and "**Teknisk bilaga:** se sist" stay. */
export function isAppendixHeading(line: string): boolean {
	const raw = strip(line);
	if (!raw) return false;
	const atx = ATX.exec(raw);
	if (atx) return APPENDIX_WORDS.test(stripChars(atx.groups?.text ?? "", "*_ "));
	const rest = raw.replace(PREFIX, "");
	const bold = boldTitle(rest);
	if (bold !== null) return APPENDIX_WORDS.test(bold);
	return APPENDIX_TITLE.test(rest);
}

/** Cut the report at the appendix heading the model wrote: everything from
 * it on is the model's own calculation. Only a heading in the second half
 * counts, so a table of contents never cuts the report short. Returns
 * [text, whether it cut]. */
export function stripHandwrittenAppendix(text: string): [string, boolean] {
	const lines = splitlines(text, true);
	const earliest = pyLen(text) * MIN_START;
	let offset = 0;
	for (const [i, line] of lines.entries()) {
		if (offset >= earliest && isAppendixHeading(line)) return [rstrip(lines.slice(0, i).join("")), true];
		offset += pyLen(line);
	}
	return [rstrip(text), false];
}

/** The kalkyl step's "Vad åtgärden ändrar i verksamheten", verbatim, or ""
 * when the step has none. */
export function activityForReport(history: Turn[]): string {
	const kalkyl = kalkylOutput(history);
	if (!kalkyl) return "";
	const start = kalkyl.indexOf(ACTIVITY_HEADING);
	if (start < 0) return "";
	const end = kalkyl.indexOf(APPENDIX_HEADING, start);
	const block = strip(kalkyl.slice(start, end >= 0 ? end : kalkyl.length));
	return block.includes(ACTIVITY_STAMP) ? block : "";
}

// The report's section titles (agents/rapport), written as a heading, a bold
// line, a numbered line or a bare line. Only a whole line that is exactly a
// title counts.
const REPORT_TITLE = new RegExp(
	"^(?:kort beskrivning av åtgärden|beräknad klimatnytta|vad åtgärden ändrar i verksamheten" +
		"|uppmätt och antaget|hur åtgärden minskar utsläppen|nyckelantaganden och beräkningsgrund" +
		`|tidsprofil${SP0}[–—:-]?${SP0}när kommer effekten\\??|osäkerhet, qa och beroenden` +
		`|rekommendation och nästa steg|följ upp med|källor och underlag)${END}`,
	"iu",
);
const TITLE_MARKUP = new RegExp(`^(?:#{1,6}${SP1})?${NUMBERED}(?:\\*\\*|__)?${SP0}${NUMBERED}`, "u");
const TITLE_END = new RegExp(`${SP0}(?:\\*\\*|__)?${SP0}:?${SP0}(?:\\*\\*|__)?${SP0}${END}`, "gu");

/** The line's text without heading markup, lower-case: "## 3. **Hur
 * åtgärden minskar utsläppen**:" gives "hur åtgärden minskar utsläppen". */
export function title(line: string): string {
	const bare = strip(line).replace(TITLE_MARKUP, "");
	return words(bare.replace(TITLE_END, "")).join(" ").toLowerCase();
}

export function isTitle(line: string, wanted: string | null = null): boolean {
	const t = title(line);
	return wanted ? t === wanted : Boolean(t && REPORT_TITLE.test(t));
}

// The block goes in front of the section after "Beräknad klimatnytta", so the
// units stand beside the tons; in a follow-up report "Uppmätt och antaget"
// comes first.
const RESULT = "beräknad klimatnytta";
const AFTER_RESULT = ["uppmätt och antaget", "hur åtgärden minskar utsläppen"];

export function isSectionStart(line: string): boolean {
	const raw = strip(line);
	if (!raw) return false;
	if (ATX.test(raw) || isTitle(raw)) return true;
	return boldTitle(raw.replace(PREFIX, "")) !== null;
}

/** The report without a copy of the engine's section the model wrote
 * itself: from its heading to the next section. */
export function withoutCopy(body: string): string {
	const lines = splitlines(body, true);
	for (const [i, line] of lines.entries()) {
		if (isTitle(line, "vad åtgärden ändrar i verksamheten")) {
			let j = i + 1;
			while (j < lines.length && !isSectionStart(lines[j] ?? "")) j++;
			return [...lines.slice(0, i), ...lines.slice(j)].join("");
		}
	}
	return body;
}

/** The engine's activity section right after the report's result section,
 * or at the end when the report has no section after it. */
export function withActivity(body: string, block: string): string {
	if (!block) return body;
	const text = withoutCopy(body);
	const lines = splitlines(text, true);
	const found = lines.findIndex((line) => isTitle(line, RESULT));
	const start = found >= 0 ? found : 0;
	for (let i = start; i < lines.length; i++) {
		if (AFTER_RESULT.includes(title(lines[i] ?? ""))) {
			const head = rstrip(lines.slice(0, i).join(""));
			return rstrip(`${head}\n\n${block}\n\n${lines.slice(i).join("")}`);
		}
	}
	return `${rstrip(text)}\n\n${block}`;
}

/** The rapport agent's text without its own appendix, with the kalkyl step's
 * activity section beside the result and its appendix last. Returns
 * [report, whether a hand-written appendix was cut]. */
export function withEngineAppendix(report: string, history: Turn[]): [string, boolean] {
	const [stripped, cut] = stripHandwrittenAppendix(report);
	const body = withActivity(stripped, activityForReport(history));
	return [`${body}\n\n${appendixForReport(history)}\n`, cut];
}
