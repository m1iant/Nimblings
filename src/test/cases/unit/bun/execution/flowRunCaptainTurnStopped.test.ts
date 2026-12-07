import { describe, expect, it } from "vitest";

import { createFlowRunAdmission } from "../../../../../execution/flowRuns/flowRunAdmission";
import {
	applyQueuedCommand,
	completeModelCall,
	completeToolInvocation,
	ensureCaptainActorConversation,
	startModelCall,
	startToolInvocation,
	startTurn,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";
import { createDeterministicClock, createGraphFixtureBuilder } from "../../../../support";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const STOPPED_MESSAGE = "The owning Captain Turn stopped before FlowRun admission.";

describe("a Captain graph.run whose Turn already stopped", () => {
	it.each(["exact", "selected"] as const)("is refused as captain_turn_stopped on the %s path", async (path) => {
		const db = await openTempSessionDb(`session_captain_stopped_${path}`);
		const clock = createDeterministicClock({ now: "2030-03-01T00:00:00.000Z", step_ms: 1 });
		const now = () => clock.tick();
		const captainConversation = ensureCaptainActorConversation(db, { conversation_id: "conversation_captain", created_at: now() });
		expect(
			submitCommand(db, {
				client_command_id: "client_captain_stopped",
				command_type: "captain.send_message",
				conversation_id: captainConversation.conversation_id,
				input: { text: "Run the Graph." },
				server_ids: { command_id: "command_captain_stopped", input_item_id: "item_captain_stopped" },
				now: now(),
			}).kind,
		).toBe("accepted");
		const turnId = "turn_captain_stopped";
		applyQueuedCommand(db, "command_captain_stopped", { turn_id: turnId }, now());
		startTurn(db, turnId, now());
		const version = `gv_captain_stopped_${path}`;
		await persistCompiledGraph(
			db,
			version,
			createGraphFixtureBuilder().start("start").end("end").edge("done", "start", "end").build(),
		);
		// Captain asked for graph.run, then its Turn ended before the Run was admitted.
		startModelCall(db, { model_call_id: "model_captain_stopped", turn_id: turnId, provider_id: "fake", model_id: "deterministic", created_at: now() });
		completeModelCall(db, {
			model_call_id: "model_captain_stopped",
			responses: [
				{
					item_kind: "tool_call",
					json_body: { model_tool_call_id: "call_run", tool_id: "tool:graph.run", arguments_json: { graph_id: testGraphIdForVersion(version) } },
				},
			],
			stop_reason: "tool_calls",
			terminal_at: now(),
		});
		const toolCall = db.sqlite
			.prepare("SELECT item_id FROM conversation_items WHERE item_kind='tool_call' AND json_extract(json_body,'$.model_tool_call_id')='call_run'")
			.get() as { item_id: string };
		startToolInvocation(db, {
			tool_invocation_id: "tool_captain_stopped",
			tool_id: "tool:graph.run",
			source: { model_call_id: "model_captain_stopped", tool_call_item_id: toolCall.item_id },
			created_at: now(),
		});
		db.transaction((tx) => transitionOperationRunningInTx(tx, "tool_captain_stopped", now()));
		completeToolInvocation(db, { tool_invocation_id: "tool_captain_stopped", outcome: "cancelled", terminal_at: now() });
		terminalizeTurn(db, { turn_id: turnId, status: "cancelled", terminal_at: now() });

		const admission = createFlowRunAdmission({ db, now });
		const clientCommandId = `captain_run_${turnId}_model_captain_stopped_call_run`;
		const requestedBy = { actorId: captainConversation.actor_id, turnId };
		const result =
			path === "exact"
				? await admission.startExactFlowRun({ graphVersionId: version, clientCommandId, requestedBy })
				: await admission.startSelectedFlowRun({ graphId: testGraphIdForVersion(version), clientCommandId, requestedBy });
		expect(result).toMatchObject({
			status: "rejected",
			rejection: { code: "captain_turn_stopped", message: STOPPED_MESSAGE },
		});
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get()).toEqual({ n: 0 });
	});
});
