import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { JsonValue } from "../../../core";
import { closeSqliteDatabase, openReadonlySqliteDatabase } from "../../../storage/sqlite/connection";
import { type FrozenRequest, frozenRequestFromBody } from "./resendRequest";

type RecordedRequestRow = {
	provider_id: string;
	model_id: string;
	usage_json: string | null;
	turn_id: string;
	conversation_id: string;
	session_id: string | null;
	artifact_id: string;
	storage_kind: string;
	inline_bytes: Uint8Array | null;
	storage_path: string | null;
	sha256: string;
	size_bytes: number;
};

/**
 * Reads the request body a Session recorded for one ModelCall when
 * `models.debug.persist_raw_model_payloads` was on. The database is opened
 * read-only and closed before anything is sent.
 */
export function loadFrozenRequestFromSession(input: {
	dbPath: string;
	modelCallId: string;
	allowHostedTools?: boolean;
}): FrozenRequest {
	const sqlite = openReadonlySqliteDatabase(input.dbPath);
	let rows: RecordedRequestRow[];
	try {
		rows = sqlite
			.prepare(
				`SELECT c.provider_id, c.model_id, c.usage_json, c.turn_id, t.conversation_id,
				        (SELECT session_id FROM storage_metadata LIMIT 1) AS session_id,
				        a.artifact_id, a.storage_kind, a.inline_bytes, a.storage_path, a.sha256, a.size_bytes
				 FROM model_calls c
				 JOIN turns t ON t.turn_id = c.turn_id
				 JOIN artifact_links l ON l.operation_id = c.model_call_id AND l.role = 'model.provider.request'
				 JOIN artifacts a ON a.artifact_id = l.artifact_id AND a.artifact_kind = 'model.provider.request'
				 WHERE c.model_call_id = ?`,
			)
			.all(input.modelCallId) as RecordedRequestRow[];
	} finally {
		closeSqliteDatabase(sqlite);
	}
	if (rows.length !== 1)
		throw new Error(
			rows.length === 0
				? `ModelCall ${input.modelCallId} has no recorded provider request; was models.debug.persist_raw_model_payloads on?`
				: `ModelCall ${input.modelCallId} has ${rows.length} recorded provider requests.`,
		);
	const row = rows[0] as RecordedRequestRow;
	const bytes = artifactBytes(row);
	const payload = JSON.parse(Buffer.from(bytes).toString("utf8")) as JsonValue;
	if (typeof payload !== "object" || payload === null || Array.isArray(payload) || payload.kind !== "request")
		throw new Error(`Artifact ${row.artifact_id} is not a provider request debug payload.`);
	const usage = parseUsage(row.usage_json);
	return frozenRequestFromBody({
		source: {
			kind: "session_artifact",
			db_path: input.dbPath,
			model_call_id: input.modelCallId,
			artifact_id: row.artifact_id,
		},
		provider_id: row.provider_id,
		model_id: row.model_id,
		body: payload.body ?? null,
		routing: {
			...(row.session_id ? { session_id: row.session_id } : {}),
			conversation_id: row.conversation_id,
			turn_id: row.turn_id,
		},
		...(usage ? { recorded_usage: usage } : {}),
		allowHostedTools: input.allowHostedTools,
	});
}

function artifactBytes(row: RecordedRequestRow): Uint8Array {
	let bytes: Uint8Array;
	if (row.storage_kind === "inline") {
		if (!row.inline_bytes) throw new Error(`Artifact ${row.artifact_id} has no inline bytes.`);
		bytes = Uint8Array.from(row.inline_bytes);
	} else {
		if (!row.storage_path) throw new Error(`Artifact ${row.artifact_id} has no file path.`);
		bytes = readFileSync(row.storage_path);
	}
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	if (bytes.byteLength !== row.size_bytes || sha256 !== row.sha256)
		throw new Error(`Artifact ${row.artifact_id} failed its size or SHA-256 check.`);
	return bytes;
}

function parseUsage(usageJson: string | null): FrozenRequest["recorded_usage"] {
	if (!usageJson) return undefined;
	const usage = JSON.parse(usageJson) as Record<string, unknown>;
	const pick = (key: string) => (typeof usage[key] === "number" ? (usage[key] as number) : undefined);
	const recorded = {
		...(pick("input_tokens") !== undefined ? { input_tokens: pick("input_tokens") } : {}),
		...(pick("cached_input_tokens") !== undefined ? { cached_input_tokens: pick("cached_input_tokens") } : {}),
	};
	return Object.keys(recorded).length ? recorded : undefined;
}
