import { createDeterministicIdSource, type DeterministicIdSource } from "../../tooling/replay/deterministicIds";

export type IdTraceEntry = {
	sequence: number;
	action: "next" | "fork";
	namespace: string[];
	prefix: string | undefined;
	/** next returns a string; fork returns a source, whose initial counters are retained verbatim. */
	returned: string | Readonly<Record<string, number>>;
};

/** All descendants share one sequence. Never sort by prefix or namespace. */
export function createTracedIdSource(seed: string): { ids: DeterministicIdSource; entries: IdTraceEntry[] } {
	const entries: IdTraceEntry[] = [];
	function wrap(source: DeterministicIdSource, namespace: string[]): DeterministicIdSource {
		return {
			next(prefix) {
				const returned = source.next(prefix);
				entries.push({ sequence: entries.length + 1, action: "next", namespace: [...namespace], prefix, returned });
				return returned;
			},
			peek: prefix => source.peek(prefix),
			snapshot: () => source.snapshot(),
			fork(name) {
				const child = source.fork(name);
				entries.push({ sequence: entries.length + 1, action: "fork", namespace: [...namespace], prefix: name, returned: child.snapshot() });
				return wrap(child, [...namespace, name]);
			},
		};
	}
	return { ids: wrap(createDeterministicIdSource(seed), []), entries };
}

/** Type tags avoid JSON's undefined/null, bigint/string and binary/object collisions.
 * Keys and array members retain their original order; no omission, sorting or truncation. */
export function traceBytes(value: unknown): string {
	return JSON.stringify(encode(value));
}

function encode(value: unknown): unknown {
	if (value === null) return ["null"];
	if (value === undefined) return ["undefined"];
	if (typeof value === "number") return ["number", Object.is(value, -0) ? "-0" : String(value)];
	if (typeof value === "bigint") return ["bigint", String(value)];
	if (typeof value === "string" || typeof value === "boolean") return [typeof value, value];
	if (value instanceof Uint8Array) return ["Uint8Array", [...value]];
	if (value instanceof Date) return ["Date", value.toISOString()];
	if (typeof value !== "object") throw new Error(`Unsupported trace value: ${typeof value}`);
	if (Array.isArray(value)) return ["array", value.length, Object.keys(value).map(key => [key, encode((value as unknown as Record<string, unknown>)[key])])];
	return ["object", Object.keys(value).map(key => [key, encode((value as Record<string, unknown>)[key])])];
}

export type TraceDifference = { path: string; left: unknown; right: unknown };

/** Path plus both raw values, including absent members and key order. */
export function firstTraceDifference(left: unknown, right: unknown, path = "$"): TraceDifference | undefined {
	if (traceBytes(left) === traceBytes(right)) return undefined;
	if (left && right && typeof left === "object" && typeof right === "object"
		&& Array.isArray(left) === Array.isArray(right)
		&& !(left instanceof Uint8Array) && !(right instanceof Uint8Array)
		&& !(left instanceof Date) && !(right instanceof Date)) {
		const a = Object.keys(left), b = Object.keys(right);
		for (let index = 0; index < Math.min(a.length, b.length); index++) {
			const key = a[index]!;
			if (key !== b[index]) return { path: `${path}.[keys][${index}]`, left: key, right: b[index] };
			const next = firstTraceDifference((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key],
				Array.isArray(left) ? `${path}[${key}]` : `${path}.${key}`);
			if (next) return next;
		}
		if (a.length !== b.length) return { path: `${path}.[keys][${Math.min(a.length, b.length)}]`, left: a[b.length], right: b[a.length] };
	}
	return { path, left, right };
}

export function assertTraceEqual(left: unknown, right: unknown): void {
	const diff = firstTraceDifference(left, right);
	if (diff) throw new Error(`Trace mismatch at ${diff.path}\nleft=${traceBytes(diff.left)}\nright=${traceBytes(diff.right)}`);
}
