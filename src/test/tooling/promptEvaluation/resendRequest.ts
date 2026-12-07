import { createHash } from "node:crypto";
import type { JsonValue } from "../../../core";
import { createProviderToolMappings } from "../../../model/providers/http/toolNameMapping";

/**
 * A provider request body recorded at dispatch (the `model.provider.request`
 * debug Artifact, or the exact string the evaluation harness sent). The
 * resend experiment sends it again, optionally with one prompt passage
 * replaced; nothing here rebuilds a request from history.
 */
export type ResendBody = { [key: string]: JsonValue };

export type FrozenRequestSource =
	| {
			kind: "session_artifact";
			db_path: string;
			model_call_id: string;
			artifact_id: string;
	  }
	| { kind: "body_file"; path: string };

/** Identity the Codex backend routes by (session-id/thread-id headers come from the conversation). */
export type FrozenRouting = {
	session_id?: string;
	conversation_id?: string;
	turn_id?: string;
	/** Where the conversation came from; "none" means the resend carries no routing headers. */
	origin: "session" | "explicit" | "prompt_cache_key" | "none";
};

export type FrozenRequest = {
	source: FrozenRequestSource;
	provider_id: string;
	/** The Nimblings model id; the body's `model` may be the transport alias. */
	model_id: string;
	body: ResendBody;
	/** The exact text sent for the unchanged arm. */
	body_text: string;
	/** Registered tool ids recovered from the body, in body order. */
	tool_ids: string[];
	routing: FrozenRouting;
	recorded_usage?: { input_tokens?: number; cached_input_tokens?: number };
};

export type TextReplacement = { old_text: string; new_text: string; tool_result_call_id?: string };

export type ReplacementLocation = { path: string; offset: number };

const REGISTERED_TOOL_ID_LINE = /^Registered tool ID: (.+)$/;

/** Message parts whose `text` is prompt text; other part types are left alone even if they carry `text`. */
const PROMPT_TEXT_PART_TYPES = new Set(["input_text", "text"]);

