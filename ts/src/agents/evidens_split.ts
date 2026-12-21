// Port of next/src/caia/agents/evidens_split.py. Evidens (step 4) split into
// one call per driver plus a merge, so that no single model call grows with
// the number of drivers:
//
//     plan   (no model call)  ->  drivers from baslinje/EMAP in the history
//     part   x N, in parallel ->  one driver block each
//     merge  (one call)       ->  frame sections + consistency check + corrections
//
// The merge catches what the parts cannot see, above all double counting. It
// does not rewrite the driver blocks: the code assembles the final text from
// the parts verbatim and only swaps in a block or a field the merge explicitly
// corrected, so a number reaches step 5 either as the part wrote it or as a
// visible correction. The assembled text has the same headings and field
// labels as the single-call step.

import { complete, type Model, type Turn } from "../api_client.ts";
import { getDataContext, loadParameterLibrary } from "../data/parameters.ts";
import { DRIVER, LABELLED, norm, PARAMETER, splitParamName } from "../evidence.ts";
import { type Kommun, render } from "../kommun.ts";
import { type Mode, POTENTIAL } from "../mode.ts";
import { casefold, D, decimal, END, finditer, lstrip, possessive, rstrip, S, splitlines, strip, stripChars, WORD } from "../py.ts";
import { SYSTEM_PROMPT } from "./evidens.ts";
import { forMode } from "./uppfoljning.ts";

export const PART_MAX_OUTPUT = 5000;
// 8000 (20000 with medium headroom) clipped 2 of 3 merges of a four-driver
// follow-up on 2026-09-30.
export const MERGE_MAX_OUTPUT = 14000;

export const MARK_SCOPE = "[[AVGRÄNSNING]]";
export const MARK_DRIVERS = "[[DRIVARBLOCK]]";
export const MARK_CORRECTIONS = "[[KORRIGERINGAR]]";

export const DRIVER_SECTION_HEADING = "## Antaganden per drivare";

/** A part or the merge returned something the step cannot safely use. Step 5
 * would compute a total from whatever drivers reached it, and a missing driver
 * looks exactly like a driver with no effect. */
export class EvidensSplitError extends Error {
	override name = "EvidensSplitError";
}

/** A field edit names a parameter or field the block does not have.
 * assembleWithSkipped leaves the block as the part wrote it and says so in the
 * text (SKIPPED_NOTE). */
export class EditTargetMissing extends EvidensSplitError {
	override name = "EditTargetMissing";
}

// No colon anywhere in it: a "Label: value" line right after the last block
// would be read as a field of that driver.
export const SKIPPED_NOTE =
	"Programmets anmärkning om rättelserna. {n} av sammanfogningens rättelser " +
	"kunde inte föras in, eftersom de gäller något som inte finns i drivarblocket. " +
	"Värdena i blocken är alltså inte ändrade på de punkterna, även om " +
	"Samstämmighetskontrollen ovan säger det. Övriga rättelser är införda. " +
	"De som inte fördes in står här.";

export type Driver = { number: number; name: string };

/** One driver's answer: `block` goes into the final text as it stands,
 * `notes` (scope, key assumptions, data gaps, sources) only to the merge. */
export type Part = { driver: Driver; block: string; notes: string; raw: string };

// With IGNORECASE Python also matches the dotless ı and the dotted İ for i.
const fold = (word: string) => word.replace(/[iI]/g, "[iIıİ]");
const DRIVARE = fold("Drivare");

const DRIVER_AT = new RegExp(DRIVER.source, `${DRIVER.flags}y`);

const codePoints = (s: string, n: number) => Array.from(s).slice(0, n).join("");

// ---------- plan ----------

/** A previous evidens answer also carries 'Drivare N:' blocks; on a feedback
 * re-run it sits later in the history than baslinje and must not be taken for
 * the driver list. */
export function looksLikeEvidens(text: string): boolean {
	return text.includes("Evidens & antaganden för åtgärd") || text.includes("Antagande_med");
}

