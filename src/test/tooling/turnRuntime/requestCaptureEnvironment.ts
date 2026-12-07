import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { captureModelRequest, readCaptureLines, type ModelRequestObserver } from "./requestCapture";

/** Explicitly enabled by the request runner only. Ordinary fixtures do not open a file. */
export function environmentRequestObserver(adapter: string): ModelRequestObserver | undefined {
	const encoded = process.env.NIMBLINGS_TURN_REQUEST_CAPTURE;
	if (!encoded) return undefined;
	const config = JSON.parse(encoded) as { file: string; scene: string };
	if (!isAbsolute(config.file) || !config.scene) throw new Error("Capture requires an absolute file and scene");
	return input => {
		// Fixtures may share a stream, and a restart child hands it back to its parent.
		// Read the committed tail at dispatch rather than caching a competing sequence.
		const previous = existsSync(config.file) ? readCaptureLines(config.file) : [];
		const ordinal = previous.filter(line => {
			const record = JSON.parse(line);
			return record.kind === "model_request" && record.payload.adapter === adapter;
		}).length;
		mkdirSync(dirname(config.file), { recursive: true });
		captureModelRequest({ record(kind, payload) {
			appendFileSync(config.file, JSON.stringify({ seq: previous.length + 1, kind, payload }) + "\n");
		} }, config.scene, adapter, ordinal)(input);
	};
}
