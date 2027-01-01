import { describe, expect, it } from "vitest";
import * as storage from "../../../../../storage";
import { readQueuedApplicationBlock, readCaptainFlowRunQueueBlock } from "../../../../../storage/sessions/runtimeAdmissionRules";
import { interruptSettledTurnForRecovery } from "../../../../../storage/conversations/turnWriter";
import { admissionScene, addAdmissionFlow, addAdmissionGraph, type AdmissionCaller } from "../../../../support/fixtures/storage/admissionRuleMatrix";
import { addTeammate, addTurn, finishTurn, openIdleWorld, startTool } from "../../../../support/fixtures/storage/teammateIdleFixture";

// Independent business expectations. No frozen reader, SQL trace or source-text assertion.
const callers: Array<{ who: AdmissionCaller; active: boolean; shell?: string; spawn?: string; named: boolean }> = [
	{ who: "captain", active: false, named: true }, { who: "captain", active: true, named: true },
	{ who: "teammate", active: false, named: true },
	{ who: "teammate", active: true, shell: "flow_running", spawn: "flow_running", named: true },
	{ who: "ordinary", active: false, shell: "ordinary_actor", spawn: "unavailable", named: false },
	{ who: "ordinary", active: true, shell: "ordinary_actor", spawn: "unavailable", named: false },
	{ who: "nimbling", active: false, shell: "nimbling", spawn: "nimbling", named: false },
	{ who: "nimbling", active: true, shell: "nimbling", spawn: "nimbling", named: false },
	{ who: "node", active: true, shell: "graph_node", spawn: "graph_node", named: false },
	{ who: "node_child_teammate", active: true, shell: "graph_node", spawn: "graph_node", named: false },
	{ who: "unknown", active: false, spawn: "unavailable", named: false },
	{ who: "unknown", active: true, spawn: "unavailable", named: false },
];
describe("background admission by actual caller and invocation surface", () => {
	for (const row of callers) for (const surface of ["agent_tool_call", "ai_node_tool_call", "tool_node", "shell_node"] as const)
		it(`${row.who}/Flow=${row.active}/${surface}: explicit complete denial reasons`, async () => {
			const s = await admissionScene(row.who, row.active);
			const caller = { turnId: s.turnId, actorId: s.actorId, surface };
			expect(storage.backgroundShellCallerDenialReason(s.world.db, caller)).toEqual(surface === "agent_tool_call" ? row.shell : "graph_node");
			expect(storage.backgroundSpawnCallerDenialReason(s.world.db, caller)).toEqual(surface === "agent_tool_call" ? row.spawn : "graph_node");
			expect(storage.namedToolCallerAllowed(s.world.db, s.turnId)).toBe(row.named);
		});
	for (const who of ["captain", "node"] as const) for (const target of ["reserved", "free"] as const)
		it(`${who} spawning ${target}: reservation is distinct from background eligibility`, async () => {
			const s = await admissionScene(who, true);
			addTeammate(s.world, "reserved"); addTeammate(s.world, "free");
			const expected = {
				captain: {
					reserved: { code: "teammate_reserved_by_flow", message: "Teammate reserved is taken by Flow flow_admission (running) until it ends, so it cannot take a new task. Nothing was started. Wait for the Flow to end, or Stop the Flow first, then spawn again; to do the work now, use another Teammate or start a Nimbling (omit target)." },
					free: undefined,
				},
				node: {
					reserved: undefined,
					free: { code: "teammate_not_bound_to_graph", message: "Teammate free is not bound to this Flow's graph (flow_admission), so a node cannot hand work to it. Nothing was started. Use a Teammate the graph binds (reserved), start a Nimbling (omit target), or do the work in this node." },
				},
			}[who][target];
			expect(storage.spawnTargetReservationDenial(s.world.db, { turnId: s.turnId, target: { kind: "teammate", teammate_id: target } })).toEqual(expected);
		});
});