function driverAt(line: string): boolean {
	DRIVER_AT.lastIndex = 0;
	return DRIVER_AT.test(line);
}

/** True when the first non-blank line after `pos` is a labelled field. Reads a
 * window that grows until it holds that line, never the whole rest of the
 * text: this runs once per heading. */
export function opensFieldBlock(text: string, pos: number): boolean {
	let size = 400;
	for (;;) {
		const lines = splitlines(text.slice(pos, pos + size));
		const whole = pos + size >= text.length;
		// The window may have cut its last line short, so that line only
		// counts once the window reaches the end of the text.
		for (const line of whole ? lines : lines.slice(0, -1)) {
			if (strip(line)) return LABELLED.test(line) && !driverAt(line);
		}
		if (whole) return false;
		size *= 4;
	}
}

/** The driver list evidens must cover: the newest earlier step that names
 * drivers (baslinje, else EMAP), numbered as that step wrote them. [] when
 * nothing parses; the caller then uses the single-call step. */
export function driversFromHistory(history: readonly { role?: unknown; content?: unknown }[]): Driver[] {
	for (const message of [...history].reverse()) {
		if (message.role !== "assistant") continue;
		const text = message.content || "";
		if (typeof text !== "string" || looksLikeEvidens(text)) continue;
		const found = new Map<number, string>();
		for (const match of finditer(DRIVER, text)) {
			// Only a heading that opens a block of fields counts: "Drivare 2: se
			// ovan" would otherwise ask a part to invent a driver.
			if (!opensFieldBlock(text, match.index + match[0].length)) continue;
			const number = decimal(match.groups?.number ?? "");
			const name = stripChars(strip(match.groups?.name ?? ""), "*_ ");
			// Baslinje lists every driver twice (nuläge and BAU); the first wins.
			if (!found.has(number)) found.set(number, name || `Drivare ${number}`);
		}
		if (found.size) return [...found.keys()].sort((a, b) => a - b).map((n) => ({ number: n, name: found.get(n) ?? "" }));
	}
	return [];
}

// ---------- parts ----------

export function contextSystem(kommun: Kommun, extra: string, dataContext: string): string {
	let system = render(kommun, SYSTEM_PROMPT);
	system += `\n\n<parameterbibliotek>\n${loadParameterLibrary(kommun)}\n</parameterbibliotek>`;
	const context = dataContext || getDataContext(kommun);
	if (context) system += `\n\n<localData>\n${context}\n</localData>`;
	return `${system}\n\n${extra}`;
}

// The tags the split steps' prompts are framed with, also written with blanks
// ("< /delsteg>"): a model may well read that as the closing tag.
const FRAME_TAG = new RegExp(
	`<(?=[ \\t]*(?:/[ \\t]*)?(?:delsteg|delresultat|localData|${fold("parameterbibliotek")})(?![${WORD}]))`,
	"giu",
);

/** Text from the client or a model, placed inside one of the prompt's own
 * tags: it must not close the tag and go on as instructions. */
export function asData(text: string): string {
	return text.replace(FRAME_TAG, "‹");
}

export function driverList(drivers: Driver[]): string {
	return drivers.map((d) => `  - Drivare ${d.number}: ${asData(d.name)}`).join("\n");
}

