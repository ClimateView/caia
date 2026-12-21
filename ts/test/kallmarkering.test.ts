// The kalkyl step on next/tests/fixtures' approved history, end to end: the
// extraction's reply (prose and a fence around next/tests/fixtures/
// kalkyl_extract.json, and six changes to it) read by runKalkylExtract, the
// model built from it, and the källmarkering and its section, for both bundled
// profiles, both modes and three histories (all four steps approved, no
// approved baseline, none). Also godkant's mixed recipes, which the suite never
// reaches. Expected values in fixtures/kallmarkering.json were written by
// running the Python (next/src/caia/agents/kalkyl_extract.py,
// kallmarkering.py and godkant.py) the same way.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Turn } from "../src/api_client.ts";
import { runKalkylExtract } from "../src/agents/kalkyl_extract.ts";
import { calcModelFromDict } from "../src/calc/schema.ts";
import { blocks, mixed, params } from "../src/godkant.ts";
import { kallmarkering } from "../src/kallmarkering.ts";
import { bundled } from "../src/kommun.ts";
import type { Mode } from "../src/mode.ts";
import { BRIDGE } from "../src/pipeline.ts";

type Case = {
	slug: string;
	mode: Mode;
	variant: string;
	history: "full" | "utan_baslinje" | "none";
	kallmarkering: Record<string, unknown>[];
	md: string;
};
type Fixture = {
	reply_head: string;
	history_texts: Record<"intake" | "emap" | "baslinje" | "evidens", string>;
	extracted: Record<string, Record<string, unknown>>;
	cases: Case[];
	mixed: { texts: string[]; cases: [number, number, number[], boolean][] };
};

const PY: Fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/kallmarkering.json"), "utf8"));

function history(steps: readonly (keyof Fixture["history_texts"])[]): Turn[] {
	const h: Turn[] = [
		{ role: "user", content: "Krav på laddbara tjänstebilar och laddinfrastruktur vid kommunala arbetsplatser." },
	];
	for (const step of steps) {
		h.push({ role: "assistant", content: PY.history_texts[step] }, { role: "user", content: BRIDGE[step] });
	}
	return h;
}

const HISTORIES: Record<Case["history"], Turn[] | null> = {
	full: history(["intake", "emap", "baslinje", "evidens"]),
	utan_baslinje: history(["intake", "emap", "evidens"]),
	none: null,
};

async function extracted(variant: string, mode: Mode, slug: string): Promise<Record<string, unknown> | null> {
	const data = PY.extracted[variant];
	const reply = `${PY.reply_head}${JSON.stringify(data, null, 1)}\n\`\`\`\nKlart.`;
	return runKalkylExtract(async () => ({ text: reply, stopReason: "end_turn" }), bundled(slug), HISTORIES.full ?? [], mode);
}

describe("the kalkyl step on the fixture history", () => {
	test.each(PY.cases.map((c) => [`${c.slug} ${c.mode} ${c.variant} ${c.history}`, c] as const))("%s", async (_name, c) => {
		const data = await extracted(c.variant, c.mode, c.slug);
		expect(data).toEqual(PY.extracted[c.variant] ?? null);
		const [kallor, md] = kallmarkering(bundled(c.slug), calcModelFromDict(data, c.mode), HISTORIES[c.history]);
		expect(kallor).toEqual(c.kallmarkering);
		expect(md).toBe(c.md);
	});
});

describe("godkant.mixed", () => {
	const ps = PY.mixed.texts.map((text) => params(blocks(text)));
	test.each(PY.mixed.cases.map((c, i) => [i, c] as const))("#%i", (_i, [text, x, levels, result]) => {
		expect(mixed(x, ps[text] ?? [], levels)).toBe(result);
	});
});
