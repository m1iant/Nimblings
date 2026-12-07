import { createHash } from "node:crypto";
import { MODEL_REQUEST_DIAGNOSTIC_ITEM_LIMIT, type ModelRequestDiagnostics } from "../../../core";
import type { AdapterStreamInput } from "../adapter";

type RequestFact = Extract<ModelRequestDiagnostics, { phase: "request" }>;
type Previous = { turnId?: string; modelCallId: string | null; fact: RequestFact; hashes?: string[];
	cacheKeyHash: string; sessionHash: string; threadHash: string };
const TRACKED_ITEMS = 4096;
const REMEMBERED_CONVERSATIONS = 64;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const limited = (text: string | null | undefined) => text ? text.slice(0, 512) : null;
const fingerprint = (value: unknown) => {
	const text = JSON.stringify(value ?? null);
	return { bytes: Buffer.byteLength(text), sha256: digest(text) };
};

/** Only the last request per bounded conversation is remembered; persistence gets hashes, never body/credentials. */
export class ProviderRequestDiagnosticsTracker {
	private readonly previous = new Map<string, Previous>();

	request(input: AdapterStreamInput, body: Record<string, unknown>, wire: string, headers: Headers): RequestFact {
		const items = Array.isArray(body.input) ? body.input : [];
		const routing = {
			session_id: limited(headers.get("session-id")), thread_id: limited(headers.get("thread-id")),
			turn_state_sha256: headerHash(headers, "x-codex-turn-state"),
		};
		const { instructions, tools, fields } = fieldFingerprints(body);
		const { hashes, samples } = inputItemSamples(items, instructions, tools);
		const provenance = input.request.provenance;
		const key = JSON.stringify([provenance.session_id, provenance.conversation_id ?? provenance.turn_id]);
		const previous = this.previous.get(key);
		const cacheKeyHash = digest(JSON.stringify(body.prompt_cache_key ?? null));
		const sessionHash = digest(JSON.stringify(headers.get("session-id")));
		const threadHash = digest(JSON.stringify(headers.get("thread-id")));
		const fact: RequestFact = {
			version: 1, phase: "request", transport: "openai_responses",
			prompt_cache_key: limited(typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : null), routing,
			wire: { bytes: Buffer.byteLength(wire), sha256: digest(wire) }, fields,
			input: { count: items.length, sha256: digest(JSON.stringify(items)), items: samples, omitted_item_count: items.length - samples.length },
			previous: previous ? compareWithPrevious(previous, {
				turnId: provenance.turn_id, cacheKeyHash, sessionHash, threadHash, routing, fields, hashes, itemCount: items.length,
			}) : null,
		};
		this.previous.delete(key);
		this.previous.set(key, { turnId: provenance.turn_id, modelCallId: input.call_context?.model_call_id ?? null, fact,
			cacheKeyHash, sessionHash, threadHash,
			...(items.length <= TRACKED_ITEMS ? { hashes } : {}) });
		while (this.previous.size > REMEMBERED_CONVERSATIONS) this.previous.delete(this.previous.keys().next().value as string);
		return fact;
	}
}

/** Size and hash of the instructions, the tools and every other request option. */
function fieldFingerprints(body: Record<string, unknown>) {
	const { input: ignoredInput, instructions, tools, ...options } = body;
	const fields = { instructions: fingerprint(instructions), tools: fingerprint(tools), options: fingerprint(options) };
	return { instructions, tools, fields };
}

/** Per-item hashes (when few enough to track) and samples of the first and last items with their prefix hashes. */
function inputItemSamples(items: unknown[], instructions: unknown, tools: unknown) {
	const prefix = createHash("sha256").update(JSON.stringify({ instructions, tools })).update("[");
	const hashes: string[] = [];
	const samples: RequestFact["input"]["items"] = [];
	for (let index = 0; index < items.length; index++) {
		const text = JSON.stringify(items[index]);
		const sha256 = digest(text);
		if (items.length <= TRACKED_ITEMS) hashes.push(sha256);
		if (index) prefix.update(",");
		prefix.update(text);
		if (index < MODEL_REQUEST_DIAGNOSTIC_ITEM_LIMIT / 2 || index >= items.length - MODEL_REQUEST_DIAGNOSTIC_ITEM_LIMIT / 2) {
			const item = items[index] as { type?: string } | null;
			const kind = ["message", "reasoning", "function_call", "function_call_output", "item_reference"].includes(item?.type ?? "") ? item?.type : "message";
			samples.push({ index, kind: kind ?? "message", bytes: Buffer.byteLength(text), sha256, prefix_sha256: prefix.copy().digest("hex") });
		}
	}
	return { hashes, samples };
}

/** What stayed the same since the last request of this conversation. */
function compareWithPrevious(previous: Previous, current: {
	turnId: string | undefined; cacheKeyHash: string; sessionHash: string; threadHash: string;
	routing: RequestFact["routing"]; fields: RequestFact["fields"]; hashes: string[]; itemCount: number;
}): NonNullable<RequestFact["previous"]> {
	let common: number | null = null;
	if (previous.hashes && current.itemCount <= TRACKED_ITEMS) {
		common = 0;
		while (common < Math.min(previous.hashes.length, current.hashes.length) && previous.hashes[common] === current.hashes[common]) common++;
	}
	return {
		model_call_id: previous.modelCallId, same_turn: previous.turnId === current.turnId,
		prompt_cache_key_same: previous.cacheKeyHash === current.cacheKeyHash,
		routing_same: { session_id: previous.sessionHash === current.sessionHash,
			thread_id: previous.threadHash === current.threadHash, turn_state: previous.fact.routing.turn_state_sha256 === current.routing.turn_state_sha256 },
		fields_same: { instructions: previous.fact.fields.instructions.sha256 === current.fields.instructions.sha256,
			tools: previous.fact.fields.tools.sha256 === current.fields.tools.sha256, options: previous.fact.fields.options.sha256 === current.fields.options.sha256 },
		input_count: previous.fact.input.count, common_prefix_items: common,
		prefix_preserved: common === null ? null : common === previous.fact.input.count,
	};
}

export function providerResponseDiagnostics(response: Response): ModelRequestDiagnostics {
	return { version: 1, phase: "response", status: response.status,
		request_id: limited(response.headers.get("x-request-id") ?? response.headers.get("request-id")),
		turn_state_sha256: headerHash(response.headers, "x-codex-turn-state") };
}

function headerHash(headers: Headers, name: string): string | null {
	const value = headers.get(name);
	return value === null ? null : digest(value);
}
