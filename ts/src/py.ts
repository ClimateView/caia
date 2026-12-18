// What Python does that JavaScript does differently, written once. The port
// answers exactly as the Python does, so a regex or a string method copied
// across uses these wherever the two languages disagree.

// Python's \s on str: JavaScript's \s plus U+001C–U+001F and U+0085, without
// U+FEFF. Used inside a character class: `[${S}]`.
export const S =
	"\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

const SPACE_RUN = new RegExp(`[${S}]+`, "u");
const LEADING = new RegExp(`^[${S}]+`, "u");
const TRAILING = new RegExp(`[${S}]+$`, "u");

/** str.strip() */
export function strip(s: string): string {
	return s.replace(LEADING, "").replace(TRAILING, "");
}

/** str.split() with no separator: runs of whitespace, no empty words. */
export function words(s: string): string[] {
	return s.split(SPACE_RUN).filter((w) => w !== "");
}

/** re.split(pattern, s, maxsplit=1) for a pattern without groups that never
 * matches the empty string. */
export function splitOnce(pattern: RegExp, s: string): string[] {
	const m = new RegExp(pattern.source, pattern.flags.replace("g", "")).exec(s);
	return m ? [s.slice(0, m.index), s.slice(m.index + m[0].length)] : [s];
}

// The zero of every run of ten decimal digits in Unicode 15.0, the version
// Python 3.12 reads \d and float() with.
const ZEROS = [
	0x30, 0x660, 0x6f0, 0x7c0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66,
	0xce6, 0xd66, 0xde6, 0xe50, 0xed0, 0xf20, 0x1040, 0x1090, 0x17e0, 0x1810,
	0x1946, 0x19d0, 0x1a80, 0x1a90, 0x1b50, 0x1bb0, 0x1c40, 0x1c50, 0xa620, 0xa8d0,
	0xa900, 0xa9d0, 0xa9f0, 0xaa50, 0xabf0, 0xff10, 0x104a0, 0x10d30, 0x11066,
	0x110f0, 0x11136, 0x111d0, 0x112f0, 0x11450, 0x114d0, 0x11650, 0x116c0,
	0x11730, 0x118e0, 0x11950, 0x11c50, 0x11d50, 0x11da0, 0x11f50, 0x16a60,
	0x16ac0, 0x16b50, 0x1d7ce, 0x1d7d8, 0x1d7e2, 0x1d7ec, 0x1d7f6, 0x1e140,
	0x1e2f0, 0x1e4f0, 0x1e950, 0x1fbf0,
];

/** Python's \d, every Unicode decimal digit. Used inside a character class. */
export const D = "\\p{Nd}";

/** float() of a string of decimal digits in any script and an optional
 * point, as the regexes here capture them. */
export function decimal(s: string): number {
	let ascii = "";
	for (const ch of s) {
		const cp = ch.codePointAt(0) ?? 0;
		if (ch === "." || (cp >= 0x30 && cp <= 0x39)) {
			ascii += ch;
			continue;
		}
		const zero = ZEROS.filter((z) => z <= cp).pop();
		if (zero === undefined || cp - zero > 9) throw new Error(`not a digit: ${ch}`);
		ascii += String(cp - zero);
	}
	return Number(ascii);
}

const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

/** repr() of a str. */
export function repr(s: string): string {
	const q = s.includes("'") && !s.includes('"') ? '"' : "'";
	let out = q;
	for (const ch of s) {
		const cp = ch.codePointAt(0) ?? 0;
		if (ch === "\\" || ch === q) out += `\\${ch}`;
		else if (ch === "\t") out += "\\t";
		else if (ch === "\n") out += "\\n";
		else if (ch === "\r") out += "\\r";
		else if (ch !== " " && UNPRINTABLE.test(ch)) {
			const hex = cp.toString(16);
			if (cp < 0x100) out += `\\x${hex.padStart(2, "0")}`;
			else if (cp < 0x10000) out += `\\u${hex.padStart(4, "0")}`;
			else out += `\\U${hex.padStart(8, "0")}`;
		} else out += ch;
	}
	return out + q;
}
