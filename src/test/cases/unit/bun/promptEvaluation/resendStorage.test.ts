import { describe, expect, it } from "vitest";

import { HttpModelProviderAdapter, generateDurableModel, type ModelRequest } from "../../../../../model";
import {
	createStorageModelCallPersistence,
	ensureCaptainActorConversation,
	startTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { storageModelRequest } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { loadFrozenRequestFromSession } from "../../../../tooling/promptEvaluation/resendSession";

function startOwner(db: SessionDbHandle): void {
	ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_service" });
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: "item_service_input",
			conversation_id: "conversation_service",
			item_kind: "user_input",
			text_body: "Persist this model call through storage.",
		});
		createTurnInTx(tx, {
			turn_id: "turn_service",
			conversation_id: "conversation_service",
			input_item_id: input.item_id,
			actor_id: "actor_captain",
		});
	});
	startTurn(db, "turn_service");
}

function openAiRequest(instructionText: string): ModelRequest {
	const base = storageModelRequest();
	return {
		...base,
		model: { provider_id: "openai", model_id: "gpt-6.1-sol" },
		input: [
			{ kind: "instruction", role_hint: "system", layer: "base_instructions", priority: 0, text: instructionText },
			...base.input,
		],
		tools: [
			{
				id: "tool:file.read",
				description: "Read one file.",
				input_schema: { type: "object", properties: { path: { type: "string" } } },
				kind: "file",
			},
		],
	};
}

async function recordCall(
	db: SessionDbHandle,
	modelCallId: string,
	instructionText: string,
	persistProviderDebugPayloads: boolean,
): Promise<string> {
	let wireBody = "";
	const adapter = new HttpModelProviderAdapter({
		provider_id: "openai",
		api_key_env: "NIMBLINGS_OPENAI_API_KEY",
		liveProviderCalls: true,
		readEnv: () => "sk-test",
		fetch: async (ignoredUrl, init) => {
			wireBody = String(init?.body);
			return new Response(
				[
					'data: {"type":"response.output_text.delta","delta":"Done."}',
					"",
					'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":4321,"output_tokens":2,"total_tokens":4323,"input_tokens_details":{"cached_tokens":4000}}}}',
					"",
					"data: [DONE]",
					"",
				].join("\n"),
				{ status: 200 },
			);
		},
	});
	const response = await generateDurableModel({
		request: openAiRequest(instructionText),
		adapter,
		persistence: createStorageModelCallPersistence({ db }),
		persistProviderDebugPayloads,
		execution: { model_call_id: modelCallId, operation_id: modelCallId, session_id: "session_test" },
	});
	expect(response.status).toBe("completed");
	return wireBody;
}

describe("loading a recorded provider request from a Session", () => {
	it("returns the body byte-for-byte as it was sent, with the recorded input tokens", async () => {
		const db = await openTempSessionDb();
		startOwner(db);
		const wireBody = await recordCall(db, "model_call_resend", "Base rules.", true);

		const frozen = loadFrozenRequestFromSession({ dbPath: db.session.db_path, modelCallId: "model_call_resend" });
		expect(frozen.body_text).toBe(wireBody);
		expect(frozen).toMatchObject({
			source: { kind: "session_artifact", model_call_id: "model_call_resend" },
			provider_id: "openai",
			model_id: "gpt-6.1-sol",
			tool_ids: ["tool:file.read"],
			routing: { session_id: "session_test", conversation_id: "conversation_service", turn_id: "turn_service", origin: "session" },
			recorded_usage: { input_tokens: 4321, cached_input_tokens: 4000 },
		});
	});

	it("reads a request stored as an Artifact file and checks its SHA-256", async () => {
		const db = await openTempSessionDb();
		startOwner(db);
		// Bodies up to ARTIFACT_FILE_THRESHOLD_BYTES (1 MiB) stay inline; this one goes to a file.
		const wireBody = await recordCall(db, "model_call_large", `Large rules.\n${"x".repeat(1_200_000)}`, true);
		const storage = db.sqlite
			.prepare(
				`SELECT a.storage_kind FROM artifact_links l JOIN artifacts a ON a.artifact_id = l.artifact_id
				 WHERE l.operation_id = ? AND l.role = 'model.provider.request'`,
			)
			.get("model_call_large") as { storage_kind: string };
		expect(storage.storage_kind).toBe("file");
		expect(loadFrozenRequestFromSession({ dbPath: db.session.db_path, modelCallId: "model_call_large" }).body_text).toBe(
			wireBody,
		);
	});

	it("explains that nothing was recorded when the debug switch was off", async () => {
		const db = await openTempSessionDb();
		startOwner(db);
		await recordCall(db, "model_call_plain", "Base rules.", false);
		expect(() => loadFrozenRequestFromSession({ dbPath: db.session.db_path, modelCallId: "model_call_plain" })).toThrow(
			/persist_raw_model_payloads/,
		);
	});
});
