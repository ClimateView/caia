// Port of next/src/caia/pipeline.py. The order of the analysis steps and the
// line that hands one to the next: between two steps the driver adds a user
// turn saying the previous one is approved, and the next agent reads it.

export const STEPS = ["intake", "emap", "baslinje", "evidens", "kalkyl", "qa", "rapport"] as const;
export type Step = (typeof STEPS)[number];

// Keyed by the step that just finished.
export const BRIDGE: Readonly<Record<Exclude<Step, "rapport">, string>> = {
	intake: "Profilen är godkänd. Fortsätt med EMAP-analysen.",
	emap: "EMAP-analysen är godkänd. Fortsätt med baslinje och BAU.",
	baslinje: "Baslinjen är godkänd. Fortsätt med evidens och antaganden.",
	evidens: "Antagandena är godkända. Fortsätt med kalkyl och tidsprofil.",
	kalkyl: "Kalkylen är klar. Fortsätt med QA-granskning.",
	qa: "QA är klar. Skriv slutrapporten (åtgärdskort).",
};

// JavaScript's \s, as the Python spells it out to match the page's script.
const TRAILING_BLANKS = /[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$/u;

/** The report with *Talens ursprung* last, after the technical appendix. A
 * report without a section (an old run) is returned as it is. */
export function withKallmarkering(reportMd: string | null, kallmarkeringMd: string | null): string | null {
	if (!kallmarkeringMd) return reportMd;
	return `${(reportMd || "").replace(TRAILING_BLANKS, "")}\n\n${kallmarkeringMd}\n`;
}
