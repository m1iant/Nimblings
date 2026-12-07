import {
	persistArtifactRecordForNormalizedOwnerInTx,
} from "./artifactStore";
import {
	MAX_INLINE_OUTPUT_PAYLOAD_BYTES,
	utf8ByteLength,
} from "../storagePolicy";
import type {
	StorageTransaction,
} from "../types";
import {
	newStorageId,
	stableJson,
} from "../utils";
import type {
	JsonValue,
} from "../../core";
import type {
	ToolResult,
} from "../../tools";
import {
	type NormalizedToolResult,
	INPUT_ANSWER_TOOL_RESULT_CODEC,
	type PreparedToolResultItem,
	TOOL_RESULT_RENDER_PROFILE,
	inputAnswerStructured,
	normalizeToolResult,
	readModelOriginToolInvocationOwner,
} from "./toolResultCodec";

export function prepareToolResultItemInTx(
	tx: StorageTransaction,
	input: {
		tool_invocation_id: string;
		result: ToolResult;
		item_id?: string;
		created_at?: string;
	},
): PreparedToolResultItem {
	const normalized = normalizeToolResult(
		tx,
		input.tool_invocation_id,
		input.result,
	);
	return prepareNormalizedToolResultItemInTx(tx, {
		tool_invocation_id: input.tool_invocation_id,
		normalized,
		item_id: input.item_id,
		created_at: input.created_at,
	});
}

/**
 * Persists the exact Command answer inside the normalized payload while keeping
 * that internal authority field out of the ToolResult shown to the model.
 */
export function prepareInputAnswerToolResultItemInTx(
	tx: StorageTransaction,
	input: {
		tool_invocation_id: string;
		answer: JsonValue;
		item_id?: string;
		created_at?: string;
	},
): PreparedToolResultItem {
	const invocation = readModelOriginToolInvocationOwner(
		tx,
		input.tool_invocation_id,
	);
	if (invocation.tool_id !== "tool:user.input_request") {
		throw new Error(
			`ToolInvocation ${input.tool_invocation_id} is not a user-input request.`,
		);
	}
	const itemId = input.item_id ?? newStorageId("conversation_item");
	const answerJson = stableJson(input.answer);
	const answerText =
		typeof input.answer === "string" ? input.answer : answerJson;
	const structured = inputAnswerStructured(
		invocation,
		itemId,
		answerText,
	);
	const normalized: NormalizedToolResult = {
		tool_invocation_id: input.tool_invocation_id,
		ok: true,
		payload_kind: "tool_result",
		payload: {
			summary: "User answered required input.",
			codec: INPUT_ANSWER_TOOL_RESULT_CODEC,
			answer_json: answerJson,
			structured,
		},
		render_profile: TOOL_RESULT_RENDER_PROFILE,
		error: null,
	};
	return prepareNormalizedToolResultItemInTx(tx, {
		tool_invocation_id: input.tool_invocation_id,
		normalized,
		item_id: itemId,
		created_at: input.created_at,
	});
}

function prepareNormalizedToolResultItemInTx(
	tx: StorageTransaction,
	input: {
		tool_invocation_id: string;
		normalized: NormalizedToolResult;
		item_id?: string;
		created_at?: string;
	},
): PreparedToolResultItem {
	const invocation = readModelOriginToolInvocationOwner(
		tx,
		input.tool_invocation_id,
	);
	if (input.normalized.tool_invocation_id !== input.tool_invocation_id) {
		throw new Error("Prepared ToolResult identity mismatches its ToolInvocation.");
	}
	const itemId = input.item_id ?? newStorageId("conversation_item");
	const base = {
		item_id: itemId,
		conversation_id: invocation.conversation_id,
		producer_turn_id: invocation.turn_id,
		item_kind: "tool_result" as const,
	};
	const encoded = stableJson(input.normalized as unknown as JsonValue);
	if (utf8ByteLength(encoded) <= MAX_INLINE_OUTPUT_PAYLOAD_BYTES) {
		return {
			...base,
			json_body: input.normalized as unknown as JsonValue,
		};
	}
	const artifact = persistArtifactRecordForNormalizedOwnerInTx(tx, {
		artifact_kind: "tool.result.normalized",
		mime: "application/json",
		text: encoded,
		storage_preference: "file",
		created_at: input.created_at,
	});
	return { ...base, artifact_id: artifact.artifact_id };
}
