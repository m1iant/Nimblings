import { prepareSessionRuntimeStartup } from "../../../../../storage";
import { describe, expect, it } from "vitest";

import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { toolPatternIssueMessage } from "../../../../../core";
import { createAINodeExecutionServices } from "../../../../../execution";
import { parseGraphSnapshotDocumentStrict } from "../../../../../graph";
import { generateDurableModel, type ModelToolCall } from "../../../../../model";
import {
	applyQueuedCommand,
	completeToolInvocation,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	createStorageModelCallPersistence,
	ensureCaptainActorConversation,
	readGraphSnapshotPayload,
	readOperationDetailFacts,
	recoverSessionStartup,
	markFlowRunRunning,
	startNodeRun,
	startToolInvocation,
	startTurn,
	submitCommand,
} from "../../../../../storage";
import { validateAgentSpawnToolInput } from "../../../../../tools/builtins/agentSpawn";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("tool pattern authoring versus stored history", () => {
	it("atomically rejects both spawn calls in one real model response when one has an impossible MCP deny pattern", async () => {
		const db = await openTempSessionDb("session_pattern_batch");
		console.info(`WP34 item6 spawn batch database: ${db.session.db_path}`);
		const clock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 1 });
		const now = () => clock.tick();
		const captainConversation = ensureCaptainActorConversation(db, { conversation_id: "conversation_captain", created_at: now() });
		const command = submitCommand(db, {
			client_command_id: "client_pattern_batch", command_type: "captain.send_message",
			conversation_id: captainConversation.conversation_id, input: { text: "Delegate two independent checks." },
			server_ids: { command_id: "command_pattern_batch", input_item_id: "item_pattern_batch" }, now: now(),
		});
		expect(command.kind).toBe("accepted");
		applyQueuedCommand(db, "command_pattern_batch", { turn_id: "turn_pattern_batch" }, now());
		startTurn(db, "turn_pattern_batch", now());
		const services = createAINodeExecutionServices({
			db, ids: createDeterministicIdSource("pattern_batch"), now,
			model: { provider_id: "fake", model_id: "unused-child" }, adapter: new FakeProviderAdapter(),
			captainEffectivePolicy: createCaptainEffectivePolicy(),
		});
		try {
			const calls: ModelToolCall[] = [
				{ tool_call_id: "call_valid", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Review the first file." } },
				{ tool_call_id: "call_invalid", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Review the second file.", requested_ability_policy: { id: "old_short_name", mcp: { tools: { deny: ["search"] } } } } },
			];
			const spec = services.toolInvocationService.getSpec("tool:agent.spawn");
			if (!spec) throw new Error("Missing real Agent spawn handler");
			const provenance = {
				session_id: db.session.session_id, actor_id: captainConversation.actor_id,
				conversation_id: captainConversation.conversation_id, turn_id: "turn_pattern_batch", model_call_id: "model_pattern_batch",
			};
			const response = await generateDurableModel({
				request: {
					model: { provider_id: "fake", model_id: "spawn-source" },
					input: [{ kind: "history", role_hint: "user", layer: "owning_actor_history", text: "Delegate both checks in one reply.", priority: 7 }],
					tools: [{ id: spec.tool_id, description: spec.description, input_schema: spec.input_schema, kind: spec.kind }],
					provenance,
				},
				adapter: new FakeProviderAdapter({ scripts: [{ script_id: "two_spawns", events: calls.map(toolCall => ({ kind: "tool_call_completed", tool_call: toolCall })) }] }),
				persistence: createStorageModelCallPersistence({ db, now }),
				execution: { model_call_id: provenance.model_call_id, operation_id: provenance.model_call_id, owner_actor_id: captainConversation.actor_id },
			});
			expect(response.tool_calls).toHaveLength(2);
			const results = await services.toolInvocationService.invokeModelToolCallBatch((response.tool_calls ?? []).map(toolCall => ({
				tool_call: toolCall, surface: "captain_agent_tool_call" as const, provenance, effectivePolicy: createCaptainEffectivePolicy(),
			})));
			// Put the invalid-member assertion first: the pre-fix run must fail here, after real admission.
			expect(results[1]?.result).toMatchObject({ ok: false, error: { code: "tool_input_invalid" } });
			expect(results[1]?.result.error?.message).toContain("tool:agent.spawn requested_ability_policy is invalid:");
			expect(results[1]?.result.error?.message).toContain(toolPatternIssueMessage({ path: "$.requested_ability_policy.mcp.tools.deny[0]", pattern: "search", domain: "mcp" }));
			expect(results[0]?.result).toMatchObject({ ok: false, error: { code: "agent_spawn_batch_rejected" } });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM agent_spawns").get()).toEqual({ count: 0 });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM actors WHERE actor_kind='nimbling'").get()).toEqual({ count: 0 });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns WHERE parent_turn_id=?").get(provenance.turn_id)).toEqual({ count: 0 });
			expect(db.sqlite.prepare("SELECT source_model_call_id, operation_status FROM tool_invocations JOIN operations ON operation_id=tool_invocation_id ORDER BY tool_invocation_id").all())
				.toEqual([{ source_model_call_id: provenance.model_call_id, operation_status: "finished" }, { source_model_call_id: provenance.model_call_id, operation_status: "finished" }]);
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it("reads a stored short-name graph in node Operation details and the actual startup recovery after reopening", async () => {
		let db = await openTempSessionDb("session_pattern_history");
		console.info(`WP34 item6 historical snapshot database: ${db.session.db_path}`);
		const clock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 1 });
		const now = () => clock.tick();
		prepareSessionRuntimeStartup(db, now());
		const ability = { id: "legacy_tool_patterns", mcp: { tools: { deny: ["search"] } }, tools: { toolIds: { deny: ["file.read"] } } };
		const graph = createGraphFixtureBuilder()
			.start("start")
			.toolNode("legacy", { tool_name: "tool:test.echo", input: { text: "legacy" }, ability_request: ability })
			.end("end")
			.edge("start_legacy", "start", "legacy")
			.edge("legacy_end", "legacy", "end")
			.build();
		const snapshot = graphSnapshotDocument(graph);
		expect(parseGraphSnapshotDocumentStrict(snapshot)).toMatchObject({ ok: true });
		// Deliberately bypass new-authoring compilation, as a historical stored graph does.
		createGraphWithSnapshot(db, { graph_id: "graph_legacy", graph_snapshot_id: "snapshot_legacy", graph_json: snapshot, created_at: now() });
		createFlowRun(db, { flow_run_id: "flow_legacy", graph_snapshot_id: "snapshot_legacy", created_at: now() });
		markFlowRunRunning(db, "flow_legacy", now());
		createNodeRun(db, { node_run_id: "node_legacy", flow_run_id: "flow_legacy", graph_node_id: "legacy", status: "ready", created_at: now() });
		startNodeRun(db, "node_legacy", now());
		startToolInvocation(db, { tool_invocation_id: "tool_legacy", tool_id: "tool:test.echo", direct: { node_run_id: "node_legacy", input: { text: "legacy" } }, created_at: now() });
		completeToolInvocation(db, { tool_invocation_id: "tool_legacy", outcome: "success", result: { text: "legacy result" }, terminal_at: now() });
		// Settlement readies the owner; dispatch its continuation before the simulated host restart.
		startNodeRun(db, "node_legacy", now());
		db = await reopenTempSessionDb(db);
		const payload = await readGraphSnapshotPayload(db, "snapshot_legacy");
		expect(payload?.nodes.find(node => node.graph_node_id === "legacy")?.ability_request).toEqual(ability);
		await expect(readOperationDetailFacts(db, "tool_legacy")).resolves.toMatchObject({
			operation: { operation_status: "finished", outcome: "success" },
			toolInvocation: { graph_snapshot_id: "snapshot_legacy", graph_node_id: "legacy", node_run_id: "node_legacy", invocation_surface: "tool_node", result_json: { structured: { text: "legacy result" } } },
		});
		// The node is still running, so startup must visit readRunningNodeKinds and strictly parse its snapshot.
		expect(db.sqlite.prepare("SELECT status FROM node_runs WHERE node_run_id='node_legacy'").get()).toEqual({ status: "running" });
		prepareSessionRuntimeStartup(db, now());
		const recovery = recoverSessionStartup({ db, now });
		expect(recovery).toMatchObject({ interruptedNodeRunIds: [], interruptedFlowRunIds: ["flow_legacy"], crashedOperationIds: [] });
		expect(recovery.flowRunIds).toEqual([]);
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id='flow_legacy'").get()).toEqual({ status: "paused" });
		await expect(readOperationDetailFacts(db, "tool_legacy")).resolves.toMatchObject({ toolInvocation: { graph_snapshot_id: "snapshot_legacy", graph_node_id: "legacy" } });
	});

	it("keeps the Agent recovery parser compatible with old spawn arguments containing both short-name fields", () => {
		const input = { prompt: "Continue this already accepted child.", requested_ability_policy: { id: "legacy_spawn", mcp: { tools: { deny: ["search"] } }, tools: { toolIds: { deny: ["file.read"] } } } };
		expect(validateAgentSpawnToolInput(input)).toMatchObject(input);
	});
});
