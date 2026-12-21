// Every call the Python test suite made to a function the port copies, made
// again here: the port must give the same answer, or fail with the same
// message. ts/parity/record_calls.py records the cases.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bundled } from "../src/kommun.ts";

type Case = { args: unknown[]; result?: unknown; raises?: string; message?: string };

const CASES = join(import.meta.dir, "../parity/cases");

// {"$kommun": slug} stands where the port takes the profile the Python read
// from its active one (record_calls.py, with_kommun).
function revive(_key: string, v: unknown): unknown {
	if (v && typeof v === "object" && "$kommun" in v) return bundled(String((v as { $kommun: string }).$kommun));
	if (v && typeof v === "object" && "$float" in v) return Number.parseFloat(String((v as { $float: string }).$float).replace("inf", "Infinity"));
	return v;
}

// A private Python name (_norm) is exported without its underscore (norm).
const camel = (name: string) => name.replace(/^_+/, "").replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

for (const file of readdirSync(CASES).filter((f) => f.endsWith(".json")).sort()) {
	const module = file.replace(/\.json$/, "");
	const functions: Record<string, Case[]> = JSON.parse(readFileSync(join(CASES, file), "utf8"), revive);
	const port: Record<string, unknown> = await import(`../src/${module.replaceAll(".", "/")}.ts`);
	describe(module, () => {
		for (const [name, cases] of Object.entries(functions)) {
			const fn = port[camel(name)];
			test.each(cases.map((c, i) => [i, c] as const))(`${name} #%i`, (_i, c) => {
				expect(typeof fn).toBe("function");
				const call = () => (fn as (...a: unknown[]) => unknown)(...c.args);
				if (c.raises) {
					expect(call).toThrow();
					try {
						call();
					} catch (e) {
						expect((e as Error).message).toBe(c.message ?? "");
					}
				} else {
					expect(call()).toEqual(c.result);
				}
			});
		}
	});
}
