// Port of next/src/caia/agents/kalkyl_extract.py. Instead of doing arithmetic
// in the prompt, this agent reads the approved Baslinje & BAU and Evidens &
// antaganden analysis and emits a structured JSON model, which the
// deterministic engine (calc/engine) computes on. Returns a CalcModel-shaped
// object, or null when the extraction or its parse fails: the caller then
// falls back to the language-model kalkyl.

import { complete, type Model, type Turn } from "../api_client.ts";
import { kommundataBlock } from "../kallmarkering.ts";
import { type Kommun, render } from "../kommun.ts";
import { type Mode, POTENTIAL, UPPFOLJNING } from "../mode.ts";
import { floatRepr, strip } from "../py.ts";
import { forMode } from "./uppfoljning.ts";

export const HEAD = `Du är extraktionssteget i en klimatkalkyl. Din ENDA uppgift är att
omvandla den föregående analysen (Baslinje & BAU + Evidens & antaganden) till en
strukturerad numerisk modell som ett Python-program sedan räknar på. Du gör INGEN
egen matematik och skriver ingen prosa.

Svara med ENBART ett JSON-objekt (inga kodfences, ingen text före/efter) med formen:

{
  "action_name": "<åtgärdens namn>",
  "target_year": 2030,
  "key_years": [2026, 2030],
  "drivers": [
    {
      "name": "<drivarens namn>",
      "baseline_year": 2023,
      "a0": <aktivitetsnivå per år, tal>,
      "a0_unit": "<t.ex. km/år, kWh/år, ton/år>",
      "ef0": <emissionsfaktor i kg CO2e per aktivitetsenhet, tal>,
      "ef0_unit": "kg CO2e/<enhet>",
      "g_a":  {"min": <andel/år>, "med": <>, "max": <>},
      "g_ef": {"min": <andel/år>, "med": <>, "max": <>},
      "delta_a":  {"min": <andel>, "med": <>, "max": <>},
      "delta_ef": {"min": <andel>, "med": <>, "max": <>},
      "terr": <0..1>, "cons": <0..1>, "overlap": <0..1>,
      "ramp": {"start_year": 2027, "full_effect_year": 2030, "profile": "linjär",
               "end_year": {"min": 2026, "med": 2028, "max": 2030}},
      "kallor": {
        "a0":       {"ursprung": "<se KÄLLOR>", "parametrar": ["<Parameter_ID>"], "kalla": "", "not": ""},
        "ef0":      {...}, "g_a": {...}, "g_ef": {...}, "delta_a": {...}, "delta_ef": {...}
      }
    }
  ]
}

"ramp.end_year" är valfritt. Utelämna det när effekten består till målåret.

KÄLLOR (obligatoriskt, för varje drivare och vart och ett av a0, ef0, g_a, g_ef, delta_a
och delta_ef): ange var talet kommer ifrån, så som analysen redovisar det. "ursprung" är
exakt ett av:
- "parameterbibliotek": talet står i parameterbiblioteket. Ange dess Parameter_ID i
  "parametrar" (se <parameter_ids>). Är talet uträknat ur flera parametrar, ange alla och
  skriv uträkningen i "not" (t.ex. "invånare × km per person").
- "kommundata": kommunens egna värden eller datafiler, se <kommundata>. Ange namnen därifrån
  i "parametrar".
- "extern": en namngiven källa utanför biblioteket (rapport, studie, webbsida). Skriv källan
  i "kalla".
- "antagande": analysens eget antagande eller uppskattning. Skriv kort varför i "not".
Hitta aldrig på ett Parameter_ID och låna aldrig ett namn för att ett tal ska se förankrat ut.
Vet du inte var talet kommer ifrån, eller står det inte i biblioteket: välj "antagande".
En trend som är 0 för att analysen inte nämner någon trend är ett antagande.
Bygger a0 på en omfattning som är markerad som antagen (ANTAGANDE i åtgärdsprofilens
Omfattning eller i baslinjens A0), är ursprunget "antagande" och "not" börjar med
"Antagen omfattning", även när andra faktorer i uträkningen kommer ur biblioteket.
Varje "not" är högst en mening. Ska en not säga flera saker (att omfattningen är antagen,
uträkningen, att värdet är scenariernas största), skriv alla i samma mening, med
"Antagen omfattning" först; stryk ingen av dem.

ENHETSKONTRAKT (måste följas — normalisera vid behov):
- a0 = aktivitet per år i fysisk enhet. ef0 = kg CO2e PER aktivitetsenhet.
  (Så baslinjeutsläpp = a0 * ef0 i kg/år.) Om analysen anger EF i ton, gång:a med 1000.
- g_a / g_ef = årlig andelsförändring i BAU (0.01 = +1%/år, -0.02 = -2%/år).
- delta_a / delta_ef = åtgärdens andelsförändring vs BAU vid full effekt
  (NEGATIVT = minskning; -0.10 = 10% mindre). min/med/max = försiktigt/troligt/optimistiskt.
- terr/cons/overlap i [0,1]. overlap <= min(terr, cons).
  Regel: hushålls-/verksamhetsenergi => konsumtionsbaserat (terr~0.05, cons~1.0, overlap~0.05).
  Bilar i kommunen => både territoriellt och konsumtion (terr~1.0, cons~1.0, overlap~1.0).
- ramp: när effekten startar och när full effekt nås. profile: "linjär" | "s-formad" | "stegvis".
  Rampen går alltid till full effekt, 100 %. Når adoptionen i analysen inte 100 % (kraven följs
  i 60 % av projekten, hälften av hushållen byter), lägg taket i delta per scenario:
  delta_ef = minskningen × adoptionens tak. Rampen bär bara takten, aldrig taket.
- ramp.end_year (valfritt, min/med/max): sista året åtgärden gör skillnad mot BAU. Används
  vid EFTERHANDSUTVÄRDERING när analysen säger att BAU "ändå hade gjort samma sak, men
  senare" (tidigareläggning: fossilfrimål, utrangering, nationella krav). Lägg det
  kontrafaktiska ikapp-året här, per scenario (ange alla tre; ett scenario som saknas
  tolkas som "BAU hinner aldrig ikapp"), och sätt g_a till den BAU-trend som gäller
  UTÖVER ikapp-bytet (ofta 0). Lägg ALDRIG tidigareläggningen i g_a: motorn använder bara
  g_a.med, så spridningen försvinner och effekten avtar exponentiellt i stället för att upphöra.

RÄCKVIDD OCH KEDJOR (informations-, utbildnings- och möjliggörande åtgärder):
- a0 är HELA den berörda populationens aktivitet i BAU (t.ex. alla nådda personer × 1, alla
  m² som byggs per år). Räckvidd, adoption och attribution är INTE en ökning av aktivitet.
  delta_a > 0 betyder att åtgärden ÖKAR utsläppen; sätt det bara när det är avsikten
  (t.ex. tillkommande el). Uttryck i stället kedjan som delta_ef (eller delta_a < 0):
  delta = -(andel som nås × andel som ändrar × minskning × attribution), per scenario.
- Skiljer sig antalet nådda mellan scenarierna: sätt a0 till medelvärdet och skala
  min/max-delta med kvoten (min-nådda / medel-nådda respektive max / medel).
`;

