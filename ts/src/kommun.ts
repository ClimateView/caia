// Port of next/src/caia/kommun.py. The municipality profile: everything that
// makes an analysis Karlstad's, or another kommun's. The Python reads a folder
// on disk; the port does no I/O, so the bundled folders travel inside it as
// data (kommuner/bundled.ts, written by ts/scripts/bundle-kommuner.ts), and
// whoever runs a step passes the profile in. There is no active profile.

import { BUNDLED } from "./kommuner/bundled.ts";
import { repr, strip } from "./py.ts";

/** One bundled profile folder, as data. */
export type BundledProfile = {
	toml: Record<string, unknown>;
	parameters_library: string | null;
	potter: Record<string, unknown> | null;
	data: Record<string, string>;
};

// Placeholders in the agent prompts. A token that survives rendering is
// refused before it reaches a model.
const TOKENS = {
	"@@KOMMUN@@": "namn",
	"@@ORT@@": "ort",
	"@@PLAN@@": "plan",
	"@@LOKAL_KONTEXT@@": "lokal_kontext",
} as const;
export const UNRENDERED = /@@[A-Z_]+@@/;

const REQUIRED = ["namn", "ort", "lan", "plan", "lokal_kontext"] as const;
const SLUG = /^[a-z0-9][a-z0-9_-]*$/;

export class KommunProfilError extends Error {
	override name = "KommunProfilError";
}

export type Kommun = {
	readonly slug: string;
	readonly namn: string;
	readonly ort: string;
	readonly lan: string;
	readonly plan: string;
	readonly lokal_kontext: string;
	/** parameters_library.md */
	readonly parametersLibrary: string;
	/** potter.toml, parsed, or null when the profile has none. */
	readonly potter: Record<string, unknown> | null;
	/** The files in data/, by name. */
	readonly data: Readonly<Record<string, string>>;
};

/** Fill the @@...@@ placeholders in an agent prompt. */
export function render(kommun: Kommun, template: string): string {
	let out = template;
	for (const [token, field] of Object.entries(TOKENS)) out = out.replaceAll(token, () => kommun[field]);
	const left = UNRENDERED.exec(out);
	if (left) throw new KommunProfilError(`okänd platshållare ${left[0]} i en prompt`);
	return out;
}

/** What a page may know about the profile. */
export function publicProfile(kommun: Kommun): { slug: string; namn: string; ort: string; plan: string } {
	return { slug: kommun.slug, namn: kommun.namn, ort: kommun.ort, plan: kommun.plan };
}

/** Validate one profile, as kommun.load does with a folder. */
export function load(slug: string, profile: BundledProfile): Kommun {
	const raw = profile.toml;
	const where = `kommuner/${slug}/kommun.toml`;
	const missing = REQUIRED.filter((k) => !strip(String(raw[k] ?? "")));
	if (missing.length) throw new KommunProfilError(`${where} saknar ${missing.join(", ")}`);
	const wrongType = REQUIRED.filter((k) => typeof raw[k] !== "string");
	if (wrongType.length) throw new KommunProfilError(`${where}: ${wrongType.join(", ")} ska vara text`);
	if (profile.parameters_library === null) {
		throw new KommunProfilError(`kommuner/${slug}/parameters_library.md saknas`);
	}
	const text = (k: (typeof REQUIRED)[number]) => strip(raw[k] as string);
	return {
		slug: String(raw.slug || slug),
		namn: text("namn"),
		ort: text("ort"),
		lan: text("lan"),
		plan: text("plan"),
		lokal_kontext: text("lokal_kontext"),
		parametersLibrary: profile.parameters_library,
		potter: profile.potter,
		data: profile.data,
	};
}

export const BUNDLED_SLUGS: readonly string[] = Object.keys(BUNDLED).sort();

/** A profile shipped with CAIA. */
export function bundled(slug: string): Kommun {
	if (!SLUG.test(slug || "")) {
		throw new KommunProfilError(
			`CAIA_KOMMUN=${repr(slug)} är inget giltigt profilnamn (små bokstäver, siffror, - och _)`,
		);
	}
	const profile = Object.hasOwn(BUNDLED, slug) ? BUNDLED[slug] : undefined;
	if (!profile) {
		throw new KommunProfilError(`Kommunprofilen ${repr(slug)} finns inte (finns: ${BUNDLED_SLUGS.join(", ")})`);
	}
	return load(slug, profile);
}
