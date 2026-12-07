import { describe, expect, it } from "vitest";
import { postCaptainUserMessageRoute } from "../../../../../server";
import { createAINodeExecutionServices } from "../../../../../execution";
import type { ModelRequest } from "../../../../../model";
import {
	ensureTeammateConversation, ensureCaptainActorConversation, readCommandByClientIdSync,
	submitAgentDirectMessage, type SessionDbHandle,
} from "../../../../../storage";
import { createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { redesignFixture } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { SteerAdapter, steerCaptainContext, steerText } from "../../../../support/fixtures/steerRuntime.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const TEXT = "  INPUT_SHAPE_FIRST\nINPUT_SHAPE_SECOND  ";
const CONTENT = { parts: [{ type: "text" as const, text: "  INPUT_SHAPE_FIRST" }, { type: "text" as const, text: "INPUT_SHAPE_SECOND  " }] };

// Compare the actual adapter's input message, keeping content (including its absence) observable.
function message(requests: readonly ModelRequest[]) {
	const inputs = requests.at(-1)?.input.filter(item => item.text.includes("INPUT_SHAPE_FIRST"));
	expect(inputs).toHaveLength(1);
	const input = inputs![0]!;
	return { text: input.text, ...(input.content ? { content: input.content } : {}) };
}
function stored(db: SessionDbHandle, clientId: string) {
	const command = readCommandByClientIdSync(db, clientId)!;
	return db.sqlite.prepare("SELECT text_body,json_body FROM conversation_items WHERE item_id=?").get(command.input_item_id);
}

describe("pure-text page and API input parity at the real model boundary", () => {
	it("Captain preserves whitespace, stores one text shape and sends identical model input", async () => {
		const results = [];
		for (const page of [false, true]) {
			const db = await openTempSessionDb();
			const adapter = new SteerAdapter(() => steerText("done"));
			const ctx = await steerCaptainContext(db, adapter);
			try {
				const result = await postCaptainUserMessageRoute(ctx, { sessionId: ctx.sessionId }, {
					client_command_id: "shape_captain", payload: {
						...(page ? { input_content: CONTENT } : { message_text: TEXT }),
						conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
					},
				});
				expect(result.body.status).toBe("completed");
				results.push({ model: message(adapter.requests), stored: stored(db, "shape_captain") });
			} finally { await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); }
		}
		expect(results[1]).toEqual(results[0]);
		expect(results[1]).toEqual({ model: { text: TEXT }, stored: { text_body: TEXT, json_body: null } });
	});

	it("Teammate direct chat trims like its API and sends the same model input", async () => {
		const results = [];
		for (const page of [false, true]) {
			const db = await openTempSessionDb();
			ensureCaptainActorConversation(db);
			const adapter = new SteerAdapter(() => steerText("done"));
			const services = createAINodeExecutionServices({ db, adapter, model: { provider_id: adapter.id, model_id: "test" },
				ids: createDeterministicIdSource("input-shape"), teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")) });
			const owner = ensureTeammateConversation(db, { teammate_id: "reviewer" });
			try {
				submitAgentDirectMessage({ db, conversationId: owner.conversation_id, clientCommandId: "shape_teammate", text: TEXT, ...(page ? { inputContent: CONTENT } : {}) });
				await services.agentRuntime.drainReadyTurns();
				await services.agentRuntime.waitForIdle();
				results.push({ model: message(adapter.requests), stored: stored(db, "shape_teammate") });
			} finally { await services.agentRuntime.stop(); }
		}
		expect(results[1]).toEqual(results[0]);
		expect(results[1]).toEqual({ model: { text: TEXT.trim() }, stored: { text_body: TEXT.trim(), json_body: null } });
	});

	it("AINode queued reply trims like its API and sends the same model input", async () => {
		const results = [];
		for (const page of [false, true]) {
			const f = await redesignFixture(createGraphFixtureBuilder().start("start").aiNode("reader", { initial_prompt: "Wait for my message.", context_mode: "fresh" }).end("end").edge("in", "start", "reader").edge("out", "reader", "end").build(),
				(ignoredRequest, ordinal) => ordinal === 1 ? { plain_text: "Waiting." } : "done");
			try {
				const started = await f.start();
				await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
				const node = f.db.sqlite.prepare("SELECT node_run_id FROM node_runs WHERE graph_node_id='reader'").get() as { node_run_id: string };
				await f.services.executionControlService.submitAINodeUserMessage!({ nodeRunId: node.node_run_id, clientCommandId: "shape_ai", messageText: TEXT,
					...(page ? { inputContent: CONTENT } : {}), requestedBy: { actorId: "actor_captain" } });
				await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
				results.push({ model: message(f.adapter.requests), stored: stored(f.db, "shape_ai") });
			} finally { await f.services.agentRuntime.stop(); }
		}
		expect(results[1]).toEqual(results[0]);
		expect(results[1]).toEqual({ model: { text: TEXT.trim() }, stored: { text_body: TEXT.trim(), json_body: null } });
	});
});