// The schema refuses a delta below -1, and the rule above produces one as soon
// as the max scenario needs more than the whole medel baseline. With this rule
// four extractions of four gave the result the assumptions give by hand.
export const FLOOR = `- Ingen delta får bli mindre än -1 (-100 %): en aktivitet eller en emissionsfaktor kan inte
  bli mindre än noll.
  Hamnar ett scenario där med regeln ovan (vanligast när mängden som åtgärden ersätter eller
  undviker är hela a0 i medel och större i max), räkna i stället alla tre scenarierna mot den
  största mängden: sätt a0 till scenariernas STÖRSTA mängd och delta till varje scenarios
  andel av den (200, 500 eller 800 ton ersatt: a0 = 800, delta_a min -0.25, med -0.625,
  max -1). Bär scenarierna också ett spann i emissionsfaktorn, sätt även ef0 till sitt högsta
  värde och räkna andelarna mot a0 × ef0. Klipp aldrig ett scenario till -1 för att det ska
  rymmas: då får max-scenariot medelscenariots resultat. Skriv i "not" för a0 (och ef0) att
  värdet är scenariernas största.
`;

// With deeper reasoning the extraction more often picked a base of its own for
// a driver whose assumptions are written in another quantity than its
// baseline, and the comparison in godkant marked the numbers: 11 of 36 runs,
// none of them a misreading. With the rule: 0 of 12.
export const BASE = `
BASLINJEN (a0, ef0, g_a, g_ef):
- a0 och ef0 är baslinjens A0 och EF0 för drivaren, och g_a/g_ef dess BAU-trender, så som de
  godkändes. Normalisera bara enheten (t.ex. ton till kg). Beskriver antagandena effekten i en
  annan storhet än baslinjen (t.ex. kg CO2e per ton material när A0 står i tonkm), byt inte bas
  och väg inte ihop egna trender: räkna om effekten till en andel av a0 × ef0 och lägg den i
  delta, även när andelen blir stor (delta_a = 12 betyder +1 200 %).
- Undantag: reglerna om räckvidd och om delta under -1 ovan säger hur a0 sätts i de fallen, och
  en baslinje som anger 0 eller saknar värde följer REGLER nedan.
`;

