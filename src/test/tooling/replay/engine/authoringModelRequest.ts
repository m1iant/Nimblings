import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ModelRequest } from "../../../../model";
import { authoringModelRequest, authoringModelRequestNormalization, redactAuthoringModelRequest, type AuthoringWaitingResponse } from "./scenarioInput";

const bodyPath = (directory: string) => join(directory, "authoring-model-request.json");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export function clearAuthoringModelRequest(directory: string): void {
	rmSync(bodyPath(directory), { force: true });
	rmSync(`${bodyPath(directory)}.binding.json`, { force: true });
}

/** Credentials live in product transport config, never in this ModelRequest body. */
export function writeAuthoringModelRequest(directory: string, waiting: AuthoringWaitingResponse): void {
	const body = JSON.stringify(authoringModelRequest(waiting));
	clearAuthoringModelRequest(directory);
	try {
		writeFileSync(bodyPath(directory), body, { flag: "wx", mode: 0o600 });
		writeFileSync(`${bodyPath(directory)}.binding.json`, JSON.stringify({ scenario_id: waiting.scenario_id, coordinate: waiting.coordinate, request_sha256: hash(body), normalization: authoringModelRequestNormalization(waiting) }), { flag: "wx", mode: 0o600 });
	} catch (error) { clearAuthoringModelRequest(directory); throw error; }
}

export function readAuthoringModelRequest(directory: string, waiting: AuthoringWaitingResponse): ModelRequest {
	const body = readFileSync(bodyPath(directory), "utf8");
	const binding = JSON.parse(readFileSync(`${bodyPath(directory)}.binding.json`, "utf8"));
	const request = JSON.parse(body) as ModelRequest;
	if (binding.scenario_id !== waiting.scenario_id || !isDeepStrictEqual(binding.coordinate, waiting.coordinate) ||
		binding.request_sha256 !== hash(body) || !isDeepStrictEqual(redactAuthoringModelRequest(request, binding.normalization), waiting.actual_request)) {
		throw new Error("Private request does not match the handoff request or coordinate.");
	}
	return request;
}
