import type { JsonObject, JsonValue } from "../../../../core";
import {
	appendStorageToolInvocationPersistenceEventInTx,
	createActorConversation,
	startTurn,
	type SessionDbHandle,
} from "../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../storage/conversations/turnWriter";
import type {
	ToolExecutionProvenance,
	ToolInvocationSurface,
	ToolKind,
	ToolResult,
	ToolSpec,
} from "../../../../tools";

type FixtureEnvelope = {
	event_id?: string;
	payload_schema_version?: 1;
	occurred_at: string;
	actor_id?: string;
	conversation_id?: string;
	turn_id?: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_version_id?: string;
	graph_node_id?: string;
	operation_id: string;
	artifact_links?: readonly { artifact_id: string; role: string }[];
};

type StartedFixtureEvent = FixtureEnvelope & {
	event_type: "tools.tool_invocation.started";
	payload: {
		tool_invocation_id: string;
		operation_id: string;
		tool_kind: ToolKind;
		tool_id: string;
		invocation_surface: ToolInvocationSurface;
		input: JsonValue;
		provenance?: ToolExecutionProvenance;
		policy_evidence?: JsonValue;
		tool_spec?: ToolSpec;
	};
};

type TerminalFixtureEvent = FixtureEnvelope & {
	event_type:
		| "tools.tool_invocation.completed"
		| "tools.tool_invocation.failed"
		| "tools.tool_invocation.denied"
		| "tools.tool_invocation.invalid"
		| "tools.tool_invocation.cancelled"
		| "tools.tool_invocation.interrupted";
	payload: {
		tool_invocation_id: string;
		operation_id: string;
		operation_status: "finished" | "crashed";
		outcome: "success" | "failure" | "denied" | "invalid" | "cancelled" | "interrupted";
		result: ToolResult;
		artifact_ids?: string[];
		error?: JsonObject;
		provenance?: ToolExecutionProvenance;
	};
};

const fixtureProvenanceByDb = new WeakMap<
	object,
	Map<string, ToolExecutionProvenance>
>();

/**
 * Persists native epoch-2 ToolInvocation fixtures through the production
 * request-identity and normalized ToolResult-item writers.
 */
export function appendNativeDirectToolEvent(
	db: SessionDbHandle,
	event: StartedFixtureEvent | TerminalFixtureEvent,
): void {
	if (event.event_type === "tools.tool_invocation.started") {
		const payload = event.payload;
		const provenance = ensureDirectFixtureOwner(
			db,
			payload.tool_invocation_id,
			event.occurred_at,
			fixtureProvenance(db, event, payload.provenance),
		);
		fixtureProvenanceMap(db).set(payload.tool_invocation_id, provenance);
		const toolSpec =
			payload.tool_spec ??
			({
				tool_id: payload.tool_id,
				display_name: payload.tool_id,
				description: `Native OperationDetail fixture for ${payload.tool_id}.`,
				input_schema: { type: "object" },
				kind: payload.tool_kind,
				spec_hash: `fixture:${payload.tool_id}`,
			} satisfies ToolSpec);
		db.transaction((tx) =>
			appendStorageToolInvocationPersistenceEventInTx(
				tx,
				{
					event_type: event.event_type,
					tool_invocation_id: payload.tool_invocation_id,
					operation_id: payload.operation_id,
					provenance,
					payload: {},
					request_identity: {
						tool_id: payload.tool_id,
						tool_kind: payload.tool_kind,
						invocation_surface: payload.invocation_surface,
						tool_spec: toolSpec,
						input: payload.input,
						policy_evidence: payload.policy_evidence ?? { kind: "fixture" },
						provenance,
					},
					...(event.artifact_links && event.artifact_links.length > 0
						? { artifact_links: event.artifact_links }
						: {}),
				},
				event.occurred_at,
			),
		);
		return;
	}

	const payload = event.payload;
	const provenance =
		fixtureProvenanceMap(db).get(payload.tool_invocation_id) ??
		fixtureProvenance(db, event, payload.provenance);
	const result =
		payload.artifact_ids && payload.artifact_ids.length > 0
			? {
					...payload.result,
					contentRefs: [
						...new Set([
							...(payload.result.contentRefs ?? []),
							...payload.artifact_ids,
						]),
					],
				}
			: payload.result;
	db.transaction((tx) =>
		appendStorageToolInvocationPersistenceEventInTx(
			tx,
			{
				event_type: event.event_type,
				tool_invocation_id: payload.tool_invocation_id,
				operation_id: payload.operation_id,
				provenance,
				payload: {
					tool_invocation_id: payload.tool_invocation_id,
					operation_id: payload.operation_id,
					operation_status: payload.operation_status,
					outcome: payload.outcome,
					...(payload.error ? { error: payload.error } : {}),
				},
				result,
				...(event.artifact_links && event.artifact_links.length > 0
					? { artifact_links: event.artifact_links }
					: {}),
			},
			event.occurred_at,
		),
	);
}