// The contract says terr/cons/overlap in [0,1], and the evidens prompt lets
// Konsumtion_faktor be 1.2. Without this rule an approved 1.15 became 1.0 in
// 8 of 8 runs.
export const FACTORS = `
KLIMATFAKTORER (terr, cons, overlap):
- Anger evidenssteget Territoriell_faktor, Konsumtion_faktor och Overlap_faktor för drivaren,
  använd dem som de står. Konsumtion_faktor får vara större än 1 (t.ex. 1.15 när bränslets
  uppströmsled räknas ovanpå avgasutsläppen): sänk den inte till 1. Intervallet [0,1] och
  tumreglerna i enhetskontraktet gäller när analysen inte anger faktorerna.
`;

// Potential mode only (the follow-up block has its own lifetime rules): the
// manufacture of equipment is written off over its lifetime, and a renewal
// cycle is not a lifetime.
export const LIFETIME = `
UTRUSTNING SOM TILLVERKAS (lifetime):
- En drivare som räknar tillverkning eller byggande av utrustning som används i flera år
  (fordon, batterier, maskiner, laddpunkter, solceller) och som ökar utsläppen får
  "lifetime": {"min", "med", "max"}, utrustningens livslängd i år enligt analysen, KORTAST i
  min (en kortare livslängd ger varje år en större andel). Kalkylen skriver av tillverkningen
  jämnt över livslängden, så att varje år bär en årlig andel av den i stället för att hela
  hamnar det år den köps. Ange källan i "kallor"."lifetime"; saknar analysen livslängd, gör
  ett rimligt antagande och skriv det i "not".
- Livslängden är hur många år utrustningen används innan den skrotas, inte hur länge
  kommunen eller hushållet behåller den. En förnyelsecykel, en leasingtid eller en
  avskrivningstid i bokföringen är inte livslängden: en tjänstebil som byts efter tre år
  rullar vidare hos nästa ägare, så livslängden är bilens.
- Köps utrustningen löpande (bilar som byts varje år): en årlig drivare med det som köps per
  år som a0, som förut. Köps den en gång (laddpunkter som byggs ett visst år): "kind":
  "engång", "year" = året den köps, a0 = mängden, ef0 = kg CO2e per enhet och delta_a = 1
  när hela mängden tillkommer genom åtgärden, utan ramp.end_year. Lägg aldrig en
  engångsinvestering som en årlig drivare: då räknas den en gång per år.
- Ingen lifetime på en drivare som minskar utsläppen, eller på drift, el och bränsle.
`;

