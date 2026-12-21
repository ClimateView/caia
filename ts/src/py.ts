// What Python does that JavaScript does differently, written once. The port
// answers exactly as the Python does, so a regex or a string method copied
// across uses these wherever the two languages disagree.

// Python's \s on str: JavaScript's \s plus U+001C–U+001F and U+0085, without
// U+FEFF. Used inside a character class: `[${S}]`.
export const S =
	"\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

const SPACE_RUN = new RegExp(`[${S}]+`, "u");
const LEADING = new RegExp(`^[${S}]+`, "u");

/** str.strip(). The end is trimmed by rstrip's single pass: a trailing-run
 * regex retries from every blank and took seconds on a long run of blanks. */
export function strip(s: string): string {
	return rstrip(s.replace(LEADING, ""));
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

const SPACE = new RegExp(`^[${S}]$`, "u");

/** str.rstrip(), in one pass: `[\s]+$` would retry from every blank. */
export function rstrip(s: string): string {
	let end = s.length;
	while (end > 0 && SPACE.test(s.charAt(end - 1))) end--;
	return s.slice(0, end);
}

export class ValueError extends Error {
	override name = "ValueError";
}
export class OverflowError extends Error {
	override name = "OverflowError";
}

/** type(v).__name__ of a JSON value. JSON keeps no difference between 1 and
 * 1.0, so a whole number reads as an int. */
export function typeName(v: unknown): string {
	if (v === null || v === undefined) return "NoneType";
	if (typeof v === "boolean") return "bool";
	if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
	if (typeof v === "string") return "str";
	if (Array.isArray(v)) return "list";
	return "dict";
}

const BITS = new DataView(new ArrayBuffer(8));

/** f"{x:.{places}f}": the float's exact value rounded half to even, as
 * Python does; toFixed rounds an exact half away from zero. */
export function fixed(x: number, places: number): string {
	if (Number.isNaN(x)) return "nan";
	if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
	BITS.setFloat64(0, x);
	const hi = BITS.getUint32(0);
	const biased = (hi >>> 20) & 0x7ff;
	let m = (BigInt(hi & 0xfffff) << 32n) | BigInt(BITS.getUint32(4));
	if (biased !== 0) m |= 1n << 52n;
	const e = (biased === 0 ? 1 : biased) - 1075;
	const scaled = m * 10n ** BigInt(places);
	let q: bigint;
	if (e >= 0) q = scaled << BigInt(e);
	else {
		const den = 1n << BigInt(-e);
		q = scaled / den;
		const twice = (scaled % den) * 2n;
		if (twice > den || (twice === den && q % 2n === 1n)) q += 1n;
	}
	const digits = q.toString().padStart(places + 1, "0");
	const whole = digits.slice(0, digits.length - places);
	const text = places > 0 ? `${whole}.${digits.slice(digits.length - places)}` : whole;
	return hi >>> 31 ? `-${text}` : text;
}

/** The "," option of a format: thousands separated by commas. */
export function grouped(text: string): string {
	const m = /^(-?)(\d+)(.*)$/.exec(text);
	if (!m) return text;
	return `${m[1]}${(m[2] ?? "").replace(/\B(?=(\d{3})+$)/g, ",")}${m[3]}`;
}

/** round(x, places) of a float; round(x) without places, an int. */
export function pyRound(x: number, places?: number): number {
	if (places === undefined) {
		if (Number.isNaN(x)) throw new ValueError("cannot convert float NaN to integer");
		if (!Number.isFinite(x)) throw new OverflowError("cannot convert float infinity to integer");
		return Number(fixed(x, 0)) + 0;
	}
	if (!Number.isFinite(x)) return x;
	return Number(fixed(x, places));
}

/** f"{round(x):,}": a whole number with comma thousands, never "-0". */
export function intText(x: number): string {
	return grouped(fixed(pyRound(x), 0));
}

/** repr() and str() of a float: '1.0', '1e+16', '1e-05', 'inf'. */
export function floatRepr(x: number): string {
	if (Number.isNaN(x)) return "nan";
	if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
	if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
	const [mant = "", exp10 = "0"] = x.toExponential().split("e");
	const exp = Number(exp10);
	const digits = mant.replace("-", "").replace(".", "");
	const sign = x < 0 ? "-" : "";
	if (exp < -4 || exp >= 16) {
		const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
		return `${sign}${m}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
	}
	if (exp < 0) return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
	if (digits.length <= exp + 1) return `${sign}${digits}${"0".repeat(exp + 1 - digits.length)}.0`;
	return `${sign}${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
}

/** repr() of a JSON value. A whole number reads as an int (see typeName). */
export function pyRepr(v: unknown): string {
	if (v === null || v === undefined) return "None";
	if (typeof v === "boolean") return v ? "True" : "False";
	if (typeof v === "number") return Number.isInteger(v) && Math.abs(v) < 1e16 ? String(v) : floatRepr(v);
	if (typeof v === "string") return repr(v);
	if (Array.isArray(v)) return `[${v.map(pyRepr).join(", ")}]`;
	if (typeof v === "object") return `{${Object.entries(v).map(([k, x]) => `${repr(k)}: ${pyRepr(x)}`).join(", ")}}`;
	return String(v);
}

/** str() of a JSON value. */
export function pyStr(v: unknown): string {
	return typeof v === "string" ? v : pyRepr(v);
}

const INT_TEXT = new RegExp(`^[${S}]*([+-]?)([${D}](?:_?[${D}])*)[${S}]*$`, "u");

/** int() of a JSON value. */
export function pyInt(v: unknown): number {
	if (typeof v === "boolean") return v ? 1 : 0;
	if (typeof v === "number") {
		if (Number.isNaN(v)) throw new ValueError("cannot convert float NaN to integer");
		if (!Number.isFinite(v)) throw new OverflowError("cannot convert float infinity to integer");
		return Math.trunc(v) + 0;
	}
	if (typeof v === "string") {
		const m = INT_TEXT.exec(v);
		if (!m) throw new ValueError(`invalid literal for int() with base 10: ${repr(v)}`);
		const n = decimal((m[2] ?? "").replaceAll("_", ""));
		return (m[1] === "-" ? -n : n) + 0;
	}
	throw new TypeError(`int() argument must be a string, a bytes-like object or a real number, not '${typeName(v)}'`);
}

const DIGITS = `[${D}](?:_?[${D}])*`;
const FLOAT_TEXT = new RegExp(
	`^[${S}]*([+-]?)(?:(${DIGITS}(?:\\.(?:${DIGITS})?)?|\\.${DIGITS})(?:[eE]([+-]?${DIGITS}))?|(inf(?:inity)?|nan))[${S}]*$`,
	"iu",
);

/** float() of a JSON value. */
export function pyFloat(v: unknown): number {
	if (typeof v === "boolean") return v ? 1 : 0;
	if (typeof v === "number") return v;
	if (typeof v === "string") {
		const m = FLOAT_TEXT.exec(v);
		if (!m) throw new ValueError(`could not convert string to float: ${repr(v)}`);
		const sign = m[1] === "-" ? -1 : 1;
		if (m[4]) return sign * (m[4].toLowerCase() === "nan" ? Number.NaN : Number.POSITIVE_INFINITY);
		const [whole = "", frac = ""] = (m[2] ?? "").replaceAll("_", "").split(".");
		const exp = m[3] ? `e${m[3].startsWith("-") ? "-" : ""}${decimal(m[3].replace(/^[+-]/, "").replaceAll("_", ""))}` : "";
		return sign * Number(`${whole ? decimal(whole) : "0"}${frac ? `.${[...frac].map((c) => decimal(c)).join("")}` : ""}${exp}`);
	}
	throw new TypeError(`float() argument must be a string or a real number, not '${typeName(v)}'`);
}

/** sum() of floats, which since Python 3.12 carries the rounding error of
 * each addition along (Neumaier) and adds it at the end. */
export function pySum(xs: Iterable<number>): number {
	let total = 0;
	let carry = 0;
	let first = true;
	for (const x of xs) {
		if (first) {
			total = 0 + x;
			first = false;
			continue;
		}
		const t = total + x;
		carry += Math.abs(total) >= Math.abs(x) ? total - t + x : x - t + total;
		total = t;
	}
	return carry !== 0 && Number.isFinite(carry) ? total + carry : total;
}

function split(a: number): [number, number] {
	const t = 134217729 * a;
	const hi = t - (t - a);
	return [hi, a - hi];
}

// a × b in double-double: the product and its rounding error, carried on.
function ddMul(a: readonly [number, number], b: readonly [number, number]): [number, number] {
	const p = a[0] * b[0];
	const [ah, al] = split(a[0]);
	const [bh, bl] = split(b[0]);
	const err = ah * bh - p + ah * bl + al * bh + al * bl + (a[0] * b[1] + a[1] * b[0]);
	const s = p + err;
	return [s, err - (s - p)];
}

/** x ** y of floats as Python computes it, with C's pow. JavaScriptCore
 * multiplies a whole exponent from 1 to 1000 out in doubles, which is off in
 * the last digit for most bases; that range is worked in double-double and
 * rounded once. */
export function pyPow(x: number, y: number): number {
	if (!Number.isInteger(y) || y < 1 || y > 1000 || !Number.isFinite(x) || x === 0) return x ** y;
	let r: [number, number] = [1, 0];
	let b: [number, number] = [x, 0];
	for (let n = y; n > 0; n = Math.floor(n / 2)) {
		if (n % 2 === 1) r = ddMul(r, b);
		if (n > 1) b = ddMul(b, b);
	}
	return r[0] + r[1];
}

/** max() of numbers: the first of equals, as Python keeps it (max(-0.0,
 * 0.0) is -0.0; Math.max says 0). */
export function pyMax(...xs: number[]): number {
	let out = xs[0] ?? Number.NaN;
	for (const x of xs.slice(1)) if (x > out) out = x;
	return out;
}

/** min() of numbers, the first of equals. */
export function pyMin(...xs: number[]): number {
	let out = xs[0] ?? Number.NaN;
	for (const x of xs.slice(1)) if (x < out) out = x;
	return out;
}

// Python's str.isdigit() past \p{Nd}: superscripts, circled digits and the
// like, Unicode 15.0.
const DIGITS_ONLY =
	/^[\p{Nd}²³¹፩-፱᧚⁰⁴-⁹₀-₉①-⑨⑴-⑼⒈-⒐⓪⓵-⓽⓿❶-❾➀-➈➊-➒\u{10a40}-\u{10a43}\u{10e60}-\u{10e68}\u{11052}-\u{1105a}\u{1f100}-\u{1f10a}]+$/u;

/** str.isdigit() */
export function isdigit(s: string): boolean {
	return DIGITS_ONLY.test(s);
}

/** str.strip(chars) */
export function stripChars(s: string, chars: string): string {
	const set = new Set(chars);
	const cs = [...s];
	let a = 0;
	let b = cs.length;
	while (a < b && set.has(cs[a] ?? "")) a++;
	while (b > a && set.has(cs[b - 1] ?? "")) b--;
	return cs.slice(a, b).join("");
}

const LINE_END = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/g;

/** str.splitlines(keepends) */
export function splitlines(s: string, keepends = false): string[] {
	const out: string[] = [];
	let start = 0;
	for (const m of s.matchAll(LINE_END)) {
		const end = m.index + m[0].length;
		out.push(s.slice(start, keepends ? end : m.index));
		start = end;
	}
	if (start < s.length) out.push(s.slice(start));
	return out;
}

/** len() of a str: code points, not UTF-16 units. */
export function pyLen(s: string): number {
	let n = 0;
	for (const _ of s) n++;
	return n;
}

export class AttributeError extends Error {
	override name = "AttributeError";
}

/** str.casefold(), one code point at a time so a final sigma folds like any
 * other. Lowering, raising and lowering again is the full folding except for
 * the dotless i, which Python leaves alone, and Cherokee, which folds to its
 * capitals. */
export function casefold(s: string): string {
	let out = "";
	for (const ch of s) {
		const cp = ch.codePointAt(0) ?? 0;
		if (cp === 0x131 || (cp >= 0x13a0 && cp <= 0x13f5)) out += ch;
		else if (cp >= 0x13f8 && cp <= 0x13fd) out += String.fromCodePoint(cp - 8);
		else if (cp >= 0xab70 && cp <= 0xabbf) out += String.fromCodePoint(cp - 0xab70 + 0x13a0);
		else out += ch.toLowerCase().toUpperCase().toLowerCase();
	}
	return out;
}

// Anchors as Python's re reads them. JavaScript's multiline ^ and $ also
// break at \r, U+2028 and U+2029; Python's only at \n, and its $ without
// MULTILINE also matches before a final \n.
/** ^ under re.MULTILINE. */
export const BOL = "(?<![^\\n])";
/** $ under re.MULTILINE. */
export const EOL = "(?![^\\n])";
/** $ without re.MULTILINE. */
export const END = "(?=\\n?(?![\\s\\S]))";

/** A possessive run of one character class (`[ \t]*+`, `[ \t]++`), which
 * JavaScript lacks: a greedy run that must end where the class does matches
 * the same and never backtracks into itself. */
export function possessive(cls: string, quantifier: "*" | "+"): string {
	return `${cls}${quantifier}(?!${cls})`;
}

/** re.finditer: every match of `re` in `s`, whatever its flags and lastIndex. */
export function finditer(re: RegExp, s: string): RegExpExecArray[] {
	const all = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
	return [...s.matchAll(all)];
}

/** str.lstrip() */
export function lstrip(s: string): string {
	return s.replace(LEADING, "");
}

/** Python's \w on str, every letter and number and the underscore. Used
 * inside a character class; `\b` after a word is `(?![${WORD}])`. */
export const WORD = "\\p{L}\\p{N}_";

/** str.lstrip(chars) */
export function lstripChars(s: string, chars: string): string {
	const set = new Set(chars);
	const cs = [...s];
	let a = 0;
	while (a < cs.length && set.has(cs[a] ?? "")) a++;
	return cs.slice(a).join("");
}

/** str.rstrip(chars) */
export function rstripChars(s: string, chars: string): string {
	const set = new Set(chars);
	const cs = [...s];
	let b = cs.length;
	while (b > 0 && set.has(cs[b - 1] ?? "")) b--;
	return cs.slice(0, b).join("");
}

/** f"{x:.{precision}g}": the float's exact value rounded half to even to
 * `precision` significant digits, trailing zeros dropped, in exponent form
 * below 1e-4 and from 10**precision. */
export function general(x: number, precision: number): string {
	if (Number.isNaN(x)) return "nan";
	if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
	const p = precision === 0 ? 1 : precision;
	const sign = x < 0 || Object.is(x, -0) ? "-" : "";
	if (x === 0) return `${sign}0`;
	const exact = fixed(Math.abs(x), 1074);
	const point = exact.indexOf(".");
	const all = exact.replace(".", "");
	const first = all.search(/[1-9]/);
	let n = BigInt(all.slice(first, first + p).padEnd(p, "0"));
	const rest = all.slice(first + p);
	const next = rest[0] ?? "0";
	if (next > "5" || (next === "5" && (/[1-9]/.test(rest.slice(1)) || n % 2n === 1n))) n += 1n;
	let exp = point - first - 1;
	let digits = n.toString();
	if (digits.length > p) {
		digits = digits.slice(0, p);
		exp += 1;
	}
	const trim = (whole: string, frac: string) => {
		const f = frac.replace(/0+$/, "");
		return f ? `${whole}.${f}` : whole;
	};
	if (exp >= -4 && exp < p) {
		if (exp >= 0) return sign + trim(digits.slice(0, exp + 1), digits.slice(exp + 1));
		return sign + trim("0", "0".repeat(-exp - 1) + digits);
	}
	return `${sign}${trim(digits.slice(0, 1), digits.slice(1))}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
}

/** What dict[key] raises for a missing key; its message is repr(key). */
export class KeyError extends Error {
	override name = "KeyError";
}

/** (?<!\w) as Python reads it. JavaScriptCore's lookbehind misses an astral
 * character in a class that also holds BMP ones (`[${WORD}]` after 𝟓) but
 * reads a negated property right, so the class is asked in three parts. */
export const NOT_AFTER_WORD = "(?<![^\\P{L}])(?<![^\\P{N}])(?<!_)";