export function sha256Text(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Accepts only a plain OpenAI Responses body. Image requests are recorded as
 * a locator-only ModelRequest, and a body chained to server-side history or
 * using hosted tools cannot be frozen, so those are refused rather than
 * approximated.
 */
export function assertResendableBody(
	value: JsonValue,
	options: { allowHostedTools?: boolean } = {},
): ResendBody {
	if (!isRecord(value)) throw new Error("Recorded provider body is not a JSON object.");
	if ("request" in value || "message" in value)
		throw new Error(
			"Recorded provider body is the image-safe ModelRequest copy; image requests cannot be resent exactly.",
		);
	if (typeof value.model !== "string" || !Array.isArray(value.input))
		throw new Error("Recorded provider body has no model or input; only OpenAI Responses bodies are supported.");
	if (value.stream !== true) throw new Error("Recorded provider body is not a streaming request.");
	if ("previous_response_id" in value)
		throw new Error("Recorded provider body refers to server-side history (previous_response_id).");
	if (value.input.some(carriesImageOrFile))
		throw new Error("Recorded provider body contains image or file input; image requests cannot be resent exactly.");
	const hosted = toolEntries(value).filter((tool) => tool.type !== "function");
	if (hosted.length && !options.allowHostedTools)
		throw new Error(
			`Recorded provider body uses hosted tools (${hosted.map((tool) => String(tool.type)).join(", ")}); their results cannot be frozen.`,
		);
	return value;
}

/**
 * Each function tool's description starts with its registered Nimblings tool id;
 * the provider name must be the one Nimblings derives from that id, so the
 * response parser maps calls back to the same tools.
 */
export function recoverToolIds(body: ResendBody): string[] {
	return toolEntries(body)
		.filter((tool) => tool.type === "function")
		.map((tool) => {
			const firstLine =
				typeof tool.description === "string" ? tool.description.split("\n", 1)[0] : "";
			const toolId = REGISTERED_TOOL_ID_LINE.exec(firstLine ?? "")?.[1];
			if (!toolId) throw new Error(`Tool ${String(tool.name)} has no registered tool id line.`);
			const providerName = createProviderToolMappings([
				{ id: toolId, description: "", input_schema: {}, kind: "builtin" },
			]).entries[0]?.providerName;
			if (providerName !== tool.name)
				throw new Error(`Tool ${toolId} maps to ${providerName}, but the body names it ${String(tool.name)}.`);
			return toolId;
		});
}

export function frozenRequestFromBody(input: {
	source: FrozenRequestSource;
	provider_id: string;
	model_id: string;
	body: JsonValue;
	body_text?: string;
	/** The recorded identity (from the Session database); used as is. */
	routing?: Omit<FrozenRouting, "origin">;
	/** Caller-given conversation/turn, merged over what the body's prompt cache key gives. */
	explicitRouting?: { conversation_id?: string; turn_id?: string };
	recorded_usage?: FrozenRequest["recorded_usage"];
	allowHostedTools?: boolean;
}): FrozenRequest {
	if (input.provider_id !== "openai")
		throw new Error(`Only openai requests can be resent (got ${input.provider_id}).`);
	const body = assertResendableBody(input.body, { allowHostedTools: input.allowHostedTools });
	return {
		source: input.source,
		provider_id: input.provider_id,
		model_id: input.model_id,
		body,
		body_text: input.body_text ?? JSON.stringify(body),
		tool_ids: recoverToolIds(body),
		routing: resolveRouting(body, input.routing, input.explicitRouting),
		...(input.recorded_usage ? { recorded_usage: input.recorded_usage } : {}),
	};
}

function resolveRouting(
	body: ResendBody,
	recorded: Omit<FrozenRouting, "origin"> | undefined,
	explicit: { conversation_id?: string; turn_id?: string } | undefined,
): FrozenRouting {
	if (recorded?.conversation_id || recorded?.session_id) return { ...recorded, origin: "session" };
	const fromKey = routingFromPromptCacheKey(body);
	const conversation = explicit?.conversation_id ?? fromKey.conversation_id;
	if (!conversation) {
		if (explicit?.turn_id) throw new Error("A turn id needs a conversation id; the body's prompt_cache_key names none.");
		return { origin: "none" };
	}
	return {
		conversation_id: conversation,
		...(explicit?.turn_id ? { turn_id: explicit.turn_id } : {}),
		origin: explicit?.conversation_id ? "explicit" : fromKey.origin,
	};
}

/** The adapter keys `prompt_cache_key` as `nimblings:<conversation id, else session id>`. */
function routingFromPromptCacheKey(body: ResendBody): FrozenRouting {
	const key = typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "";
	const conversation = key.startsWith("nimblings:") ? key.slice("nimblings:".length) : "";
	return conversation ? { conversation_id: conversation, origin: "prompt_cache_key" } : { origin: "none" };
}

function carriesImageOrFile(item: JsonValue): boolean {
	if (!isRecord(item) || !Array.isArray(item.content)) return false;
	return item.content.some(
		(part) =>
			isRecord(part) &&
			((typeof part.type === "string" && /image|file/.test(part.type)) ||
				"image_url" in part ||
				"file_id" in part ||
				"file_data" in part),
	);
}

/**
 * Replaces one prompt passage. Only model-facing prompt text is searched:
 * the instructions, function tool descriptions, and the text of system,
 * developer and user messages. Earlier assistant output, tool calls, tool
 * results and encrypted reasoning are history, not prompt, and are left
 * alone. The old text must occur exactly once across all of them. An explicit
 * tool_result_call_id instead selects one function_call_output.output string;
 * no prompt text or other history is searched in that mode.
 */
export function replaceExactlyOnce(
	body: ResendBody,
	replacement: TextReplacement,
): { body: ResendBody; location: ReplacementLocation } {
	if (!replacement.old_text) throw new Error("The text to replace is empty.");
	const fields = replacement.tool_result_call_id === undefined ? promptTextFields(body) : toolResultTextField(body, replacement.tool_result_call_id);
	const found: ReplacementLocation[] = [];
	for (const field of fields) {
		// Overlapping starts count too: "aa" occurs twice in "aaa".
		let offset = field.text.indexOf(replacement.old_text);
		while (offset >= 0) {
			found.push({ path: field.path.join("."), offset });
			offset = field.text.indexOf(replacement.old_text, offset + 1);
		}
	}
	if (found.length !== 1)
		throw new Error(
			`The text to replace must occur exactly once in the selected text; found ${found.length}${
				found.length ? ` (${found.map((location) => `${location.path}@${location.offset}`).join(", ")})` : ""
			}.`,
		);
	const location = found[0] as ReplacementLocation;
	const field = fields.find((candidate) => candidate.path.join(".") === location.path);
	if (!field) throw new Error("Replacement field disappeared.");
	const next = structuredClone(body);
	const replaced =
		field.text.slice(0, location.offset) +
		replacement.new_text +
		field.text.slice(location.offset + replacement.old_text.length);
	setAtPath(next, field.path, replaced);
	// Nothing else may change: putting the original string back must restore the body exactly.
	const restored = structuredClone(next);
	setAtPath(restored, field.path, field.text);
	if (JSON.stringify(restored) !== JSON.stringify(body))
		throw new Error("Replacement changed more than the target text.");
	return { body: next, location };
}

/** Each explicitly selected result must match once; a failure returns no partially edited body. */
export function replaceToolResultsExactlyOnce(
	body: ResendBody,
	replacement: Pick<TextReplacement, "old_text" | "new_text">,
	callIds: readonly string[],
): { body: ResendBody; locations: ReplacementLocation[] } {
	if (!callIds.length || callIds.some(id => !id.trim())) throw new Error("Tool result call_ids must be non-empty.");
	if (new Set(callIds).size !== callIds.length) throw new Error("Duplicate selected tool result call_id.");
	let next = body;
	const locations: ReplacementLocation[] = [];
	for (const callId of callIds) {
		const replaced = replaceExactlyOnce(next, { ...replacement, tool_result_call_id: callId });
		next = replaced.body; locations.push(replaced.location);
	}
	return { body: next, locations };
}

/**
 * For a B arm given whole (a tool interface change, not only prompt text): the two bodies must be the same
 * apart from the listed dot paths (such as "tools.0"), and must declare the same tool ids in the same order.
 */
export function assertOnlyPathsDiffer(a: ResendBody, b: ResendBody, allowed: readonly string[]): void {
	if (!allowed.length) throw new Error("A whole B body needs at least one --allow-diff path.");
	const strip = (body: ResendBody) => {
		const copy = structuredClone(body);
		for (const path of allowed) {
			const keys = path.split(".");
			let cursor: JsonValue = copy;
			for (const key of keys.slice(0, -1)) cursor = (cursor as Record<string, JsonValue>)?.[key] as JsonValue;
			if (cursor === undefined || cursor === null || typeof cursor !== "object")
				throw new Error(`--allow-diff ${path} does not exist in the body.`);
			(cursor as Record<string, JsonValue>)[keys[keys.length - 1] as string] = null;
		}
		return JSON.stringify(copy);
	};
	if (strip(a) !== strip(b)) throw new Error("The B body differs outside the --allow-diff paths.");
	if (JSON.stringify(recoverToolIds(a)) !== JSON.stringify(recoverToolIds(b)))
		throw new Error("The B body declares different tool ids.");
}

type PromptTextField = { path: (string | number)[]; text: string };

function promptTextFields(body: ResendBody): PromptTextField[] {
	const fields: PromptTextField[] = [];
	if (typeof body.instructions === "string")
		fields.push({ path: ["instructions"], text: body.instructions });
	toolEntries(body).forEach((tool, index) => {
		if (tool.type === "function" && typeof tool.description === "string")
			fields.push({ path: ["tools", index, "description"], text: tool.description });
	});
	const input = Array.isArray(body.input) ? body.input : [];
	input.forEach((item, index) => {
		if (!isRecord(item)) return;
		if (item.type !== undefined && item.type !== "message") return;
		if (item.role !== "system" && item.role !== "developer" && item.role !== "user") return;
		if (typeof item.content === "string") {
			fields.push({ path: ["input", index, "content"], text: item.content });
			return;
		}
		if (!Array.isArray(item.content)) return;
		item.content.forEach((part, partIndex) => {
			if (isRecord(part) && PROMPT_TEXT_PART_TYPES.has(String(part.type)) && typeof part.text === "string")
				fields.push({ path: ["input", index, "content", partIndex, "text"], text: part.text });
		});
	});
	return fields;
}

function toolEntries(body: ResendBody): ResendBody[] {
	return Array.isArray(body.tools) ? body.tools.filter(isRecord) : [];
}

function setAtPath(target: JsonValue, path: readonly (string | number)[], value: string): void {
	let cursor: JsonValue = target;
	for (const key of path.slice(0, -1)) cursor = (cursor as Record<string | number, JsonValue>)[key] as JsonValue;
	(cursor as Record<string | number, JsonValue>)[path[path.length - 1] as string | number] = value;
}

function isRecord(value: unknown): value is ResendBody {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}


function toolResultTextField(body: ResendBody, callId: string): PromptTextField[] {
	if (!callId.trim()) throw new Error("The tool result call_id is empty.");
	const matches = (Array.isArray(body.input) ? body.input : []).flatMap((item, index) =>
		isRecord(item) && item.type === "function_call_output" && item.call_id === callId ? [{ item, index }] : []);
	if (matches.length !== 1) throw new Error(`Expected one function_call_output for call_id ${callId}; found ${matches.length}.`);
	const { item, index } = matches[0]!;
	if (typeof item.output !== "string") throw new Error(`Tool result ${callId} does not have a string output.`);
	return [{ path: ["input", index, "output"], text: item.output }];
}
