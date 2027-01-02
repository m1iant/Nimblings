import { describe, expect, it } from "vitest";
import { readSessionPage, createInMemoryServerPushBus, type AppServerContext } from "../../../../../server";
import { checkCaptainReminders, disposeCaptainReminderWatch } from "../../../../../server/runtime/reminderWatch";
import { postArchivedItemsRoute } from "../../../../../server/sessions/archivedItems";
import { readSessionBackgroundAgents } from "../../../../../server/sessions/sessionBackgroundAgents";
import { applyQueuedCommand, submitCommand, markFlowRunRunning, createFlowRun, createGraphWithSnapshot, spawnAgentChild, submitSessionStop, cancelAgentSpawnNotifyChild, readCaptainFlowRunWatchSync, startTurn } from "../../../../../storage";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { openIdleWorld, CAPTAIN_HANDLE, addTeammate, addTurn, startTool, finishTool, spawnNotifyChild, startAsyncShell, endChild } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { makeScene, finishCaller } from "../../../../support/fixtures/storage/noticeRuleMatrix";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { createAINodeTurn, createNodeRun, startNodeRun } from "../../../../../storage";
import { readConversationRoomSync } from "../../../../../storage/conversations/conversationRoom";

describe("Session background read supplies shared page metadata", () => {
	it("describes a user-interrupted node as waiting for a reply while a result remains owed", async () => {
		const scene = await makeScene("reminder", "teammate"); scene.end(); finishCaller(scene);
		const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reader" }] } }).start("start").aiNode("ai", { context_mode: "fresh", initial_prompt: "Work", teammate_ref: { teammateId: "reader" } }).end("end").edge("in", "start", "ai").edge("out", "ai", "end").build();
		createGraphWithSnapshot(scene.world.db, { graph_id: "graph-node", graph_snapshot_id: "snapshot-node", graph_json: graphSnapshotDocument(graph), created_at: scene.world.tick() });
		createFlowRun(scene.world.db, { flow_run_id: "flow-node", graph_snapshot_id: "snapshot-node", created_at: scene.world.tick() }); markFlowRunRunning(scene.world.db, "flow-node", scene.world.tick());
		createNodeRun(scene.world.db, { node_run_id: "node-ai", flow_run_id: "flow-node", graph_node_id: "ai", status: "ready", created_at: scene.world.tick() }); startNodeRun(scene.world.db, "node-ai", scene.world.tick());
		createAINodeTurn(scene.world.db, { node_run_id: "node-ai", prompt: "Work", teammate_id: "reader", turn_id: "node-turn", created_at: scene.world.tick() });
		startTurn(scene.world.db, "node-turn", scene.world.tick());
		const interrupted = submitCommand(scene.world.db, { command_type: "conversation.interrupt", client_command_id: "interrupt-node", conversation_id: scene.owner.conversationId, expected_turn_id: "node-turn", now: scene.world.tick() });
		expect(interrupted, JSON.stringify(interrupted)).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		expect(readConversationRoomSync(scene.world.db, scene.owner.conversationId)).toMatchObject({ kind: "waiting_reply", waiting_reason: "user_interrupt" });
		const page = await readSessionPage({ db: scene.world.db, sessionId: scene.world.db.session.session_id } as AppServerContext);
		expect(page.background_work?.notices).toEqual([expect.objectContaining({ state: "owed", reasons: expect.arrayContaining([expect.objectContaining({ kind: "node_room", room_state: "waiting_reply" })]) })]);
	});
	it.each(["user_run", "captain_graph_run"] as const)("preserves the existing %s command classification", async kind => {
		const world = await openIdleWorld();
		createGraphWithSnapshot(world.db, { graph_id: "g", graph_snapshot_id: "snapshot", graph_json: graphSnapshotDocument(createGraphFixtureBuilder().start("s").end("e").edge("edge", "s", "e").build()), created_at: world.tick() });
		const submitted = submitCommand(world.db, { command_type: "graph.run", client_command_id: kind === "user_run" ? "user-click" : "captain_run_stored-origin", graph_id: "g", graph_snapshot_id: "snapshot", now: world.tick() });
		if (submitted.kind !== "accepted") throw new Error("Run not accepted");
		expect(applyQueuedCommand(world.db, submitted.command.command_id, { flow_run_id: "new-flow" }, world.tick()).status).toBe("applied");
		expect(await readSessionPage({ db: world.db, sessionId: world.db.session.session_id } as AppServerContext)).toMatchObject({ background_work: { flows: [expect.objectContaining({ flow_run_id: "new-flow", started_by: kind })] } });
	});
	it("publishes a Session read invalidation even when a fired reminder stays held and opens no Turn", async () => {
		const scene = await makeScene("reminder", "captain");
		submitSessionStop(scene.world.db, { kind: "stop", client_command_id: "hold-reminder", requested_by: { kind: "user" }, now: scene.world.tick() });
		const bus = createInMemoryServerPushBus(), subscription = bus.subscribe({ sessionId: scene.world.db.session.session_id });
		const context = { db: scene.world.db, sessionId: scene.world.db.session.session_id, serverPushBus: bus, now: () => "2030-01-01T01:00:00.000Z" } as AppServerContext;
		try {
			expect(checkCaptainReminders(context)).toHaveLength(1);
			expect(subscription.pendingCount).toBeGreaterThan(0);
			const push = (await subscription.next()).value;
			expect(push).toMatchObject({ kind: "target_updated", read_model_hints: expect.arrayContaining([{ kind: "session_page", session_id: context.sessionId }]) });
		} finally { disposeCaptainReminderWatch(context); await subscription.return?.(); }
	});
	it("lists a pending reminder with its actual owner and source tool coordinates", async () => {
		const scene = await makeScene("reminder", "teammate"); finishCaller(scene);
		const page = await readSessionPage({ db: scene.world.db, sessionId: scene.world.db.session.session_id } as AppServerContext);
		expect(page).toMatchObject({ background_work: { reminders: [expect.objectContaining({ reminder_id: "tool_reminder", note: "check", state: "pending", owner: { kind: "teammate", teammate_id: "reader", conversation_id: scene.owner.conversationId }, origin: expect.objectContaining({ operation_id: "tool_reminder", turn_id: scene.caller, item_id: "call_reminder" }) })], flows: [], notices: [] } });
	});
	it("exposes the executing Teammate separately from the Captain caller", async () => {
		const world = await openIdleWorld(), child = addTeammate(world, "executor");
		const caller = addTurn(world, CAPTAIN_HANDLE, "captain-delegates"), tool = startTool(world, caller, "delegate", "tool:agent.spawn", { task: "Audit", mode: "background" });
		spawnAgentChild(world.db, { agent_spawn_id: tool, child_actor_id: child.actorId, child_turn_id: "turn_delegated", child_input_item_id: "item_delegated", input: { text: "Audit the dependency licenses" }, mode: "background", created_at: world.tick() });
		finishTool(world, tool);
		const agents = await readSessionBackgroundAgents({ db: world.db, sessionId: world.db.session.session_id } as AppServerContext);
		expect(agents).toEqual([expect.objectContaining({ child_teammate_id: "executor", task_text: "Audit the dependency licenses", owner: expect.objectContaining({ kind: "captain" }) })]);
	});
	it("keeps an old ended spawn with unresolved cleanup outside the limited ended history", async () => {
		const world = await openIdleWorld(), caller = addTurn(world, CAPTAIN_HANDLE, "many-tasks");
		const oldest = spawnNotifyChild(world, CAPTAIN_HANDLE, caller, "oldest");
		startTurn(world.db, oldest.childTurnId, world.tick());
		const shell = startAsyncShell(world, oldest.childTurnId, "leftover");
		cancelAgentSpawnNotifyChild(world.db, { agent_spawn_id: oldest.agentSpawnId, stopped_by: { kind: "captain" }, terminal_at: world.tick() });
		for (let i = 0; i < 21; i++) { const child = spawnNotifyChild(world, CAPTAIN_HANDLE, caller, `ended-${i}`); endChild(world, child.childTurnId); }
		const context = { db: world.db, sessionId: world.db.session.session_id, shellProcessController: { snapshot: (id: string) => id === shell.processRef ? {} : undefined } } as AppServerContext;
		const agents = await readSessionBackgroundAgents(context);
		expect(agents).toHaveLength(21);
		expect(agents[0]).toMatchObject({ agent_spawn_id: oldest.agentSpawnId, can_stop: true, unsettled_process_refs: [shell.processRef] });
		const change = { kind: "nimbling", id: oldest.agentSpawnId, archived: true } as const;
		expect(postArchivedItemsRoute(context, context, change).http_status).toBe(409);
		const settled = { ...context, shellProcessController: undefined };
		expect(postArchivedItemsRoute(settled, settled, change).http_status).toBe(200);
		expect(await readSessionBackgroundAgents(settled)).toContainEqual(expect.objectContaining({ agent_spawn_id: oldest.agentSpawnId, can_stop: false }));
		expect(postArchivedItemsRoute(settled, settled, { ...change, archived: false }).http_status).toBe(200);
		expect(await readSessionBackgroundAgents(settled)).toHaveLength(20);
	});
	it("labels a real failed-Flow restart separately from a user Run", async () => {
		const world = await openIdleWorld();
		createGraphWithSnapshot(world.db, { graph_id: "g", graph_snapshot_id: "snapshot", graph_json: graphSnapshotDocument(createGraphFixtureBuilder().start("s").end("e").edge("edge", "s", "e").build()), created_at: world.tick() });
		createFlowRun(world.db, { flow_run_id: "failed", graph_snapshot_id: "snapshot", created_at: world.tick() }); markFlowRunRunning(world.db, "failed", world.tick());
		terminalizeFlowRun(world.db, { flow_run_id: "failed", status: "failed", terminal_at: world.tick() });
		expect(submitCommand(world.db, { command_type: "flow.restart", flow_run_id: "failed", client_command_id: "restart", server_ids: { flow_run_id: "fresh" }, now: world.tick() })).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		expect(await readSessionPage({ db: world.db, sessionId: world.db.session.session_id } as AppServerContext)).toMatchObject({ background_work: { flows: [expect.objectContaining({ flow_run_id: "fresh", started_by: "restart" })] } });
	});
	it("excludes a Flow while Captain is actually waiting in its original graph.run call", async () => {
		const world = await openIdleWorld(), turn = addTurn(world, CAPTAIN_HANDLE, "waiting"), tool = startTool(world, turn, "wait-run", "tool:graph.run", { graph_id: "g" });
		createGraphWithSnapshot(world.db, { graph_id: "g", graph_snapshot_id: "snapshot", graph_json: graphSnapshotDocument(createGraphFixtureBuilder().start("s").end("e").edge("edge", "s", "e").build()), created_at: world.tick() });
		const submitted = submitCommand(world.db, { command_type: "graph.run", client_command_id: `captain_run_${turn}_model_wait-run_model_wait-run_call`, graph_id: "g", graph_snapshot_id: "snapshot", now: world.tick() });
		if (submitted.kind !== "accepted") throw new Error("Run not accepted");
		expect(applyQueuedCommand(world.db, submitted.command.command_id, { flow_run_id: "watched" }, world.tick()).status).toBe("applied");
		expect(readCaptainFlowRunWatchSync(world.db, "watched").live).toBe(true);
		expect(await readSessionPage({ db: world.db, sessionId: world.db.session.session_id } as AppServerContext)).toMatchObject({ background_work: { flows: [] } });
		finishTool(world, tool, { flow_run_id: "watched", execution_phase: "attention" });
		expect(await readSessionPage({ db: world.db, sessionId: world.db.session.session_id } as AppServerContext)).toMatchObject({ background_work: { flows: [expect.objectContaining({ flow_run_id: "watched", started_by: "captain_graph_run" })] } });
	});
	it("does not label a Flow with no command provenance as a user-clicked Run", async () => {
		const world = await openIdleWorld();
		createGraphWithSnapshot(world.db, { graph_id: "g", graph_snapshot_id: "snapshot", graph_json: graphSnapshotDocument(createGraphFixtureBuilder().start("s").end("e").edge("edge", "s", "e").build()), created_at: world.tick() });
		createFlowRun(world.db, { flow_run_id: "flow", graph_snapshot_id: "snapshot", created_at: world.tick() }); markFlowRunRunning(world.db, "flow", world.tick());
		expect(await readSessionPage({ db: world.db, sessionId: world.db.session.session_id } as AppServerContext)).toMatchObject({ background_work: { flows: [expect.objectContaining({ flow_run_id: "flow", started_by: "unknown", recipient: { kind: "captain", conversation_id: "conversation_captain" } })] } });
	});
});
