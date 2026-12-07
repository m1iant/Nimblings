/** REFACTOR-ASYNC-20261113 / 2-2-1: reachable callers built through product writers. */
import * as storage from "../../../../storage";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../index";
import { addTeammate, addTurn, openIdleWorld, CAPTAIN_HANDLE, spawnChild, startTool, type TeammateHandle, type IdleWorld } from "./teammateIdleFixture";

export const CALLERS = ["captain", "teammate", "ordinary", "nimbling", "node", "node_child_teammate", "unknown"] as const;
export type AdmissionCaller = typeof CALLERS[number];
export type AdmissionScene = { world: IdleWorld; caller: AdmissionCaller; owner?: TeammateHandle; turnId?: string; actorId?: string; flowId?: string };

export function addAdmissionGraph(world: IdleWorld, bound = ["reserved"]): void {
	const graph = createGraphFixtureBuilder({ contract: { teammate_refs: bound.map(teammateId => ({ teammateId: teammateId })) } })
		.start("start").aiNode("work", { initial_prompt: "Work", context_mode: "fresh" }).end("end")
		.edge("start_work", "start", "work").edge("work_end", "work", "end").build();
	storage.createGraphWithSnapshot(world.db, { graph_id: "graph_admission", graph_snapshot_id: "snapshot_admission", graph_json: graphSnapshotDocument(graph), created_at: world.tick() });
}

export function addAdmissionFlow(world: IdleWorld, bound = ["reserved"]): string {
	addAdmissionGraph(world, bound);
	storage.createFlowRun(world.db, { flow_run_id: "flow_admission", graph_snapshot_id: "snapshot_admission", created_at: world.tick() });
	storage.markFlowRunRunning(world.db, "flow_admission", world.tick());
	return "flow_admission";
}

export async function admissionScene(caller: AdmissionCaller, activeFlowRun: boolean): Promise<AdmissionScene> {
	if (!activeFlowRun && (caller === "node" || caller === "node_child_teammate")) throw new Error("A new node caller needs a Flow; terminal ancestors are tested after their real Flow stops.");
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	const flowRunId = activeFlowRun ? addAdmissionFlow(world) : undefined;
	if (caller === "unknown") {
		// An independent real Turn gives Kill work; the caller under test still has no provenance.
		addTurn(world, CAPTAIN_HANDLE, "independent_control_subject");
		return { world, caller, flowId: flowRunId };
	}
	if (caller === "node" || caller === "node_child_teammate") {
		storage.createNodeRun(world.db, { node_run_id: "node_admission", flow_run_id: flowRunId!, graph_node_id: "work", status: "ready", created_at: world.tick() });
		storage.startNodeRun(world.db, "node_admission", world.tick());
		const node = storage.createAINodeTurn(world.db, { node_run_id: "node_admission", prompt: "Work", parent_actor_id: CAPTAIN_HANDLE.actorId, actor_id: "actor_node", conversation_id: "conversation_node", turn_id: "turn_node", created_at: world.tick() });
		if (caller === "node") return { world, caller, flowId: flowRunId, turnId: node.turn_id, actorId: node.actor_id, owner: { teammateId: "", actorId: node.actor_id!, conversationId: node.conversation_id } };
		const owner = addTeammate(world, "reserved");
		const tool = startTool(world, node.turn_id, "node_spawn", "tool:agent.spawn", { prompt: "delegated", target: { kind: "teammate", teammate_id: owner.teammateId } });
		const spawned = storage.spawnAgentChild(world.db, { agent_spawn_id: tool, child_actor_id: owner.actorId, child_turn_id: "turn_delegated", child_input_item_id: "item_delegated", input: { task: "delegated", text: "delegated" }, mode: "foreground", created_at: world.tick() });
		if (spawned.kind !== "spawned") throw new Error(`node child refused: ${spawned.code}`);
		storage.startTurn(world.db, spawned.child_turn_id, world.tick());
		return { world, caller, owner, flowId: flowRunId, actorId: owner.actorId, turnId: spawned.child_turn_id };
	}
	let owner = CAPTAIN_HANDLE;
	if (caller === "teammate") owner = addTeammate(world, "reader");
	if (caller === "ordinary") {
		const actor = storage.createActorConversation(world.db, { actor_kind: "ordinary", parent_actor_id: CAPTAIN_HANDLE.actorId, actor_id: "actor_ordinary", conversation_id: "conversation_ordinary", created_at: world.tick() });
		owner = { teammateId: "", actorId: actor.actor_id, conversationId: actor.conversation_id };
	}
	if (caller === "nimbling") {
		const parent = addTurn(world, CAPTAIN_HANDLE, "parent");
		const child = spawnChild(world, CAPTAIN_HANDLE, parent, "nimbling", "background");
		storage.startTurn(world.db, child.childTurnId, world.tick());
		return { world, caller, flowId: flowRunId, owner: { teammateId: "", actorId: "actor_nimbling_nimbling", conversationId: "conversation_nimbling_nimbling" }, actorId: "actor_nimbling_nimbling", turnId: child.childTurnId };
	}
	return { world, caller, owner, flowId: flowRunId, actorId: owner.actorId, turnId: addTurn(world, owner, "caller") };
}
