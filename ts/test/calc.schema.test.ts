// The classmethods of calc/schema.py (CalcModel.from_dict, Driver.from_dict,
// Triple.of, Kalla.of), which record_calls.py cannot record: every call the
// Python suite made to them, with the answer. Re-record after a change to
// schema.py, from next/:
//   PYTHONPATH=../ts/parity .venv/bin/python -m pytest -q -p record_schema_classmethods

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { calcModelFromDict, driverFromDict, kallaOf, tripleOf } from "../src/calc/schema.ts";

type Case = { args: unknown[]; result?: unknown; raises?: string; message?: string };

function revive(_key: string, v: unknown): unknown {
	if (v && typeof v === "object" && "$float" in v) return Number.parseFloat(String(v.$float).replace("inf", "Infinity"));
	return v;
}

const cases: Record<string, Case[]> = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/calc.schema.json"), "utf8"), revive);
const port: Record<string, (...a: unknown[]) => unknown> = {
	calcModelFromDict: (d, mode) => calcModelFromDict(d, mode),
	driverFromDict: (d) => driverFromDict(d),
	tripleOf: (v) => tripleOf(v),
	kallaOf: (v) => kallaOf(v),
};

describe("calc.schema classmethods", () => {
	for (const [name, list] of Object.entries(cases)) {
		const fn = port[name];
		test.each(list.map((c, i) => [i, c] as const))(`${name} #%i`, (_i, c) => {
			if (fn === undefined) throw new Error(`no port of ${name}`);
			const call = () => fn(...c.args);
			if (c.raises) {
				let message: string | null = null;
				try {
					call();
				} catch (e) {
					message = e instanceof Error ? e.message : String(e);
				}
				expect(message).toBe(c.message ?? "");
			} else expect(call()).toEqual(c.result);
		});
	}
});