export function partInstruction(driver: Driver, drivers: Driver[]): string {
	return `<delsteg>
Steget är uppdelat: varje drivare bedöms i ett eget anrop, parallellt, och ett
sista anrop fogar samman delarna. Det här anropet ansvarar ENBART för:

  Drivare ${driver.number}: ${asData(driver.name)}

Alla drivare i analysen (de övriga bedöms i andra anrop, som inte ser ditt svar):
${driverList(drivers)}

Detta ersätter textstrukturen i ioContract. Skriv INTE rubrikraden och INTE
avsnitten "Kort om detta steg", "Underlag från tidigare steg", "Påverkade
drivare och parametrar", "Nyckelantaganden – överblick", "Övergripande
antaganden och scenariologik", "Dataluckor för detta steg" eller "Externa
källor och studier". Dem skriver sammanfogningen.

Svara med exakt detta, i denna ordning:

1) Blocket för din drivare i formatet från avsnitt 5 ("Antaganden per drivare"),
   med samma radetiketter, och med första raden exakt:
   Drivare ${driver.number}: ${asData(driver.name)}
   Behåll numret ${driver.number}. Påverkas drivaren inte, eller ska den inte
   kvantifieras, skriv ändå blocket: Mekanism säger det och att klimatnyttan inte
   kvantifieras för drivaren.

2) En rad med enbart ${MARK_SCOPE}, följd av 1-3 meningar om vilken
   utsläppsförändring ditt block räknar (vilken aktivitet och vilken
   emissionsfaktor, via ΔA, ΔEF eller adoption) och vilka effekter du medvetet
   lämnar till andra drivare. Sammanfogningen använder detta för att hitta
   dubbelräkning, så var konkret.

3) Därefter, under egna rader:
   Nyckelantaganden: 1-3 punkter för din drivare.
   Dataluckor: högst 4 punkter för din drivare.
   Externa källor: högst 4 punkter, eller "Inga".

Räkna bara den effekt som hör till din drivare. Fångas en effekt redan av en
annan drivare i listan ovan, räkna den inte här utan skriv det i avgränsningen.

Det som gäller hela åtgärden (när bytet hade skett i BAU, rampen, antal
effektår, attributionen) tar du från åtgärdsprofilen och baslinjen, så att alla
drivare följer samma förlopp. Anser du att något av det borde ändras, bygg inte
in ändringen i ditt block: skriv förslaget med motivering i avgränsningen, så
avgör sammanfogningen det för alla drivare samtidigt.

Håll blocket lika kort som ett drivarblock i det samlade steget: en eller två
meningar per fält, inga upprepningar av underlaget. Ge varje parameter ett eget
kort namn efter "Parameter:" (ΔA, ΔEF, adoption, effektår, EF_el och så vidare),
aldrig bara "annan", så att en rättelse kan peka ut den.
</delsteg>`;
}

/** Separate a part answer into its driver block and the notes for the merge.
 * Fails when the block is missing or carries another number: a part that
 * answered for the wrong driver would leave its own uncovered while looking
 * complete. */
export function splitPart(driver: Driver, text: string): Part {
	text = strip(text || "");
	const cut = text.indexOf(MARK_SCOPE);
	if (cut === -1) {
		throw new EvidensSplitError(
			`Delsvaret för drivare ${driver.number} saknar avgränsningen ` +
				`(${MARK_SCOPE}), som sammanfogningen behöver för att hitta dubbelräkning.`,
		);
	}
	const before = text.slice(0, cut);
	const notes = strip(text.slice(cut + MARK_SCOPE.length));
	// Only the block half is checked for headings: the notes may well say
	// "Drivare 1: räknas där" about a neighbour.
	const headings = finditer(DRIVER, before);
	const first = headings[0];
	if (!first) throw new EvidensSplitError(`Delsvaret för drivare ${driver.number} saknar ett drivarblock.`);
	const numbers = [...new Set(headings.map((m) => decimal(m.groups?.number ?? "")))].sort((a, b) => a - b);
	if (numbers.length !== 1 || numbers[0] !== driver.number) {
		throw new EvidensSplitError(
			`Delsvaret för drivare ${driver.number} innehåller block för drivare ${numbers.map(String).join(", ")}.`,
		);
	}
	const block = strip(before.slice(first.index));
	if (!isBlock(block)) {
		throw new EvidensSplitError(
			`Drivarblocket för drivare ${driver.number} har varken antagandespann ` +
				"eller en uttrycklig notering om att effekten inte kvantifieras.",
		);
	}
	return { driver, block, notes, raw: text };
}

export async function runPart(
	model: Model,
	kommun: Kommun,
	history: Turn[],
	driver: Driver,
	drivers: Driver[],
	dataContext = "",
	mode: Mode = POTENTIAL,
): Promise<Part> {
	const system = contextSystem(kommun, partInstruction(driver, drivers), dataContext);
	const text = await complete(model, "evidens_part", forMode(system, "evidens_part", mode), history, PART_MAX_OUTPUT);
	return splitPart(driver, text);
}

