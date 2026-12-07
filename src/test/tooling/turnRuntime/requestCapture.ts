import { appendFileSync, mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AdapterStreamInput } from "../../../model";
import { captureTracePosition } from "./requestCaptureTrace";

/** A storage trace may supply this sink; capture never allocates a second sequence. */
export type RequestCaptureSink = { record(kind: string, payload: Record<string, unknown>): void };
export type ModelRequestObserver = (input: AdapterStreamInput) => void;
export type RequestCaptureEntry = { seq: number; kind: string; payload: Record<string, unknown> };
export type RequestCaptureDifference = {
	entry: number; seq: number | null; path: string; first_teammate: number;
	before: string | null; after: string | null;
};

export function captureModelRequest(sink: RequestCaptureSink, scene: string, adapter: string, initialOrdinal = 0): ModelRequestObserver {
	let ordinal = initialOrdinal;
	return input => {
		const position = captureTracePosition();
		sink.record("model_request", {
		scene, adapter, owner: input.request.provenance.actor_id ?? null,
		request_ordinal: ++ordinal,
		call_context_present: input.call_context !== undefined,
		call_context: input.call_context === undefined ? null : JSON.parse(JSON.stringify(input.call_context)),
		request_json: JSON.stringify(input.request),
		...(position ? { trace_position: position } : {}),
		});
	};
}

export function createRequestCapture() {
	const records: RequestCaptureEntry[] = [];
	const sink: RequestCaptureSink = {
		record(kind, payload) { records.push({ seq: records.length + 1, kind, payload: JSON.parse(JSON.stringify(payload)) }); },
	};
	return { sink, records, observe: (scene: string, adapter: string) => captureModelRequest(sink, scene, adapter) };
}

/** One writer at a time: the restart harness waits for the child before reopening this file. */
export function fileRequestObserver(file: string, scene: string, adapter: string): ModelRequestObserver {
	const previous = existsSync(file) ? readCaptureLines(file) : [];
	let seq = previous.length ? (JSON.parse(previous.at(-1)!) as RequestCaptureEntry).seq : 0;
	mkdirSync(dirname(file), { recursive: true });
	return captureModelRequest({ record(kind, payload) {
		appendFileSync(file, JSON.stringify({ seq: ++seq, kind, payload }) + "\n");
	} }, scene, adapter, previous.filter(line => JSON.parse(line).kind === "model_request").length);
}

export function readCaptureLines(file: string): string[] {
	const text = readFileSync(file, "utf8");
	if (text && !text.endsWith("\n")) throw new Error(`Incomplete capture line: ${file}`);
	if (!text) return [];
	const lines = text.slice(0, -1).split("\n");
	if (lines.some(line => line.length === 0)) throw new Error(`Blank capture line: ${file}`);
	return lines;
}

export function writeRequestCapture(directory: string, records: readonly RequestCaptureEntry[], manifest: Record<string, unknown>) {
	if (!records.some(record => record.kind === "model_request")) throw new Error("No model requests captured");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "requests.jsonl"), records.map(record => JSON.stringify(record)).join("\n") + "\n");
	writeFileSync(join(directory, "manifest.json"), JSON.stringify({ format: 1, ...manifest, request_count: records.filter(record => record.kind === "model_request").length }, null, 2) + "\n");
}

function differingPath(before: unknown, after: unknown, path = "$"): string {
	if (Object.is(before, after)) return path;
	if (before && after && typeof before === "object" && typeof after === "object") {
		const left = Object.keys(before), right = Object.keys(after);
		for (let i = 0; i < Math.max(left.length, right.length); i++) {
			if (left[i] !== right[i]) return `${path}.[key:${i}]`;
			const key = left[i]!;
			const a = (before as Record<string, unknown>)[key], b = (after as Record<string, unknown>)[key];
			if (JSON.stringify(a) !== JSON.stringify(b)) {
				if (key === "request_json" && typeof a === "string" && typeof b === "string") {
					return differingPath(JSON.parse(a), JSON.parse(b), `${path}.request_json`);
				}
				return differingPath(a, b, Array.isArray(before) ? `${path}[${key}]` : `${path}.${key}`);
			}
		}
	}
	return path;
}

/** Byte comparison is authoritative. Parsing only supplies the first differing field for diagnosis. */
export function compareRequestCaptures(before: readonly string[], after: readonly string[]): RequestCaptureDifference | null {
	if (!before.length || !after.length) throw new Error("Empty request capture is not comparable");
	for (let i = 0; i < Math.max(before.length, after.length); i++) {
		const a = before[i] ?? null, b = after[i] ?? null;
		if (a === b) continue;
		let at = 0;
		while (a !== null && b !== null && at < Math.min(a.length, b.length) && a[at] === b[at]) at++;
		return { entry: i + 1, seq: a ? JSON.parse(a).seq : b ? JSON.parse(b).seq : null,
			path: a === null || b === null ? "$" : differingPath(JSON.parse(a), JSON.parse(b)),
			first_teammate: at, before: a, after: b };
	}
	return null;
}
