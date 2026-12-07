import { describe, expect, it } from "vitest";

import { estimateModelRequestProjectContextTokens } from "../../../../../modelContext";
import { generateDurableModel, type ModelProviderAdapter, type ModelRequest } from "../../../../../model";
import {
	createStorageModelCallPersistence,
	ensureCaptainActorConversation,
	projectedContextTokens,
	readConversationContextLedger,
	readTurnContextLedger,
	startTurn,
} from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { storageModelRequest } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

type Usage = { input_tokens: number; output_tokens: number; total_tokens: number };

function usageAdapter(usage: Usage): ModelProviderAdapter {
	return {
		id: "ledger-fixture",
		capabilities: () => ({}),
		async *stream() {
			yield { kind: "text_delta", text: "Done." } as const;
			yield { kind: "completed", response: { status: "completed", assistant_text: "Done.", usage } } as const;
		},
	};
}

describe("conversation context ledger", () => {
	it("records the project-instruction size beside real usage and never uses a compaction call as the ledger", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_service" });
		db.transaction((tx) => {
			const input = appendAcceptedItemInTx(tx, {
				item_id: "item_service_input", conversation_id: "conversation_service",
				item_kind: "user_input", text_body: "Persist this model call through storage.",
			});
			createTurnInTx(tx, { turn_id: "turn_service", conversation_id: "conversation_service", input_item_id: input.item_id, actor_id: "actor_captain" });
		});
		startTurn(db, "turn_service");
		const request: ModelRequest = {
			...storageModelRequest(),
			input: [
				{ kind: "context", role_hint: "user", layer: "session_project_context", priority: 2, title: "AGENTS.md",
					text: "Project rule: keep results verified. ".repeat(40) },
				...storageModelRequest().input,
			],
		};
		await generateDurableModel({ request, adapter: usageAdapter({ input_tokens: 900, output_tokens: 20, total_tokens: 920 }),
			persistence: createStorageModelCallPersistence({ db }),
			execution: { model_call_id: "model_call_work", operation_id: "model_call_work", session_id: "session_test" } });

		const ledger = readTurnContextLedger(db, "turn_service");
		const projectContextTokens = estimateModelRequestProjectContextTokens(request);
		expect(projectContextTokens).toBeGreaterThan(300);
		expect(ledger).toMatchObject({
			model_call_id: "model_call_work", turn_id: "turn_service", total_tokens: 920,
			estimated_project_context_tokens: projectContextTokens,
		});
		expect(readConversationContextLedger(db, "conversation_service")).toEqual(ledger);

		// A later compaction call reports usage too, but its request is the summary prompt rather than the
		// working context the next request extends, so both readers keep pointing at the work call.
		await generateDurableModel({ request: storageModelRequest(), adapter: usageAdapter({ input_tokens: 5_000, output_tokens: 50, total_tokens: 5_050 }),
			persistence: createStorageModelCallPersistence({ db }),
			execution: { model_call_id: "model_call_work_context_compaction_1", operation_id: "model_call_work_context_compaction_1", session_id: "session_test" } });
		expect(readTurnContextLedger(db, "turn_service")?.model_call_id).toBe("model_call_work");
		expect(readConversationContextLedger(db, "conversation_service")?.model_call_id).toBe("model_call_work");

		// Real usage extends by the calibrated additions; without a usable ledger the caller's full estimate decides once.
		if (!ledger) throw new Error("Expected a ledger");
		const scale = Math.min(3, Math.max(1 / 3, ledger.calibration ?? 1));
		expect(projectedContextTokens({ ledger, modelId: "deterministic", addedTokens: 100,
			fullEstimateTokens: () => { throw new Error("the full estimate is not needed with real usage"); } }))
			.toEqual({ tokens: 920 + Math.ceil(100 * scale), basis: "real_usage" });
		let estimates = 0;
		expect(projectedContextTokens({ ledger: undefined, modelId: "deterministic", addedTokens: 100,
			fullEstimateTokens: () => { estimates += 1; return 4_321; } })).toEqual({ tokens: 4_321, basis: "estimate" });
		expect(estimates).toBe(1);
	});
});