export const TAIL = `
REGLER:
- Använd talen från analysen. Saknas ett värde: gör ett tydligt rimligt antagande utifrån
  parameterbiblioteket/storleksordning — sätt ALDRIG a0 eller ef0 till 0.
- En drivare per utsläppsdrivare som åtgärden påverkar. Hoppa över opåverkade drivare.
- Inget annat än JSON-objektet i svaret.`;

export const SYSTEM_PROMPT = HEAD + FLOOR + BASE + FACTORS + LIFETIME + TAIL;
// The follow-up prompt has the factor rule but not the floor and base rules,
// which are not measured there (docs/DECISIONS.md 2026-11-08).
export const SYSTEM_PROMPT_UPPFOLJNING = HEAD + FACTORS + TAIL;

// json.loads, as a tree that keeps what json.dumps needs: whether a number
// was an int or a float, and a dict's keys once each in first-seen order.
// Python also reads NaN, Infinity and -Infinity, which JSON.parse refuses.
type Node =
	| { kind: "const"; value: null | boolean }
	| { kind: "number"; value: number; text: string }
	| { kind: "string"; value: string }
	| { kind: "array"; items: Node[] }
	| { kind: "object"; entries: Map<string, Node> };

class JsonDecodeError extends Error {
	override name = "JSONDecodeError";
}

const BLANK = new Set([" ", "\t", "\n", "\r"]);
const ESCAPES: Readonly<Record<string, string>> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
const HEX4 = /^[0-9a-fA-F]{4}$/;

function loads(s: string): Node {
	let i = 0;
	const blanks = () => {
		while (i < s.length && BLANK.has(s.charAt(i))) i++;
	};
	const fail = (): never => {
		throw new JsonDecodeError(`at ${i}`);
	};
	const string = (): string => {
		i++;
		let out = "";
		for (;;) {
			const c = s.charAt(i);
			if (i >= s.length || c < " ") fail();
			i++;
			if (c === '"') return out;
			if (c !== "\\") {
				out += c;
				continue;
			}
			const e = s.charAt(i);
			i++;
			if (e === "u") {
				const hex = s.slice(i, i + 4);
				if (!HEX4.test(hex)) fail();
				out += String.fromCharCode(Number.parseInt(hex, 16));
				i += 4;
			} else if (Object.hasOwn(ESCAPES, e)) out += ESCAPES[e];
			else fail();
		}
	};
	const value = (): Node => {
		const c = s.charAt(i);
		if (c === '"') return { kind: "string", value: string() };
		if (c === "{") {
			i++;
			const entries = new Map<string, Node>();
			blanks();
			if (s.charAt(i) === "}") {
				i++;
				return { kind: "object", entries };
			}
			for (;;) {
				if (s.charAt(i) !== '"') fail();
				const key = string();
				blanks();
				if (s.charAt(i) !== ":") fail();
				i++;
				blanks();
				entries.set(key, value());
				blanks();
				const next = s.charAt(i);
				i++;
				if (next === "}") return { kind: "object", entries };
				if (next !== ",") fail();
				blanks();
			}
		}
		if (c === "[") {
			i++;
			const items: Node[] = [];
			blanks();
			if (s.charAt(i) === "]") {
				i++;
				return { kind: "array", items };
			}
			for (;;) {
				items.push(value());
				blanks();
				const next = s.charAt(i);
				i++;
				if (next === "]") return { kind: "array", items };
				if (next !== ",") fail();
				blanks();
			}
		}
		for (const [word, node] of [
			["null", { kind: "const", value: null }],
			["true", { kind: "const", value: true }],
			["false", { kind: "const", value: false }],
			["NaN", { kind: "number", value: Number.NaN, text: "NaN" }],
			["Infinity", { kind: "number", value: Number.POSITIVE_INFINITY, text: "Infinity" }],
			["-Infinity", { kind: "number", value: Number.NEGATIVE_INFINITY, text: "-Infinity" }],
		] as const) {
			if (s.startsWith(word, i)) {
				i += word.length;
				return node;
			}
		}
		NUMBER.lastIndex = i;
		const m = NUMBER.exec(s);
		if (!m) return fail();
		i += m[0].length;
		if (m[1] === undefined && m[2] === undefined) {
			// An int: -0 is 0, and json.dumps writes it digit for digit.
			const text = m[0] === "-0" ? "0" : m[0];
			return { kind: "number", value: Number(text), text };
		}
		const x = Number(m[0]);
		return { kind: "number", value: x, text: Number.isFinite(x) ? floatRepr(x) : x > 0 ? "Infinity" : "-Infinity" };
	};
	blanks();
	const out = value();
	blanks();
	if (i !== s.length) fail();
	return out;
}

