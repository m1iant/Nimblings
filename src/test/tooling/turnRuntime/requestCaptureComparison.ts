import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertTraceEqual, firstTraceDifference, traceBytes } from "../../support/common/turnLoopTrace";
import { compareRequestCaptures, readCaptureLines } from "./requestCapture";

export const TRACE_CHANNELS = ["writes", "events", "checkpoints", "ids", "time"] as const;

/** Inverse of the storage tool's type encoding, including sparse arrays and undefined. */
export function readTrace(file: string): unknown {
	function decode(tagged: any): any {
		const [type, value, keys] = tagged;
		switch (type) {
			case "null": return null;
			case "undefined": return undefined;
			case "number": return Number(value);
			case "bigint": return BigInt(value);
			case "string": case "boolean": return value;
			case "Date": return new Date(value);
			case "Uint8Array": return new Uint8Array(value);
			case "object": return Object.fromEntries(value.map(([key, next]: any[]) => [key, decode(next)]));
			case "array": { const array = new Array(value); for (const [key, next] of keys) Object.defineProperty(array, key, { value: decode(next), enumerable: true, writable: true, configurable: true }); return array; }
			default: throw new Error(`Invalid trace type ${type}`);
		}
	}
	return decode(JSON.parse(readFileSync(file, "utf8")));
}

export function writeTurnTraceChannels(directory: string, cases: number): void {
	const files = readdirSync(directory).filter(name => /^trace-\d+\.json$/u.test(name));
	if (files.length !== cases) throw new Error(`Missing case traces: ${files.length}/${cases}`);
	const snapshots = Array.from({ length: cases }, (_, index) => {
		const child = join(directory, `trace-${index + 1}-child.json`);
		if (existsSync(join(directory, `trace-${index + 1}-child-expected.json`)) && !existsSync(child)) throw new Error(`Missing child trace for case ${index + 1}`);
		const parent = readTrace(join(directory, `trace-${index + 1}.json`));
		return existsSync(child) ? [readTrace(child), parent] : [parent];
	}).flat() as any[];
	const restricted = snapshots.filter(snapshot => snapshot.restricted).map(snapshot => ({ case: snapshot.case, generation: snapshot.generation, reason: snapshot.restricted }));
	writeFileSync(join(directory, "restrictions.json"), JSON.stringify(restricted, null, 2) + "\n");
	for (const channel of TRACE_CHANNELS) {
		const values = snapshots.map(snapshot => ({ case: snapshot.case, generation: snapshot.generation,
			...(channel === "ids" || channel === "time" ? { entries: snapshot[channel] }
				: { connections: snapshot.connections.map((connection: any) => ({ connection: connection.connection, session: connection.session, entries: connection[channel] })) }),
		}));
		writeFileSync(join(directory, `${channel}.trace.json`), traceBytes(values) + "\n");
	}
}

/**
 * Turn-loop layer frames (QUESTION-14-7, option A). Moving a model loop into the shared
 * phase driver replaces the old loop function's frame with owner phase/driver frames; that
 * layer is the refactor itself, not runtime behavior. The list is fixed here, per file, and
 * never inferred from captured data. Frames from the throw site up to the first listed frame
 * stay compared verbatim; an unlisted frame in the loop-layer position is therefore reported.
 */
const TURN_LOOP_LAYER_FRAMES: ReadonlyArray<readonly [fileSuffix: string, functions: ReadonlySet<string>]> = [
	["/src/turnLoop/modelTurnLoop.ts", new Set(["runModelTurn", "phases", "wait"])],
	["/src/execution/agents/agentRuntime.ts", new Set([
		"drainAgentTurn",
		"enterRound", "enterRoundTail", "prepareRound", "prepareRoundBody", "beforeModel", "beforeModelBody",
		"obtainResponse", "obtainResponseBody", "afterResponse", "afterResponseBody", "inspect", "inspectBody",
		"runTools", "runToolsBody", "inRoundCatch",
	])],
	["/src/turnLoop/aiNodeTurnRunner.ts", new Set([
		"runAINodeTurnLoop",
		"initialize", "enterRound", "prepareRound", "beforeModel", "obtainResponse", "afterResponse", "inspect", "runTools",
	])],
	["/src/server/captain/captainExecution.ts", new Set([
		"runCaptainAgentMessage",
		"initialize", "enterRound", "prepareRound", "beforeModel", "obtainResponse", "afterResponse", "inspect", "runTools",
		"finishCaptainMessage",
	])],
];
export const TURN_LOOP_LAYER_MARKER = "    at <turn loop layer>";

