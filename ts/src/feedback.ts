// Port of next/src/caia/feedback.py. A comment written in the chat at a gate,
// and the step's answer to it.
//
// At the EMAP and baslinje gates the user can write in the chat instead of
// approving, and the step runs again with the comment as the last turn. The
// comment goes to the model inside a frame that asks for two parts: a short
// reply to the person, and the whole updated version. The reply goes to the
// chat, the version to the panel and the history. Only the model call sees
// the frame; the history keeps what the user wrote.

import { pyLen, strip } from "./py.ts";

/** The steps whose gate re-run is one model call whose answer is the panel. */
export const FRAMED_STEPS = ["emap", "baslinje"] as const;

export const REPLY_OPEN = "[[SVAR]]";
export const REPLY_CLOSE = "[[/SVAR]]";

export const FRAME =
	"Användaren har läst din senaste version och skrivit det här i chatten:\n\n" +
	"<<<\n{text}\n>>>\n\n" +
	"Svara i två delar, i den här ordningen.\n\n" +
	`1. Ett kort svar till användaren mellan raderna ${REPLY_OPEN} och ${REPLY_CLOSE}. ` +
	"Är det en fråga: svara på den. En fråga är ingen begäran om ändring, så ändra " +
	"bara om du vid närmare eftertanke ser att något faktiskt var fel, och säg då " +
	"varför. Är det en rättelse eller ett önskemål: säg vad " +
	"du ändrade och varför, eller varför du inte ändrade något. Högst fem meningar, " +
	"vanlig svenska, inga rubriker.\n\n" +
	`2. Efter raden ${REPLY_CLOSE}: hela den uppdaterade versionen av ditt ` +
	"resultat, i samma format och med samma rubriker som förra gången, med " +
	"eventuella ändringar inarbetade. Skriv hela versionen även om ingenting " +
	"ändrades. Skriv aldrig bara ändringarna, och nämn inte användarens kommentar " +
	"i versionen: nästa steg läser den som analysen.";

const REPLY = /\[\[SVAR\]\]([\s\S]*?)\[\[\/SVAR\]\]/;
const STRAY_MARK = /\[\[SVAR\]\]|\[\[\/SVAR\]\]/g;

export type Turn = { role: string; content: string };

/** The history as the model sees it on a gate re-run: the last turn, the
 * user's comment, put inside FRAME. A history that does not end in a user
 * turn is returned as it is; there is no comment to frame. */
export function frameHistory<T extends Turn>(history: T[]): (T | Turn)[] {
	const last = history[history.length - 1];
	if (!last || last.role !== "user") return history;
	return [...history.slice(0, -1), { role: "user", content: FRAME.split("{text}").join(last.content) }];
}

// A version is the whole analysis again, so it cannot be a small fraction of
// the one it replaces. A quarter leaves room for a correction that removes
// half of the analysis; a plain answer to a question is well under one percent.
export const MIN_VERSION_SHARE = 0.25;

/** [reply, version] from a framed answer.
 *
 * The version is what follows the reply block; text before it is a preamble
 * and is dropped. A model that put the block last has its version before it,
 * and that is used. An opened block that is never closed ends at its first
 * blank line.
 *
 * With `previous` (the version on screen) a "version" much shorter than it is
 * not one: an answer without the block is then a reply, and a stray line
 * after the block is dropped. The page keeps the version on screen when the
 * returned version is empty. */
export function splitReply(output: string, previous: string | null = null): [string, string] {
	const [reply, version] = split(output);
	if (previous && pyLen(version) < MIN_VERSION_SHARE * pyLen(strip(previous))) return [reply || version, ""];
	return [reply, version];
}

export function split(output: string): [string, string] {
	const m = REPLY.exec(output);
	if (m) {
		const after = strip(output.slice(m.index + m[0].length).replace(STRAY_MARK, ""));
		const before = strip(output.slice(0, m.index).replace(STRAY_MARK, ""));
		return [strip(m[1] ?? ""), after || before];
	}
	const i = output.indexOf(REPLY_OPEN);
	if (i >= 0) {
		const rest = strip(output.slice(i + REPLY_OPEN.length));
		const cut = rest.indexOf("\n\n");
		const reply = cut < 0 ? rest : rest.slice(0, cut);
		const version = cut < 0 ? "" : rest.slice(cut + 2);
		return [strip(reply), strip(version.replace(STRAY_MARK, ""))];
	}
	return ["", strip(output.replace(STRAY_MARK, ""))];
}

/** The version the comment is about: the assistant turn before it. */
export function previousVersion(history: Turn[]): string | null {
	const turn = history[history.length - 2];
	return turn && turn.role === "assistant" ? turn.content : null;
}