describe("Graph delegation chain", () => {
	it.each(["named", "ordinary", "actor", "self", "second hop", "ordinary descendant"] as const)("%s targeting a Teammate", async (shape) => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const { db, tick } = world;
		const flow = addAdmissionFlow(world, ["reader", "reviewer"]);
		const reviewer = addTeammate(world, "reviewer");
		const node = storage.createNodeRun(db, { flow_run_id: flow, graph_node_id: "work", status: "ready", created_at: tick() });
		storage.startNodeRun(db, node.node_run_id, tick());
		const ordinary = shape === "ordinary" || shape === "second hop";
		const turn = storage.createAINodeTurn(db, { node_run_id: node.node_run_id, prompt: "work", created_at: tick(),
			...(ordinary ? { parent_actor_id: "actor_captain" } : { teammate_id: "reader" }) });
		let turnId = turn.turn_id;
		if (shape === "second hop" || shape === "ordinary descendant") {
			if (turn.status === "queued") storage.startTurn(db, turnId, tick());
			const reader = shape === "second hop" ? addTeammate(world, "reader") : {
				actorId: storage.createActorConversation(db, { actor_kind: "ordinary", parent_actor_id: turn.actor_id!, created_at: tick() }).actor_id,
			};
			const tool = startTool(world, turnId, "first", "tool:agent.spawn", { prompt: "work", target: shape === "second hop" ? { kind: "teammate", teammate_id: "reader" } : { kind: "agent", actor_id: reader.actorId } });
			const spawn = storage.spawnAgentChild(db, { agent_spawn_id: tool, child_actor_id: reader.actorId, child_turn_id: "reader_turn",
				child_input_item_id: "reader_input", input: { text: "work" }, mode: "foreground", created_at: tick() });
			if (spawn.kind !== "spawned") throw new Error(spawn.code);
			turnId = spawn.child_turn_id;
			storage.startTurn(db, turnId, tick());
		}
		const denial = storage.spawnTargetReservationDenial(db, { turnId, target: shape === "actor"
			? { kind: "agent", actor_id: reviewer.actorId } : { kind: "teammate", teammate_id: shape === "self" ? "reader" : "reviewer" } });
		if (shape === "ordinary" || shape === "self") expect(denial).toBeUndefined();
		else expect(denial).toMatchObject({ code: "teammate_spawn_forbidden_in_graph", message: expect.stringContaining("foreground Nimbling") });
	});
});

const captainMessageRefusal = { kind: "rejected", code: "conversation_stale", message: "Captain Conversation is missing or closed." } as const;
const aiNodeMessageRefusal = { kind: "rejected", code: "conversation_stale", message: "AINode Conversation is missing or closed." } as const;
const messageRecipients: Array<{ who: AdmissionCaller; captain: typeof captainMessageRefusal | undefined; aiNode: typeof aiNodeMessageRefusal | undefined }> = [
	{ who: "captain", captain: undefined, aiNode: aiNodeMessageRefusal },
	{ who: "teammate", captain: captainMessageRefusal, aiNode: undefined },
	{ who: "ordinary", captain: captainMessageRefusal, aiNode: aiNodeMessageRefusal },
	// Approved B change: Nimbling chat uses the real queue; the retired reference rejected it as AINode-stale.
	{ who: "nimbling", captain: captainMessageRefusal, aiNode: undefined },
	{ who: "node", captain: captainMessageRefusal, aiNode: undefined },
	{ who: "node_child_teammate", captain: captainMessageRefusal, aiNode: undefined },
	{ who: "unknown", captain: captainMessageRefusal, aiNode: aiNodeMessageRefusal },
];
describe("message acceptance by recipient and Pause state", () => {
	for (const row of messageRecipients) for (const paused of [false, true]) for (const commandType of ["captain.send_message", "ainode.send_message"] as const)
		it(`${row.who}/paused=${paused}/${commandType}: exact admission and atomic refusal`, async () => {
			const s = await admissionScene(row.who, row.who === "node" || row.who === "node_child_teammate"), { db } = s.world;
			if (paused) expect(storage.submitCommand(db, { command_type: "session.pause", client_command_id: "pause",
				expected_control_sequence: 0, now: s.world.tick() }).kind).toBe("accepted");
			expect(storage.readSessionExecutionStateSync(db).status).toBe(paused ? "paused" : "running");
			const rows = () => ({ commands: db.sqlite.prepare("SELECT command_id FROM commands ORDER BY rowid").all(),
				inputs: db.sqlite.prepare("SELECT item_id FROM conversation_items ORDER BY rowid").all() });
			const before = rows(), conversationId = s.owner?.conversationId ?? "missing";
			const result = storage.submitCommand(db, { command_type: commandType, client_command_id: "message_admission",
				conversation_id: conversationId, input: { text: "accepted work" },
				server_ids: { command_id: "command_message_admission", input_item_id: "item_message_admission" }, now: s.world.tick() });
			const refusal = commandType === "captain.send_message" ? row.captain : row.aiNode;
			if (refusal) {
				expect(result).toEqual(refusal);
				expect(rows()).toEqual(before);
			} else {
				expect(result.kind).toBe("accepted");
				if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
				expect(result.command).toMatchObject({ command_id: "command_message_admission", command_type: commandType,
					target_conversation_id: conversationId, queue_scope: `conversation:${conversationId}`,
					input_item_id: "item_message_admission", status: "queued", applied_turn_id: null });
				expect(rows()).toEqual({ commands: [...before.commands, { command_id: "command_message_admission" }],
					inputs: [...before.inputs, { item_id: "item_message_admission" }] });
				expect(db.sqlite.prepare("SELECT conversation_id,text_body FROM conversation_items WHERE item_id='item_message_admission'").get())
					.toEqual({ conversation_id: conversationId, text_body: "accepted work" });
			}
		});
});

