// Port of next/src/caia/mode.py. The two kinds of analysis CAIA runs:
// "potential" (förväntad potential), what a planned measure can achieve, and
// "uppfoljning", what a measure that has been carried out actually caused.
// Potential is the default. The mode travels with every request.

import { repr, strip } from "./py.ts";

export const POTENTIAL = "potential";
export const UPPFOLJNING = "uppfoljning";
export const MODES = [POTENTIAL, UPPFOLJNING] as const;
export type Mode = (typeof MODES)[number];

const ALIAS: Readonly<Record<string, Mode>> = {
	potential: POTENTIAL,
	"förväntad potential": POTENTIAL,
	forvantad: POTENTIAL,
	uppfoljning: UPPFOLJNING,
	uppföljning: UPPFOLJNING,
	followup: UPPFOLJNING,
};

/** The mode a request names. Missing means potential; an unknown name
 * throws, so a typo never runs a follow-up as a potential analysis. */
export function modeOf(v: unknown): Mode {
	if (v === null || v === undefined || (typeof v === "string" && !strip(v))) return POTENTIAL;
	if (typeof v !== "string") throw new Error("mode ska vara text.");
	const key = strip(v).toLowerCase();
	const mode = Object.hasOwn(ALIAS, key) ? ALIAS[key] : undefined;
	if (mode === undefined) {
		throw new Error(`Okänt analysläge ${repr(v)}; ska vara ${repr(POTENTIAL)} eller ${repr(UPPFOLJNING)}.`);
	}
	return mode;
}