function fixtureProvenanceMap(
	db: SessionDbHandle,
): Map<string, ToolExecutionProvenance> {
	let map = fixtureProvenanceByDb.get(db);
	if (!map) {
		map = new Map();
		fixtureProvenanceByDb.set(db, map);
	}
	return map;
}

function ensureDirectFixtureOwner(
	db: SessionDbHandle,
	toolInvocationId: string,
	occurredAt: string,
	provenance: ToolExecutionProvenance,
): ToolExecutionProvenance {
	if (provenance.model_call_id) return provenance;
	if (
		provenance.node_run_id &&
		db.sqlite
			.prepare("SELECT 1 FROM node_runs WHERE node_run_id=?")
			.get(provenance.node_run_id)
	) {
		return provenance;
	}
	if (provenance.turn_id) {
		const turn = db.sqlite
			.prepare("SELECT status FROM turns WHERE turn_id=?")
			.get(provenance.turn_id) as { status: string } | undefined;
		if (turn) {
			if (turn.status === "queued") {
				startTurn(db, provenance.turn_id, occurredAt);
			}
			return provenance;
		}
	}
	const actorId = provenance.actor_id ?? `actor_${toolInvocationId}`;
	if (!provenance.turn_id) {
		const reusable = db.sqlite
			.prepare(`
				SELECT turn_row.turn_id, turn_row.conversation_id, turn_row.status
				FROM turns turn_row
				WHERE turn_row.actor_id=?
				  AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
				ORDER BY turn_row.created_at, turn_row.turn_id LIMIT 1
			`)
			.get(actorId) as
			| { turn_id: string; conversation_id: string; status: string }
			| undefined;
		if (reusable) {
			if (reusable.status === "queued") {
				startTurn(db, reusable.turn_id, occurredAt);
			}
			return {
				...provenance,
				actor_id: actorId,
				conversation_id: reusable.conversation_id,
				turn_id: reusable.turn_id,
				flow_run_id: undefined,
				node_run_id: undefined,
				graph_version_id: undefined,
				graph_node_id: undefined,
			};
		}
	}
	const conversationId =
		provenance.conversation_id ?? `conversation_${toolInvocationId}`;
	const turnId = provenance.turn_id ?? `turn_${toolInvocationId}`;
	const existingActor = db.sqlite
		.prepare("SELECT 1 FROM actors WHERE actor_id=?")
		.get(actorId);
	if (!existingActor) {
		createActorConversation(db, {
			actor_id: actorId,
			actor_kind: "captain",
			conversation_id: conversationId,
			created_at: occurredAt,
		});
	}
	if (!db.sqlite.prepare("SELECT 1 FROM turns WHERE turn_id=?").get(turnId)) {
		db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, {
				item_id: `item_${toolInvocationId}`,
				conversation_id: conversationId,
				item_kind: "user_input",
				text_body: "Native ToolInvocation fixture owner.",
				created_at: occurredAt,
			});
			createTurnInTx(tx, {
				turn_id: turnId,
				conversation_id: conversationId,
				input_item_id: item.item_id,
				actor_id: actorId,
				created_at: occurredAt,
			});
		});
		startTurn(db, turnId, occurredAt);
	}
	return {
		...provenance,
		actor_id: actorId,
		conversation_id: conversationId,
		turn_id: turnId,
		flow_run_id: undefined,
		node_run_id: undefined,
		graph_version_id: undefined,
		graph_node_id: undefined,
	};
}

function fixtureProvenance(
	db: SessionDbHandle,
	event: FixtureEnvelope,
	payloadProvenance: ToolExecutionProvenance | undefined,
): ToolExecutionProvenance {
	return {
		session_id: db.session.session_id,
		...(event.actor_id ? { actor_id: event.actor_id } : {}),
		...(event.conversation_id ? { conversation_id: event.conversation_id } : {}),
		...(event.turn_id ? { turn_id: event.turn_id } : {}),
		...(event.flow_run_id ? { flow_run_id: event.flow_run_id } : {}),
		...(event.node_run_id ? { node_run_id: event.node_run_id } : {}),
		...(event.graph_version_id
			? { graph_version_id: event.graph_version_id }
			: {}),
		...(event.graph_node_id ? { graph_node_id: event.graph_node_id } : {}),
		...payloadProvenance,
	};
}