type Gate = "allow" | "busy" | "active" | "paused" | "kill" | "held" | "pending";
const graphCases: Array<{ name: string; busy?: boolean; active?: boolean; pause?: boolean; kill?: boolean; held?: boolean; pending?: boolean; first: Gate; queue: Gate }> = [
	{ name: "idle", first: "allow", queue: "allow" },
	{ name: "busy", busy: true, first: "busy", queue: "allow" },
	{ name: "active", active: true, first: "active", queue: "allow" },
	{ name: "busy-active", busy: true, active: true, first: "busy", queue: "allow" },
	{ name: "held", held: true, first: "held", queue: "held" },
	{ name: "pending", pending: true, first: "pending", queue: "pending" },
	{ name: "paused", pause: true, first: "paused", queue: "paused" },
	{ name: "paused-held", pause: true, held: true, first: "paused", queue: "paused" },
	{ name: "pending-held", pending: true, held: true, first: "held", queue: "held" },
	{ name: "active-pending", active: true, pending: true, first: "active", queue: "pending" },
	{ name: "busy-active-paused-held", busy: true, active: true, pause: true, held: true, first: "busy", queue: "paused" },
	{ name: "kill", kill: true, first: "kill", queue: "kill" },
	{ name: "paused-kill", pause: true, kill: true, first: "paused", queue: "paused" },
	{ name: "active-then-kill", active: true, kill: true, first: "kill", queue: "kill" },
];
function manage(db: storage.SessionDbHandle, scope: string, commandType: "queue.hold" | "queue.release", now: string) {
	const result = storage.submitQueueManagementCommand(db, { command_type: commandType, client_command_id: `${commandType}_${now}`, queue_scope: scope,
		expected_snapshot_event_seq: storage.readCommandQueueStateSync(db, scope).snapshot_event_seq, now });
	if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
	return result.command;
}
describe("Captain Graph admission priority has fourteen explicit outcomes", () => {
	for (const row of graphCases) it(row.name, async () => {
		const s = await admissionScene("captain", !!row.active), { db } = s.world;
		if (!row.active) addAdmissionGraph(s.world);
		const owner = row.busy ? addTeammate(s.world, "reserved") : undefined;
		if (owner) addTurn(s.world, owner, "busy_teammate");
		if (row.pending) expect(storage.submitCommand(db, { command_type: "graph.run", client_command_id: "pending", graph_id: "graph_admission", now: s.world.tick() }).kind).toBe("accepted");
		if (row.held) manage(db, "session:flow", "queue.hold", s.world.tick());
		if (row.pause) expect(storage.submitCommand(db, { command_type: "session.pause", client_command_id: "pause", expected_control_sequence: 0, now: s.world.tick() }).kind).toBe("accepted");
		if (row.kill) expect(storage.submitSessionStop(db, { kind: "kill", client_command_id: "kill", requested_by: { kind: "user" }, now: s.world.tick() }).kind).toBe("applied");
		const expected: Record<Gate, unknown> = {
			allow: undefined,
			busy: { code: "flow_teammates_busy", message: `The Run was not started: 1 Teammate this Graph binds is not idle (reserved). No FlowRun was created.\n- Teammate reserved | turn_running | turn_busy_teammate | Turn turn_busy_teammate (conversation ${owner?.conversationId}) is running. To clear it: wait for that Turn to finish, or Stop it.\nWait until they are idle or clear the listed objects, then Run again. To retry later without polling, set a reminder.` },
			active: { code: "active_flow_run_exists", activeFlowRunId: "flow_admission", activeGraphVersionId: s.flowId ? storage.readFlowRunSync(db, s.flowId)!.graph_version_id : undefined,
				message: "Flow flow_admission is still active, so this FlowRun was not accepted: nothing was started and nothing will start later. Call graph.run again after that Flow has ended (a reminder can wake you), or stop it first." },
			paused: { code: "session_paused", message: "The Session is paused, so this FlowRun was not accepted: nothing was started and nothing will start later. Call graph.run again after the user has continued the Session." },
			kill: { code: "session_kill_in_progress", message: "A Session Kill is still cleaning up, so this FlowRun was not accepted: nothing was started and nothing will start later. Call graph.run again after it has finished." },
			held: { code: "flow_queue_held", message: "The Run queue is held (a Stop, a Kill or the user holds it), so this FlowRun was not accepted: nothing was started and nothing will start later. The user has to Release the queue (or Continue) first; call graph.run again after that." },
			pending: { code: "flow_queue_pending", message: "Another FlowRun is already waiting in the Run queue ahead of this one, so this FlowRun was not accepted: nothing was started and nothing will start later. Call graph.run again after that Run has started or been cancelled." },
		};
		expect(storage.readCaptainFlowRunAdmissionBlock(db, "snapshot_admission", () => ({ heldProcessRefs: new Set() }))).toEqual(expected[row.first]);
		expect(readCaptainFlowRunQueueBlock(db)).toEqual(expected[row.queue]);
	});
});

