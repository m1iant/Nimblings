import { describe, expect, it } from "vitest";
import { HttpModelProviderAdapter, generateDurableModel } from "../../../../../model";
import { createStorageModelCallPersistence, ensureCaptainActorConversation, startTurn } from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { recordModelRequestDiagnosticsInTx } from "../../../../../storage/operations/modelCallPersistence";
import { storageModelRequest } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("durable provider request fingerprints", () => {
	it("persists actual failed-request diagnostics without raw debug artifacts, bounds duplicates and survives reopen", async () => {
		let db = await openTempSessionDb();
		ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_service" });
		db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, { item_id: "diagnostic_input", conversation_id: "conversation_service", item_kind: "user_input", text_body: "Diagnose transport" });
			createTurnInTx(tx, { turn_id: "turn_service", conversation_id: "conversation_service", input_item_id: item.item_id, actor_id: "actor_captain" });
		});
		startTurn(db, "turn_service");
		const base = createStorageModelCallPersistence({ db });
		let fetchCalls = 0;
		const response = await generateDurableModel({ request: { ...storageModelRequest(), model: { provider_id: "openai", model_id: "gpt-6.1-sol" } }, execution: { model_call_id: "call_diagnostic" },
			adapter: new HttpModelProviderAdapter({ provider_id: "openai", api_key_env: "FIXTURE", readEnv: () => "private-secret", liveProviderCalls: true,
				fetch: async () => { fetchCalls++; return new Response("busy", { status: 503, headers: { "x-request-id": "request_failed" } }); } }),
			persistence: { allocateIds: (value) => base.allocateIds(value), writeArtifact: (value) => base.writeArtifact(value),
				async appendEvent(event) {
					await base.appendEvent(event);
					if (event.event_type === "model.model_call.request_diagnostics") await base.appendEvent(event);
				} },
		});
		expect(response.status).toBe("failed");
		expect(fetchCalls).toBe(1);
		const rows = db.sqlite.prepare("SELECT payload_json FROM events WHERE operation_id='call_diagnostic' AND event_type='model_call.request_diagnostics' ORDER BY event_seq").all() as Array<{ payload_json: string }>;
		expect(rows).toHaveLength(2);
		expect(JSON.parse(rows[0].payload_json)).toMatchObject({ phase: "request" });
		expect(JSON.parse(rows[1].payload_json)).toMatchObject({ phase: "response", status: 503, request_id: "request_failed" });
		expect(JSON.stringify(rows)).not.toContain("private-secret");
		expect(db.sqlite.prepare("SELECT COUNT(*) count FROM artifacts").get()).toEqual({ count: 0 });
		// A late duplicate after terminal cannot grow retained evidence or resurrect the call.
		db.transaction((tx) => recordModelRequestDiagnosticsInTx(tx, { model_call_id: "call_diagnostic", diagnostics: JSON.parse(rows[0].payload_json) }));
		db = await reopenTempSessionDb(db);
		expect(db.sqlite.prepare("SELECT COUNT(*) count FROM events WHERE event_type='model_call.request_diagnostics'").get()).toEqual({ count: 2 });
	});
});