function isTurnLoopLayerFrame(line: string): boolean {
	const frame = /^[ \t]+at (?:async )?(\S+) \((.+)\)$/u.exec(line);
	if (!frame) return false;
	const name = frame[1]!.split(".").at(-1)!, file = frame[2]!;
	return TURN_LOOP_LAYER_FRAMES.some(([suffix, names]) => file.endsWith(suffix) && names.has(name));
}

/** Keep the header and frames below the turn-loop layer; replace the layer and everything outside it with one marker. */
export function truncateStackAtTurnLoopLayer(stack: string): string {
	const lines = stack.split("\n");
	const at = lines.findIndex(isTurnLoopLayerFrame);
	return at < 0 ? stack : [...lines.slice(0, at), TURN_LOOP_LAYER_MARKER].join("\n");
}

/** Source line/column positions change when code moves; they are not runtime behavior.
 * Only write outcomes' direct error.stack is normalized: frame line/column suffixes are
 * removed, then frames from the turn-loop layer outward are cut (fixed list above). Keep
 * every other function, file, frame and error property; never change the raw exports. */
function omitWriteErrorStackLocations(trace: unknown): void {
	if (!Array.isArray(trace)) return;
	for (const snapshot of trace) {
		if (!Array.isArray(snapshot?.connections)) continue;
		for (const connection of snapshot.connections) {
			if (!Array.isArray(connection?.entries)) continue;
			for (const entry of connection.entries) {
				const outcome = entry?.outcome;
				if (outcome?.status !== "threw") continue;
				const error = outcome.error;
				if (error === null || typeof error !== "object" || Array.isArray(error) || typeof error.stack !== "string") continue;
				error.stack = truncateStackAtTurnLoopLayer(error.stack.replace(/^([ \t]+at [^\r\n]*):\d+:\d+(\)?)(?=\r?$)/gm, "$1$2"));
			}
		}
	}
}

/** Original bytes are authoritative, except the fixed write-error stack rule above. */
export function compareTurnTraces(left: string, right: string) {
	const requests = compareRequestCaptures(readCaptureLines(join(left, "requests.jsonl")), readCaptureLines(join(right, "requests.jsonl")));
	if (requests) return { equal: false, channel: "requests", difference: requests };
	assertTraceEqual(readCaptureLines(join(left, "requests.jsonl")), readCaptureLines(join(right, "requests.jsonl")));
	for (const channel of TRACE_CHANNELS) {
		const a = join(left, `${channel}.trace.json`), b = join(right, `${channel}.trace.json`);
		const before = readTrace(a), after = readTrace(b);
		let beforeBytes = readFileSync(a), afterBytes = readFileSync(b);
		if (channel === "writes" && !beforeBytes.equals(afterBytes)
			&& beforeBytes.toString("utf8") === traceBytes(before) + "\n"
			&& afterBytes.toString("utf8") === traceBytes(after) + "\n") {
			// Require the original encoding too: do not hide unrelated file-format changes.
			omitWriteErrorStackLocations(before);
			omitWriteErrorStackLocations(after);
			beforeBytes = Buffer.from(traceBytes(before) + "\n");
			afterBytes = Buffer.from(traceBytes(after) + "\n");
		}
		const difference = firstTraceDifference(before, after);
		if (difference) return { equal: false, channel, difference };
		assertTraceEqual(before, after);
		if (!beforeBytes.equals(afterBytes)) return { equal: false, channel, difference: { path: "$[bytes]", left: readFileSync(a, "utf8"), right: readFileSync(b, "utf8") } };
	}
	const restrictions = [join(left, "restrictions.json"), join(right, "restrictions.json")].map(file => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);
	assertTraceEqual(restrictions[0], restrictions[1]);
	return { equal: true, channel: null, difference: null, restricted: restrictions[0] };
}