function toValue(node: Node): unknown {
	switch (node.kind) {
		case "array":
			return node.items.map(toValue);
		case "object": {
			const out: Record<string, unknown> = {};
			for (const [k, v] of node.entries) {
				Object.defineProperty(out, k, { value: toValue(v), enumerable: true, writable: true, configurable: true });
			}
			return out;
		}
		default:
			return node.value;
	}
}

// len(json.dumps(x)) with the defaults: ensure_ascii, ", " and ": ".
function stringLength(s: string): number {
	let n = 2;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c === 0x22 || c === 0x5c || c === 0x08 || c === 0x0c || c === 0x0a || c === 0x0d || c === 0x09) n += 2;
		else if (c >= 0x20 && c <= 0x7e) n += 1;
		else n += 6;
	}
	return n;
}

function dumpedLength(node: Node): number {
	switch (node.kind) {
		case "const":
			return node.value === null ? 4 : node.value ? 4 : 5;
		case "number":
			return node.text.length;
		case "string":
			return stringLength(node.value);
		case "array":
			return 2 + node.items.reduce((n, item) => n + dumpedLength(item), 0) + 2 * Math.max(0, node.items.length - 1);
		case "object": {
			let n = 2 + 2 * Math.max(0, node.entries.size - 1);
			for (const [k, v] of node.entries) n += stringLength(k) + 2 + dumpedLength(v);
			return n;
		}
	}
}

function isDict(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Python's truth value of a JSON value.
function truthy(v: unknown): boolean {
	if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
	if (Array.isArray(v)) return v.length > 0;
	if (typeof v === "object") return Object.keys(v).length > 0;
	return true;
}

/** Best-effort cleanup of near-JSON: strip // and /* *\/ comments and
 * trailing commas, outside string literals only. Three regexes over the
 * whole text once ate every "https://..." source URL from the colon onward. */
export function clean(s: string): string {
	const n = s.length;
	// Index of the next char that is neither whitespace nor a comment.
	const pastWsAndComments = (from: number): number => {
		let j = from;
		while (j < n) {
			if (" \t\r\n".includes(s.charAt(j))) j++;
			else if (s.startsWith("//", j)) {
				const nl = s.indexOf("\n", j);
				j = nl < 0 ? n : nl;
			} else if (s.startsWith("/*", j)) {
				const end = s.indexOf("*/", j + 2);
				j = end < 0 ? n : end + 2;
			} else break;
		}
		return j;
	};
	let out = "";
	let i = 0;
	let inStr = false;
	let esc = false;
	while (i < n) {
		const ch = s.charAt(i);
		if (inStr) {
			out += ch;
			if (esc) esc = false;
			else if (ch === "\\") esc = true;
			else if (ch === '"') inStr = false;
			i++;
			continue;
		}
		if (ch === '"') {
			inStr = true;
			out += ch;
			i++;
		} else if (s.startsWith("//", i)) {
			const nl = s.indexOf("\n", i);
			i = nl < 0 ? n : nl;
		} else if (s.startsWith("/*", i)) {
			const end = s.indexOf("*/", i + 2);
			i = end < 0 ? n : end + 2;
		} else if (ch === ",") {
			// Trailing if the next real token closes the container. Comments in
			// between are stripped on their own turn through the loop.
			const j = pastWsAndComments(i + 1);
			if (!(j < n && "}]".includes(s.charAt(j)))) out += ch;
			i++;
		} else {
			out += ch;
			i++;
		}
	}
	return out;
}

/** Every brace-balanced {...} substring. String state is tracked only inside
 * an object: outside one, a quote is prose and must not hide the JSON that
 * follows. A stray '}' in prose is ignored instead of driving depth negative. */
export function balancedObjects(text: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let start = 0;
	let inStr = false;
	let esc = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text.charAt(i);
		if (inStr) {
			if (esc) esc = false;
			else if (ch === "\\") esc = true;
			else if (ch === '"') inStr = false;
			continue;
		}
		if (ch === '"' && depth > 0) inStr = true;
		else if (ch === "{") {
			if (depth === 0) start = i;
			depth++;
		} else if (ch === "}" && depth > 0) {
			depth--;
			if (depth === 0) out.push(text.slice(start, i + 1));
		}
	}
	return out;
}