// ---------- merge ----------

export function mergeInstruction(parts: Part[]): string {
	const rendered = parts
		.map(
			(p) =>
				`<delresultat drivare="${p.driver.number}">\n${asData(p.block)}\n\n` +
				`Avgränsning och noter:\n${asData(p.notes)}\n</delresultat>`,
		)
		.join("\n\n");
	return `<delsteg>
Steget har delats upp: varje drivare har bedömts i ett eget anrop, parallellt.
Inget av anropen såg de andras antaganden. Delresultaten står nedan. Du är
sammanfogningen, och det är bara du som ser helheten.

${rendered}

Din första uppgift är att granska helheten efter motsägelser som uppstår när
ingen ser mer än en drivare:
- Dubbelräkning: samma utsläppsminskning räknad på två drivare, eller på samma
  drivare via både ΔA och ΔEF för samma effekt. Läs avgränsningarna mot varandra.
- En effekt som alla avgränsningar lämnar till någon annan, så att ingen räknar den.
- Oförenliga antaganden mellan drivare: olika bytesår, adoption eller tidsaspekt
  för samma utrustning, olika tolkning av BAU, eller en kopplad drivare (t.ex.
  tillkommande el) som inte följer huvuddrivarens förlopp.
- Overlap_faktor större än minsta av Territoriell_faktor och Konsumtion_faktor,
  och domänreglerna ovan.
- Enheter som inte går ihop med baslinjens A0 och EF0.
Leta bara efter det som står i listan. Räkna inte om delarnas tal och pröva
inte deras källor: varje del har redan gjort det för sin drivare.

Svara sedan med exakt detta, i denna ordning, och så kort som det går:

1) Rubrikraden "Evidens & antaganden för åtgärd: [ÅTGÄRDENS TITEL]" och
   avsnitten "Kort om detta steg" (1-2 meningar), "Underlag från tidigare steg"
   (2-3 meningar) och "Påverkade drivare och parametrar" (en rad per drivare:
   namn, ΔA eller ΔEF, och kort varför), enligt textstrukturen i ioContract.

2) En rad med enbart ${MARK_DRIVERS}. Den ersätter hela avsnittet "Antaganden
   per drivare", även rubriken: skriv inte om drivarblocken här, de sätts in
   ordagrant av programmet.

3) Avsnitten "Nyckelantaganden – överblick" (3-5 punkter, en mening var),
   "Övergripande antaganden och scenariologik" (3-5 meningar), "Dataluckor för
   detta steg" (högst 5 punkter, de viktigaste för helheten) och "Externa källor
   och studier" (högst 8 punkter, en rad var: källa och vad den belägger), för
   helheten. Sammanfatta delarnas noter, räkna inte upp dem alla, och upprepa
   inga tal som redan står i drivarblocken.

4) Avsnittet "Samstämmighetskontroll": högst 4 punkter, en mening var: vad du
   kontrollerade, vad du hittade och vad du ändrade. Hittade du
   inget, skriv vad du kontrollerade och att inga motsägelser hittades. Nämn
   bara de gällande värdena, inte ersatta. Ta här ställning till delarnas
   förslag om åtgärdens gemensamma förlopp (bytesår, ramp, effektår,
   attribution).

5) En rad med enbart ${MARK_CORRECTIONS}. Därefter rättelserna, som programmet
   för in i blocken. Ändra bara det som motsägelsen kräver. Ett ändrat fält
   skrivs som en rad:
     Drivare N | parameter | Fältetikett: nytt värde
   där "parameter" är parameterns namn som det står efter "Parameter:" i
   blocket (utan parentesen), eller "-" för fält på drivarnivå (Mekanism,
   Attribut, Uppfattning, Osäkraste_led, Territoriell_faktor, Konsumtion_faktor,
   Overlap_faktor, Motivering_faktorer).
   Fältetiketten är exakt den i blocket, t.ex. Antagande_med eller Tidsaspekt.
   Exempel:
     Drivare 2 | ΔA | Tidsaspekt: per effektår enligt Drivare 1 (bensin), därefter 0
     Drivare 3 | - | Overlap_faktor: 0.0
   Rätta med fältrader, även när flera fält i samma block ändras. Bara om en
   drivare behöver en ny parameter eller byggas om i grunden skriver du i
   stället hela blocket, med första raden "Drivare N: [namn]". Behövs inga
   rättelser, skriv "Inga".

Utanför drivarblocken: börja aldrig en rad med "Drivare N:". Skriv "Drivare N
(kort namn)" när du hänvisar till en drivare i löptext.
</delsteg>`;
}

