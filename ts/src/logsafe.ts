// Port of next/src/caia/logsafe.py: what a failure may write to the log.
// An error's message can quote the analysis, so a failure is described by its
// type, its status code and what caused it, never by its message. The port
// keeps no log of its own; whoever runs it logs these strings.
//
// The Python adds the traceback's frames ("at schema.py:383 in from_dict").
// A JavaScript stack has no such frames to give, so describe() names the
// types along the cause chain only.

function field(e: unknown, key: string): unknown {
	return typeof e === "object" && e !== null && key in e ? (e as Record<string, unknown>)[key] : undefined;
}

/** 'APIStatusError 500', 'ValueError': the type and, for an HTTP or API
 * error, its status code and request id. No message. */
export function kind(e: unknown): string {
	let out = e instanceof Error ? e.name : typeof e;
	let status = field(e, "status_code");
	if (status === undefined || status === null) status = field(e, "code");
	if (typeof status === "number" && Number.isInteger(status)) out += ` ${status}`;
	const rid = field(e, "request_id");
	if (typeof rid === "string" && /^[\x00-\x7f]*$/.test(rid) && rid.length <= 80) out += ` (request id ${rid})`;
	return out;
}

/** kind() of the error and of what caused it: 'ValueError; caused by
 * APIStatusError 500'. */
export function describe(e: unknown): string {
	const parts: string[] = [];
	const seen = new Set<unknown>();
	let cur: unknown = e;
	while (cur !== undefined && cur !== null && !seen.has(cur)) {
		seen.add(cur);
		parts.push(kind(cur));
		cur = cur instanceof Error ? cur.cause : undefined;
	}
	return parts.join("; caused by ");
}