/** The calc-model JSON from the model's reply, tolerant of fences,
 * surrounding prose, comments and trailing commas. Prefers the object that
 * looks like the model (has 'drivers'), else the largest. */
export function parseJson(text: string): Record<string, unknown> | null {
	const candidates: { value: Record<string, unknown>; node: Node }[] = [];
	for (const chunk of balancedObjects(strip(text.replace(/```(?:json)?/g, "")))) {
		for (const attempt of [chunk, clean(chunk)]) {
			let node: Node;
			try {
				node = loads(attempt);
			} catch {
				continue;
			}
			const value = toValue(node);
			if (isDict(value)) {
				candidates.push({ value, node });
				break;
			}
		}
	}
	for (const c of candidates) if (truthy(Object.hasOwn(c.value, "drivers") ? c.value.drivers : null)) return c.value;
	let best: (typeof candidates)[number] | null = null;
	let bestLength = -1;
	for (const c of candidates) {
		const n = dumpedLength(c.node);
		if (n > bestLength) {
			best = c;
			bestLength = n;
		}
	}
	return best ? best.value : null;
}

// The history ends with the pipeline's bridge turn, which asks for the prose
// kalkyl, and a model sometimes obeyed that last turn over the system prompt.
// Do not tell it to skip calculating: a draft that did broke the unit contract
// in 4 of 7 replies, a silent 1000x headline.
export const EXTRACT_TURN =
	"Extrahera nu den numeriska modellen. Själva svaret ska vara ENBART " +
	"JSON-objektet enligt systemprompten, utan tabeller eller prosa. Följ " +
	"enhetskontraktet noga: ef0 i kg CO2e per EN aktivitetsenhet. Kan en " +
	"metodregel i analysen inte uttryckas i schemat, välj närmaste värde som " +
	"går att uttrycka.";

/** The history with the extraction request as the final user turn. */
export function extractionMessages(conversationHistory: readonly Turn[]): Turn[] {
	const messages = conversationHistory.map((m) => ({ ...m }));
	const last = messages[messages.length - 1];
	if (last && last.role === "user") last.content = `${last.content}\n\n${EXTRACT_TURN}`;
	else messages.push({ role: "user", content: EXTRACT_TURN });
	return messages;
}

/** Extract the structured calc model, or null on failure. 12000 output
 * tokens plus high effort's headroom: the JSON itself is ~1.5k tokens, the
 * rest is reasoning, and a clipped extraction falls back to the slow LLM
 * kalkyl. */
export async function runKalkylExtract(
	model: Model,
	kommun: Kommun,
	conversationHistory: readonly Turn[],
	mode: Mode = POTENTIAL,
): Promise<Record<string, unknown> | null> {
	const base = mode === UPPFOLJNING ? SYSTEM_PROMPT_UPPFOLJNING : SYSTEM_PROMPT;
	const system = forMode(`${render(kommun, base)}\n\n${kommundataBlock(kommun)}`, "kalkyl_extract", mode);
	const data = parseJson(await complete(model, "kalkyl_extract", system, extractionMessages(conversationHistory), 12000, mode));
	if (data === null || !truthy(Object.hasOwn(data, "drivers") ? data.drivers : null)) return null;
	return data;
}