/** The final evidens text from the merge frame and the part blocks, and the
 * numbers of the drivers the merge corrected. */
export function assemble(parts: Part[], mergeText: string): [string, number[]] {
	const [text, corrected] = assembleWithSkipped(parts, mergeText);
	return [text, corrected];
}

/** assemble, plus the field edits skipped because their target is not in the
 * block (EditTargetMissing), one message each. The same messages stand at the
 * end of the text, under SKIPPED_NOTE, so the QA and report steps read them
 * too. */
export function assembleWithSkipped(parts: Part[], mergeText: string): [string, number[], string[]] {
	const text = strip(mergeText || "");
	if (text.split(MARK_DRIVERS).length !== 2) {
		throw new EvidensSplitError(
			`Sammanfogningen saknar platsen för drivarblocken (${MARK_DRIVERS}), så underlaget kan inte sättas ihop.`,
		);
	}
	if (text.split(MARK_CORRECTIONS).length !== 2) {
		throw new EvidensSplitError(`Sammanfogningen saknar avsnittet för korrigeringar (${MARK_CORRECTIONS}).`);
	}
	let [head = "", rest = ""] = text.split(MARK_DRIVERS);
	if (!rest.includes(MARK_CORRECTIONS)) {
		throw new EvidensSplitError("Korrigeringarna står före drivarblocken i sammanfogningen.");
	}
	let [tail = "", corrections = ""] = rest.split(MARK_CORRECTIONS);

	const byNumber = new Map<number, string>();
	for (const p of parts) byNumber.set(p.driver.number, p.block);
	const corrected: number[] = [];
	const mark = (number: number) => {
		if (!corrected.includes(number)) corrected.push(number);
	};

	// Whole-block replacements first, then field edits on top of whatever
	// block stands, so a merge may rebuild one driver and patch another.
	const edits: Record<string, string>[] = [];
	const kept: string[] = [];
	for (const line of splitlines(corrections)) {
		const edit = FIELD_EDIT.exec(editShape(line));
		if (edit) edits.push(edit.groups ?? {});
		else kept.push(line);
	}
	corrections = kept.join("\n");

	const replaced = new Set<number>();
	const matches = finditer(DRIVER, corrections);
	// Whatever is left before the first replacement block must not be an edit
	// the parser could not read: dropping it quietly would pass the
	// contradiction on.
	const labels = new Set<string>();
	for (const b of byNumber.values()) {
		for (const line of splitlines(b)) {
			const m = LABELLED.exec(line);
			if (m) labels.add(norm(m.groups?.label ?? ""));
		}
	}
	const firstAt = matches[0]?.index ?? corrections.length;
	for (const line of splitlines(corrections.slice(0, firstAt))) refuseUnreadEdit(line, labels);
	matches.forEach((match, i) => {
		const number = decimal(match.groups?.number ?? "");
		if (!byNumber.has(number)) {
			throw new EvidensSplitError(`Sammanfogningen korrigerar drivare ${number}, som inte finns i analysen.`);
		}
		const end = matches[i + 1]?.index ?? corrections.length;
		const block = strip(corrections.slice(match.index, end));
		// A stray sentence starting "Drivare 1:" must never replace a real
		// block, so a replacement has to have a block's shape.
		if (!isBlock(block)) {
			throw new EvidensSplitError(
				`Sammanfogningen har en rad om drivare ${number} i rättelserna som varken är ` +
					`en fälträttelse eller ett helt drivarblock: "${codePoints(splitlines(block)[0] ?? "", 80)}".`,
			);
		}
		for (const line of splitlines(block).slice(1)) refuseUnreadEdit(line, labels, true);
		if (replaced.has(number)) throw new EvidensSplitError(`Sammanfogningen skriver om drivare ${number} två gånger.`);
		replaced.add(number);
		byNumber.set(number, block);
		mark(number);
	});

	const skipped: string[] = [];
	for (const edit of edits) {
		const number = decimal(edit.number ?? "");
		const block = byNumber.get(number);
		if (block === undefined) {
			throw new EvidensSplitError(`Sammanfogningen korrigerar drivare ${number}, som inte finns i analysen.`);
		}
		try {
			byNumber.set(number, applyFieldEdit(block, number, edit.param ?? "", edit.label ?? "", edit.value ?? ""));
		} catch (e) {
			// Not marked as corrected: nothing in the block changed.
			if (!(e instanceof EditTargetMissing)) throw e;
			skipped.push(e.message);
			continue;
		}
		mark(number);
	}

	head = withoutTrailingHeading(head);

	const blocks = [...byNumber.keys()]
		.sort((a, b) => a - b)
		.map((n) => byNumber.get(n) ?? "")
		.join("\n\n");
	tail = strip(defuseDriverLines(tail));
	if (skipped.length) {
		let note = [SKIPPED_NOTE.replace("{n}", String(skipped.length)), ...skipped.map((m) => `- ${m}`)].join("\n");
		// The prompt puts that section last; a merge that left it out still
		// gets the note under a heading of its own, not in a card.
		if (!tail.includes("Samstämmighetskontroll")) note = `## Samstämmighetskontroll\n${note}`;
		tail = strip(`${tail}\n\n${defuseDriverLines(note)}`);
	}
	const final = `${rstrip(defuseDriverLines(head))}\n\n${DRIVER_SECTION_HEADING}\n\n${blocks}\n\n${tail}\n`;
	return [final, corrected, skipped];
}

