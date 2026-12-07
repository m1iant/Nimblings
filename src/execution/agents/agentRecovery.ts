import type { TeammateDefinition, TeammateRegistry } from "../../config";
import {
	type EffectiveAbilityPolicy,
	type JsonValue,
	jsonValueSchema,
} from "../../core";
import { parseGraphSnapshotDocumentStrict } from "../../graph";
import { resolveNodeAbilityPolicy, type NodeAbilityPolicyResolver } from "../../abilityPolicy";
import type { SessionDbHandle, StorageReader } from "../../storage";
import { parseJsonValue } from "../../storage";
import { validateAgentSpawnToolInput } from "../../tools";
import type { AgentSpawnAdmission } from "./agentSpawn";
import { resolveCurrentTeammateExecutionPolicy } from "./teammateExecutionPolicy";

export type AgentAdmissionRecovery = (
	turnId: string,
) => Promise<AgentSpawnAdmission>;

/**
 * Rebuilds only current-process execution policy. Durable identity and the
 * requested child input/policy come from the exact source ToolInvocation and
 * tool_call Item; no historical policy snapshot is invented.
 */
export function createAgentAdmissionRecovery(input: {
	db: StorageReader;
	captainEffectivePolicy: EffectiveAbilityPolicy;
	teammateRegistry?: TeammateRegistry;
	projectRoot?: string;
	policyResolver?: NodeAbilityPolicyResolver;
	now?: () => string;
}): AgentAdmissionRecovery {
	const resolver = input.policyResolver ?? resolveNodeAbilityPolicy;
	const now = () => input.now?.() ?? new Date().toISOString();
	const projectRoot = input.projectRoot ?? input.db.session.project_root;

	return async (turnId) => {
		const seen = new Set<string>();
		return recoverAdmission(turnId, seen);
	};

	async function recoverAdmission(
		turnId: string,
		seen: Set<string>,
	): Promise<AgentSpawnAdmission> {
		if (seen.has(turnId)) {
			throw new Error(`normalized_agent_recovery_cycle: ${turnId}`);
		}
		seen.add(turnId);
		try {
			const directChat = readDirectChatTurn(input.db, turnId);
			if (directChat) {
				return {
					agentSpawnId: "",
					mode: "foreground",
					childActorId: directChat.actor_id,
					childConversationId: directChat.conversation_id,
					childTurnId: turnId,
					parentEffectivePolicy: await directChatParentPolicy(directChat),
				};
			}
			const directOrigin = input.db.sqlite.prepare(`
				SELECT origin.turn_id FROM turns direct
				JOIN turns origin ON origin.turn_id=direct.parent_turn_id
				JOIN agent_spawns spawn ON spawn.child_turn_id=origin.turn_id
				WHERE direct.turn_id=? AND direct.actor_id=origin.actor_id
				  AND direct.conversation_id=origin.conversation_id
			`).get(turnId) as { turn_id: string } | undefined;
			const source = readAdmissionSource(input.db, directOrigin?.turn_id ?? turnId, Boolean(directOrigin));
			const request = validateAgentSpawnToolInput(source.arguments_json);
			const parentEffectivePolicy = await currentPolicyForTurn(
				source.parent_turn_id,
				seen,
			);
			return {
				agentSpawnId: source.agent_spawn_id,
				mode: request.mode ?? "foreground",
				childActorId: source.child_actor_id,
				childConversationId: source.child_conversation_id,
				childTurnId: turnId,
				parentEffectivePolicy,
				requestedAbilityPolicy: request.requested_ability_policy,
			};
		} finally {
			seen.delete(turnId);
		}
	}

	async function currentPolicyForTurn(
		turnId: string,
		seen: Set<string>,
	): Promise<EffectiveAbilityPolicy> {
		const turn = readPolicyTurn(input.db, turnId);
		if (turn.actor_kind === "captain") return input.captainEffectivePolicy;

		let parentPolicy: EffectiveAbilityPolicy;
		if (turn.node_run_id) {
			const parsed = parseGraphSnapshotDocumentStrict(
				required(
					parseJsonValue(turn.graph_json),
					`parent GraphSnapshot payload for ${turnId}`,
				),
			);
			if (!parsed.ok) {
				throw new Error(`normalized_agent_parent_graph_invalid: ${turnId}`);
			}
			const node = parsed.value.graph.nodes.find(
				(candidate) => candidate.graph_node_id === turn.graph_node_id,
			);
			if (!node || !turn.flow_run_id) {
				throw new Error(`normalized_agent_parent_node_missing: ${turnId}`);
			}
			parentPolicy = resolver({
				nodeGuardPolicy: node.ability_request,
				nodeKind: node.kind,
				graphNodeId: node.graph_node_id,
				flowRunId: turn.flow_run_id,
				nodeRunId: turn.node_run_id,
				now,
			}).effectivePolicy;
		} else if (turn.agent_spawn_id) {
			const admission = await recoverAdmission(turn.turn_id, seen);
			parentPolicy = admission.parentEffectivePolicy;
			const teammate = await currentTeammate(turn.execution_teammate_id);
			return resolveCurrentTeammateExecutionPolicy({
				parentPolicy,
				teammate: teammate,
				requestedPolicy: admission.requestedAbilityPolicy,
				actorId: required(turn.actor_id, "parent Agent Actor"),
				turnId,
				now,
			});
		} else {
			throw new Error(`normalized_agent_parent_policy_missing: ${turnId}`);
		}

		const teammate = await currentTeammate(turn.execution_teammate_id);
		return teammate
			? resolveCurrentTeammateExecutionPolicy({
					parentPolicy,
					teammate: teammate,
					actorId: required(turn.actor_id, "parent Teammate Actor"),
					turnId,
					now,
				})
			: parentPolicy;
	}

	/**
	 * A Teammate chats under the Session's base policy (its own definition
	 * narrows it later); a nimbling chats under its owning AINode's policy.
	 */
	async function directChatParentPolicy(turn: DirectChatTurn): Promise<EffectiveAbilityPolicy> {
		if (!turn.owner_flow_run_id || !turn.owner_graph_node_id || !turn.graph_json) {
			return input.captainEffectivePolicy;
		}
		const parsed = parseGraphSnapshotDocumentStrict(
			required(parseJsonValue(turn.graph_json), `owner GraphSnapshot payload for ${turn.turn_id}`),
		);
		if (!parsed.ok) throw new Error(`normalized_agent_owner_graph_invalid: ${turn.turn_id}`);
		const node = parsed.value.graph.nodes.find(
			(candidate) => candidate.graph_node_id === turn.owner_graph_node_id,
		);
		if (!node) throw new Error(`normalized_agent_owner_node_missing: ${turn.turn_id}`);
		return resolver({
			nodeGuardPolicy: node.ability_request,
			nodeKind: node.kind,
			graphNodeId: node.graph_node_id,
			flowRunId: turn.owner_flow_run_id,
			nodeRunId: turn.owner_node_run_id ?? `${turn.owner_flow_run_id}:${turn.owner_graph_node_id}`,
			now,
		}).effectivePolicy;
	}

	async function currentTeammate(
		teammateId: string | null,
	): Promise<TeammateDefinition | undefined> {
		if (!teammateId) return undefined;
		const teammate = await input.teammateRegistry?.get(
			projectRoot,
			teammateId,
		);
		if (!teammate) {
			throw new Error(`normalized_agent_teammate_missing: ${teammateId}`);
		}
		return teammate;
	}
}

