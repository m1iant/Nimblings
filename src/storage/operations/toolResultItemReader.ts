import {
	readArtifactBytesSync,
} from "./artifactStore";
import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	parseJsonValue,
} from "../utils";
import type {
	ToolResult,
} from "../../tools";
import {
	type NormalizedToolResult,
	assertNormalizedToolResult,
	materializeInputAnswerToolResult,
	requiredString,
} from "./toolResultCodec";

export function readNormalizedInputAnswerJson(
	tx: StorageReader,
	normalized: NormalizedToolResult,
): string {
	materializeInputAnswerToolResult(tx, normalized);
	return requiredString(
		normalized.payload.answer_json,
		"Input answer normalized JSON",
	);
}

export function readNormalizedToolResultItemSync(
	tx: StorageReader,
	itemId: string,
): NormalizedToolResult {
	const item = tx.sqlite
		.prepare(`
			SELECT item_id, item_kind, json_body
			FROM conversation_items WHERE item_id=?
		`)
		.get(itemId) as
		| { item_id: string; item_kind: string; json_body: string | null }
		| undefined;
	if (item?.item_kind !== "tool_result") {
		throw new Error(`Missing normalized ToolResult item ${itemId}.`);
	}
	let value = parseJsonValue(item.json_body);
	if (value === undefined) {
		const artifacts = tx.sqlite
			.prepare(`
				SELECT link.artifact_id
				FROM artifact_links link
				WHERE link.conversation_item_id=?
				  AND link.role='tool.result.normalized' AND link.ordinal=0
			`)
			.all(itemId) as Array<{ artifact_id: string }>;
		if (artifacts.length !== 1) {
			throw new Error(
				`Normalized ToolResult item ${itemId} requires exactly one body Artifact.`,
			);
		}
		const artifactId = (artifacts[0] as { artifact_id: string }).artifact_id;
		const bytes = readArtifactBytesSync(tx, artifactId);
		if (!bytes) {
			throw new Error(`Missing ToolResult Artifact ${artifactId}.`);
		}
		value = parseJsonValue(
			new TextDecoder("utf-8", { fatal: true }).decode(bytes),
		);
	}
	assertNormalizedToolResult(value);
	const owners = tx.sqlite
		.prepare(
			"SELECT tool_invocation_id FROM tool_invocations WHERE result_item_id=?",
		)
		.all(itemId) as Array<{ tool_invocation_id: string }>;
	if (
		owners.length !== 1 ||
		value.tool_invocation_id !==
			(owners[0] as { tool_invocation_id: string }).tool_invocation_id
	) {
		throw new Error("Normalized ToolResult item owner mismatches.");
	}
	return value;
}