const W0 = possessive("[ \\t]", "*");
const W1 = possessive("[ \\t]", "+");

const SECTION_HEADING_LINE = new RegExp(
	`^${W0}(?:#{1,6}${W0})?(?:[${D}]\\)${W0})?${possessive("\\*", "*")}${W0}` +
		`Antaganden per ${fold("drivare")}${W0}:?${possessive("\\*", "*")}${W0}$`,
	"iu",
);

/** The model sometimes writes the section heading right before the marker
 * anyway; the code adds its own, so drop a trailing duplicate. Read from the
 * end a line at a time; the first line stays whatever it says. */
export function withoutTrailingHeading(head: string): string {
	const lines = rstrip(head).split("\n");
	while (lines.length > 1 && SECTION_HEADING_LINE.test(lines[lines.length - 1] ?? "")) lines.pop();
	return lines.join("\n");
}

// Runs of blanks are possessive and the free-text parts end on a non-blank,
// as in evidence.ts: the merge reads these lines from text the client sends.
const FIELD_EDIT = new RegExp(
	`^${W0}(?:[-*+]${W1})?${DRIVARE}${W0}(?<number>[${D}]+)${W0}\\|${W0}` +
		`(?<param>(?:${W0}[^| \\t\\n])*?)${W0}\\|${W0}` +
		`(?<label>(?:${W0}[^:| \\t\\n])+?)${W0}:${W0}` +
		`(?<value>(?:${W0}[^ \\t\\n])*?)${W0}${END}`,
	"iu",
);

const TABLE_MARKER = new RegExp(`^(?:[-*+]|[${D}]+[.)])[ \\t]+`, "u");
const BOLD_DRIVER = new RegExp(`^(\\*\\*|__)(${DRIVARE}[ \\t]*[${D}]+)\\1`, "iu");

/** A field edit as the prompt asks for it, from the shapes a model slips
 * into: a table row with outer pipes, a list marker, a bold driver name. Only
 * the frame is touched, never the value. */