describe("accepted user input rechecks Resume, Hold and a closed recipient", () => {
	for (const who of ["captain", "teammate"] as const) for (const unresolved of [false, true]) for (const held of [false, true])
		it(`${who}/Resume=${unresolved}/Hold=${held}: resolving Resume never releases Hold`, async () => {
			const s = await admissionScene(who, false), { db } = s.world, scope = `conversation:${s.owner!.conversationId}`;
			if (unresolved) {
				storage.startModelCall(db, { model_call_id: "lost", turn_id: s.turnId!, provider_id: "fixture", model_id: "deterministic", created_at: s.world.tick() });
				storage.completeModelCall(db, { model_call_id: "lost", outcome: "unknown", terminal_at: s.world.tick() });
				interruptSettledTurnForRecovery(db, { turn_id: s.turnId!, terminal_at: s.world.tick() });
			} else finishTurn(s.world, s.turnId!, s.owner!.conversationId);
			if (held) manage(db, scope, "queue.hold", s.world.tick());
			const result = storage.submitCommand(db, { command_type: who === "captain" ? "captain.send_message" : "ainode.send_message", client_command_id: "person", conversation_id: s.owner!.conversationId, input: { text: "next" }, now: s.world.tick() });
			if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
			expect(readQueuedApplicationBlock(db, result.command)).toEqual(unresolved ? { kind: "wait" } : null);
			const apply = () => storage.applyQueuedCommand(db, result.command.command_id, { turn_id: "message_turn" }, s.world.tick());
			const first = apply();
			expect({ status: first.status, turn: first.applied_turn_id }).toEqual(unresolved || held ? { status: "queued", turn: null } : { status: "applied", turn: "message_turn" });
			if (unresolved) {
				const resume = storage.submitCommand(db, { command_type: "turn.retry_interrupted", client_command_id: "resume", conversation_id: s.owner!.conversationId, turn_id: s.turnId!, now: s.world.tick() });
				if (resume.kind !== "accepted" || !resume.command.applied_turn_id) throw new Error(JSON.stringify(resume));
				storage.startTurn(db, resume.command.applied_turn_id, s.world.tick());
				finishTurn(s.world, resume.command.applied_turn_id, s.owner!.conversationId);
				expect(readQueuedApplicationBlock(db, result.command)).toBeNull();
				const afterResume = apply();
				expect({ status: afterResume.status, turn: afterResume.applied_turn_id }).toEqual(held ? { status: "queued", turn: null } : { status: "applied", turn: "message_turn" });
			}
			if (held) {
				expect(db.sqlite.prepare("SELECT turn_id FROM turns WHERE turn_id='message_turn'").all()).toEqual([]);
				manage(db, scope, "queue.release", s.world.tick());
				expect(apply().applied_turn_id).toBe("message_turn");
			}
		});
	for (const who of ["captain", "teammate", "nimbling"] as const) for (const closed of [false, true])
		it(`${who}/closed-after-accept=${closed}: Nimbling messages are accepted; a closed lane is stale`, async () => {
			const s = await admissionScene(who, false), { db } = s.world;
			finishTurn(s.world, s.turnId!, s.owner!.conversationId);
			const accepted = storage.submitCommand(db, { command_type: who === "captain" ? "captain.send_message" : "ainode.send_message", client_command_id: "input", conversation_id: s.owner!.conversationId, input: { text: "hello" }, now: s.world.tick() });
			if (accepted.kind !== "accepted") throw new Error(JSON.stringify(accepted));
			if (closed) storage.closeConversation(db, s.owner!.conversationId, s.world.tick());
			expect(readQueuedApplicationBlock(db, accepted.command)).toEqual(closed ? { kind: "stale", code: "conversation_stale", message: "Conversation was closed or removed before queued application." } : null);
			const result = storage.applyQueuedCommand(db, accepted.command.command_id, { turn_id: "direct_message" }, s.world.tick());
			expect({ status: result.status, turn: result.applied_turn_id }).toEqual(closed ? { status: "failed", turn: null } : { status: "applied", turn: "direct_message" });
			expect(db.sqlite.prepare("SELECT turn_id FROM turns WHERE turn_id='direct_message'").all()).toEqual(closed ? [] : [{ turn_id: "direct_message" }]);
		});
});