type AdmissionSource = {
	agent_spawn_id: string;
	child_actor_id: string;
	child_conversation_id: string;
	child_turn_id: string;
	parent_turn_id: string;
	arguments_json: JsonValue;
};

function readAdmissionSource(
	db: StorageReader,
	turnId: string,
	allowSettled = false,
): AdmissionSource {
	const row = db.sqlite
		.prepare(`
			SELECT spawn.agent_spawn_id, child.actor_id AS child_actor_id,
			       child.conversation_id AS child_conversation_id,
			       child.turn_id AS child_turn_id,
			       parent.turn_id AS parent_turn_id, source_item.json_body,
			       spawn_operation.operation_status AS spawn_operation_status,
			       spawn_operation.outcome AS spawn_outcome,
			       spawn.mode AS mode,
			       model_operation.operation_status AS model_operation_status,
			       model_operation.outcome AS model_outcome
			FROM agent_spawns spawn
			JOIN turns child ON child.turn_id=spawn.child_turn_id
			JOIN tool_invocations tool
			  ON tool.tool_invocation_id=spawn.agent_spawn_id
			JOIN operations spawn_operation
			  ON spawn_operation.operation_id=spawn.agent_spawn_id
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			JOIN operations model_operation
			  ON model_operation.operation_id=call.model_call_id
			JOIN turns parent ON parent.turn_id=call.turn_id
			JOIN conversation_items source_item
			  ON source_item.item_id=tool.source_tool_call_item_id
			WHERE child.turn_id=? AND child.actor_id IS NOT NULL
		`)
		.get(turnId) as
		| {
				agent_spawn_id: string;
				child_actor_id: string;
				child_conversation_id: string;
				child_turn_id: string;
				parent_turn_id: string;
				json_body: string;
				spawn_operation_status: string;
				spawn_outcome: string | null;
				mode: string | null;
				model_operation_status: string;
				model_outcome: string | null;
		  }
		| undefined;
	// A background spawn returns at once, so its spawn operation is long finished while its child still waits or runs; that
	// is a valid source as long as the spawn itself succeeded. A foreground spawn's operation stays open until the child ends.
	const finishedNotifySpawn = row?.mode === "background" && row.spawn_operation_status === "finished" && row.spawn_outcome === "success";
	if (
		!row ||
		!(allowSettled
			? ['starting', 'running', 'finished'].includes(row.spawn_operation_status)
			: ['starting', 'running'].includes(row.spawn_operation_status) || finishedNotifySpawn) ||
		(!allowSettled && !['queued', 'running'].includes((db.sqlite.prepare('SELECT status FROM turns WHERE turn_id=?').get(turnId) as {status:string}).status)) ||
		row.model_operation_status !== "finished" ||
		row.model_outcome !== "success"
	) {
		throw new Error(`normalized_agent_recovery_source_invalid: ${turnId}`);
	}
	const call = asRecord(parseJsonValue(row.json_body));
	return {
		agent_spawn_id: row.agent_spawn_id,
		child_actor_id: row.child_actor_id,
		child_conversation_id: row.child_conversation_id,
		child_turn_id: row.child_turn_id,
		parent_turn_id: row.parent_turn_id,
		arguments_json: jsonValueSchema.parse(call.arguments_json),
	};
}