export function editShape(line: string): string {
	let s = strip(line);
	if (s.startsWith("|") && s.endsWith("|") && s.split("|").length - 1 >= 4) s = strip(s.slice(1, -1));
	s = s.replace(TABLE_MARKER, "");
	return s.replace(BOLD_DRIVER, "$2");
}

const NAMES_DRIVER = new RegExp(`${DRIVARE}[ \\t]*[${D}]+`, "iu");
const ONE_BLANK = /[ \t]+/g;

// An edit without its pipes: the driver, maybe "(short name)", then at most a
// parameter name set off by dashes or commas, then a field label and a colon.
// Matched against the line with each run of blanks made one blank, and the
// number and the label possessive, so the match stays linear.
const EDIT_LIKE = new RegExp(
	`^${DRIVARE}[ \\t]*${possessive(`[${D}]`, "+")}(?:[ \\t]*\\([^)\\n]*\\))?[ \\t]*` +
		"(?:[-–—,.][ \\t]*(?:[^-–—,.:|\\n]{1,80}?[ \\t]*[-–—,][ \\t]*)?)?" +
		`(?<label>${possessive(`[^${S}:|]`, "+")})${W0}:`,
	"iu",
);

/** Throws when a line not read as a correction is one: it names a driver next
 * to the field separator, or it is an edit without the separators (a driver,
 * then one of the blocks' field labels and a colon). Inside a replacement
 * block one of the block's own fields passes, whatever its value holds. */
export function refuseUnreadEdit(line: string, labels: ReadonlySet<string>, inBlock = false): void {
	const field = LABELLED.exec(line);
	if (inBlock && field && labels.has(norm(field.groups?.label ?? ""))) return;
	const editLike = EDIT_LIKE.exec(editShape(line).replace(ONE_BLANK, " "));
	if ((line.includes("|") && NAMES_DRIVER.test(line)) || (editLike && labels.has(norm(editLike.groups?.label ?? "")))) {
		throw new EvidensSplitError(
			"Sammanfogningen har en rättelse som programmet inte kan läsa: " +
				`"${codePoints(strip(line), 100)}". Formen är "Drivare N | parameter | Fältetikett: nytt värde".`,
		);
	}
}

const NO_PARAM = ["", "-", "–"];

/** Replace one field's value in a driver block, keeping label and indent. A
 * parameter or field not in the block throws EditTargetMissing; an empty value
 * or an ambiguous parameter name throws EvidensSplitError. */
export function applyFieldEdit(block: string, number: number, param: string, label: string, value: string): string {
	const lines = splitlines(block);
	param = stripChars(strip(param), "*_ ");
	const want = norm(label);
	if (!strip(value)) throw new EvidensSplitError(`Rättelsen av drivare ${number} (${label}) saknar ett nytt värde.`);

	const starts = lines.flatMap((line, i) => (PARAMETER.test(line) ? [i] : []));
	let lo: number;
	let hi: number;
	if (NO_PARAM.includes(param)) {
		lo = 0;
		hi = starts[0] ?? lines.length;
	} else {
		const found: [number, number][] = [];
		starts.forEach((i, k) => {
			const [name] = splitParamName(stripChars(strip(PARAMETER.exec(lines[i] ?? "")?.groups?.name ?? ""), "*_ "));
			if (casefold(name) === casefold(param)) found.push([i + 1, starts[k + 1] ?? lines.length]);
		});
		const only = found[0];
		if (!only) {
			throw new EditTargetMissing(`Rättelsen av drivare ${number} gäller parametern "${param}", som inte finns i blocket.`);
		}
		if (found.length > 1) {
			// Two parameters called "annan" happen; guessing which one the
			// merge meant could change the wrong number.
			throw new EvidensSplitError(
				`Rättelsen av drivare ${number} gäller parametern "${param}", men blocket har ` +
					`${found.length} parametrar med det namnet.`,
			);
		}
		[lo, hi] = only;
	}

	for (let i = lo; i < hi; i++) {
		const line = lines[i] ?? "";
		const m = LABELLED.exec(line);
		if (!m || norm(m.groups?.label ?? "") !== want) continue;
		const indent = line.slice(0, line.length - lstrip(line).length);
		lines[i] = `${indent}${strip(m.groups?.label ?? "")}: ${strip(value)}`;
		// Drop the old value's continuation lines, or they would be read as
		// the tail of the new one.
		let j = i + 1;
		while (j < hi && strip(lines[j] ?? "") && !LABELLED.test(lines[j] ?? "") && !PARAMETER.test(lines[j] ?? "")) j++;
		lines.splice(i + 1, j - (i + 1));
		return lines.join("\n");
	}
	const where = NO_PARAM.includes(param) ? "drivarnivån" : `parametern "${param}"`;
	throw new EditTargetMissing(`Rättelsen av drivare ${number} gäller fältet "${label}" på ${where}, som inte finns i blocket.`);
}

/** A driver block's shape: a Mekanism field, and either a parameter with an
 * assumption span or an explicit statement that it is not quantified. */
export function isBlock(block: string): boolean {
	const labels: [string, string][] = [];
	let hasParam = false;
	for (const line of splitlines(block).slice(1)) {
		if (PARAMETER.test(line)) {
			hasParam = true;
			continue;
		}
		const m = LABELLED.exec(line);
		if (m) labels.push([norm(m.groups?.label ?? ""), m.groups?.value ?? ""]);
	}
	const names = labels.map(([name]) => name);
	if (!names.includes("mekanism")) return false;
	if (hasParam && names.some((n) => n.startsWith("antagande_"))) return true;
	return labels.some(([, value]) => value.toLowerCase().includes("kvantifieras"));
}

/** A line like "Drivare 1: påverkas via ΔA" outside the assembled blocks reads
 * as a driver heading to the panel parser, so it becomes "Drivare 1 (påverkas
 * via ΔA)". */
export function defuseDriverLines(text: string): string {
	let out = "";
	let last = 0;
	for (const m of finditer(DRIVER, text)) {
		const name = stripChars(strip(m.groups?.name ?? ""), "*_ ");
		const number = m.groups?.number ?? "";
		out += text.slice(last, m.index) + (name ? `Drivare ${number} (${name})` : `Drivare ${number}`);
		last = m.index + m[0].length;
	}
	return out + text.slice(last);
}

/** Every driver exactly once, so a client that lost a part cannot produce an
 * underlag. Python's None is null. */
export function checkPartsCover(drivers: Driver[], parts: Part[]): null {
	const want = drivers.map((d) => d.number);
	const got = parts.map((p) => p.driver.number);
	const sorted = (xs: Iterable<number>) => [...new Set(xs)].sort((a, b) => a - b);
	const missing = sorted(want.filter((n) => !got.includes(n)));
	const extra = sorted(got.filter((n) => !want.includes(n)));
	const dupes = sorted(got.filter((n) => got.indexOf(n) !== got.lastIndexOf(n)));
	const problems: string[] = [];
	if (missing.length) problems.push(`delresultat saknas för drivare ${missing.join(", ")}`);
	if (extra.length) problems.push(`delresultat för okända drivare ${extra.join(", ")}`);
	if (dupes.length) problems.push(`dubbla delresultat för drivare ${dupes.join(", ")}`);
	if (problems.length) throw new EvidensSplitError(`Underlaget är ofullständigt: ${problems.join("; ")}.`);
	return null;
}

export async function runMerge(
	model: Model,
	kommun: Kommun,
	history: Turn[],
	parts: Part[],
	dataContext = "",
	mode: Mode = POTENTIAL,
): Promise<[string, number[], string[]]> {
	const sorted = [...parts].sort((a, b) => a.driver.number - b.driver.number);
	const system = contextSystem(kommun, mergeInstruction(sorted), dataContext);
	const text = await complete(model, "evidens_merge", forMode(system, "evidens_merge", mode), history, MERGE_MAX_OUTPUT);
	return assembleWithSkipped(sorted, text);
}