type DirectChatTurn = {
	turn_id: string;
	actor_id: string;
	conversation_id: string;
	actor_kind: string;
	owner_flow_run_id: string | null;
	owner_graph_node_id: string | null;
	owner_node_run_id: string | null;
	graph_json: string | null;
};

/** A Turn the user addressed directly to a Teammate or a nimbling, with no spawn behind it. */
function readDirectChatTurn(db: StorageReader, turnId: string): DirectChatTurn | undefined {
	return db.sqlite
		.prepare(`
			SELECT turn_row.turn_id, turn_row.actor_id, turn_row.conversation_id, actor.actor_kind,
			       flow.flow_run_id AS owner_flow_run_id,
			       COALESCE(latest.graph_node_id, owner.graph_node_id) AS owner_graph_node_id,
			       COALESCE(latest.node_run_id, owner.node_run_id, (SELECT node.node_run_id FROM node_runs node
			        WHERE node.flow_run_id=owner.flow_run_id AND node.graph_node_id=owner.graph_node_id
			        ORDER BY node.attempt DESC LIMIT 1)) AS owner_node_run_id,
			       snapshot.graph_json
			FROM turns turn_row
			JOIN actors actor ON actor.actor_id=turn_row.actor_id
			LEFT JOIN ai_node_owners owner ON owner.conversation_id=turn_row.conversation_id
			-- A node Conversation continued by later Runs answers as the node it ran last.
			LEFT JOIN node_runs latest ON owner.conversation_id IS NOT NULL AND latest.node_run_id=(
			  SELECT node_turn.node_run_id FROM turns node_turn
			  WHERE node_turn.conversation_id=turn_row.conversation_id AND node_turn.node_run_id IS NOT NULL
			  ORDER BY node_turn.turn_ordinal DESC LIMIT 1)
			LEFT JOIN flow_runs flow ON flow.flow_run_id=COALESCE(latest.flow_run_id, owner.flow_run_id)
			LEFT JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			WHERE turn_row.turn_id=? AND turn_row.node_run_id IS NULL AND turn_row.parent_turn_id IS NULL
			  AND turn_row.actor_id IS NOT NULL
			  AND (actor.actor_kind IN ('teammate', 'nimbling') OR owner.conversation_id IS NOT NULL)
			  AND NOT EXISTS (SELECT 1 FROM agent_spawns spawn WHERE spawn.child_turn_id=turn_row.turn_id)
		`)
		.get(turnId) as DirectChatTurn | undefined;
}

type PolicyTurn = {
	turn_id: string;
	actor_id: string | null;
	actor_kind: string | null;
	execution_teammate_id: string | null;
	node_run_id: string | null;
	flow_run_id: string | null;
	graph_node_id: string | null;
	graph_json: string | null;
	agent_spawn_id: string | null;
};

function readPolicyTurn(db: StorageReader, turnId: string): PolicyTurn {
	const row = db.sqlite
		.prepare(`
			SELECT turn_row.turn_id, turn_row.actor_id, actor.actor_kind,
			       turn_row.execution_teammate_id, turn_row.node_run_id,
			       node.flow_run_id, node.graph_node_id,
			       snapshot.graph_json,
			       spawn.agent_spawn_id
			FROM turns turn_row
			LEFT JOIN actors actor ON actor.actor_id=turn_row.actor_id
			LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			LEFT JOIN graph_snapshots snapshot
			  ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			LEFT JOIN agent_spawns spawn ON spawn.child_turn_id=COALESCE(
			  (SELECT origin.turn_id FROM turns origin JOIN agent_spawns source ON source.child_turn_id=origin.turn_id
			   WHERE origin.turn_id=turn_row.parent_turn_id AND origin.actor_id=turn_row.actor_id
			     AND origin.conversation_id=turn_row.conversation_id), turn_row.turn_id)
			WHERE turn_row.turn_id=?
		`)
		.get(turnId) as PolicyTurn | undefined;
	if (!row) throw new Error(`normalized_agent_parent_turn_missing: ${turnId}`);
	return row;
}

function asRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Normalized Agent source tool_call Item is invalid.");
	}
	return value as Record<string, unknown>;
}

function required<T>(value: T | null | undefined, label: string): T {
	if (value === null || value === undefined) throw new Error(`${label} missing.`);
	return value;
}
