import type { JsonObject } from "../../../../core";
import {
	appendStorageModelCallPersistenceEventInTx,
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
	ModelCallPersistenceEvent,
	ModelRequest,
	ModelRequestProvenance,
	ModelResponse,
} from "../../../../model";
import { legacyActorHistoryItem } from "../../replay/engine/legacyActorHistoryItem.support";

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
	event_type: "model.model_call.started";
	payload: {
		model_call_id: string;
		operation_id: string;
		provider_id: string;
		model_id: string;
		request?: ModelRequest;
		provider_request_artifact_id?: string;
		provenance?: ModelRequestProvenance;
	};
};

type TerminalFixtureEvent = FixtureEnvelope & {
	event_type:
		| "model.model_call.completed"
		| "model.model_call.failed"
		| "model.model_call.cancelled"
		| "model.model_call.interrupted";
	payload: {
		model_call_id: string;
		operation_id: string;
		response: ModelResponse;
		provider_request_artifact_id?: string;
		provider_response_artifact_id?: string;
		usage?: JsonObject;
		stop_reason?: string;
		response_metadata?: JsonObject;
		error?: JsonObject;
		outcome: "success" | "failure" | "cancelled" | "interrupted";
		operation_status?: "finished" | "crashed";
		provenance?: ModelRequestProvenance;
	};
};

const fixtureProvenanceByDb = new WeakMap<
	object,
	Map<string, ModelRequestProvenance>
>();

/** Persists native epoch-2 ModelCall fixture manifests and response items. */
export function appendNativeModelCallEvent(
	db: SessionDbHandle,
	event: StartedFixtureEvent | TerminalFixtureEvent,
): void {
	if (event.event_type === "model.model_call.started") {
		const payload = event.payload;
		const provenance = ensureModelFixtureOwner(
			db,
			payload.model_call_id,
			event.occurred_at,
			fixtureProvenance(db, event, payload.provenance),
		);
		fixtureProvenanceMap(db).set(payload.model_call_id, provenance);
		const request =
			payload.request ??
			defaultRequest({
				provider_id: payload.provider_id,
				model_id: payload.model_id,
				provenance,
				model_call_id: payload.model_call_id,
			});
		appendInTransaction(db, event, {
			event_type: event.event_type,
			model_call_id: payload.model_call_id,
			operation_id: payload.operation_id,
			provenance,
			payload: {
				model_call_id: payload.model_call_id,
				operation_id: payload.operation_id,
				provider_id: payload.provider_id,
				model_id: payload.model_id,
				...(payload.provider_request_artifact_id
					? {
							provider_request_artifact_id:
								payload.provider_request_artifact_id,
						}
					: {}),
				provenance,
			},
			request,
			artifact_links: event.artifact_links,
		});
		return;
	}

	const terminalEvent = event as TerminalFixtureEvent;
	const payload = terminalEvent.payload;
	const provenance =
		fixtureProvenanceMap(db).get(payload.model_call_id) ??
		fixtureProvenance(db, terminalEvent, payload.provenance);
	const terminalPayload: JsonObject = {
		model_call_id: payload.model_call_id,
		operation_id: payload.operation_id,
		...(payload.provider_request_artifact_id
			? { provider_request_artifact_id: payload.provider_request_artifact_id }
			: {}),
		...(payload.provider_response_artifact_id
			? { provider_response_artifact_id: payload.provider_response_artifact_id }
			: {}),
		...(payload.usage ? { usage: payload.usage } : {}),
		...(payload.stop_reason ? { stop_reason: payload.stop_reason } : {}),
		...(payload.response_metadata
			? { response_metadata: payload.response_metadata }
			: {}),
		...(payload.error ? { error: payload.error } : {}),
		outcome: payload.outcome,
		operation_status: payload.operation_status ?? "finished",
	};
	appendInTransaction(db, terminalEvent, {
		event_type: terminalEvent.event_type,
		model_call_id: payload.model_call_id,
		operation_id: payload.operation_id,
		provenance,
		payload: terminalPayload,
		response: payload.response,
		artifact_links: terminalEvent.artifact_links,
	});
}

function fixtureProvenanceMap(
	db: SessionDbHandle,
): Map<string, ModelRequestProvenance> {
	let map = fixtureProvenanceByDb.get(db);
	if (!map) {
		map = new Map();
		fixtureProvenanceByDb.set(db, map);
	}
	return map;
}

function ensureModelFixtureOwner(
	db: SessionDbHandle,
	modelCallId: string,
	occurredAt: string,
	provenance: ModelRequestProvenance,
): ModelRequestProvenance {
	if (
		provenance.turn_id &&
		db.sqlite.prepare("SELECT 1 FROM turns WHERE turn_id=?").get(provenance.turn_id)
	) {
		return provenance;
	}
	const actorId = provenance.actor_id ?? `actor_${modelCallId}`;
	const conversationId =
		provenance.conversation_id ?? `conversation_${modelCallId}`;
	const turnId = provenance.turn_id ?? `turn_${modelCallId}`;
	if (!db.sqlite.prepare("SELECT 1 FROM actors WHERE actor_id=?").get(actorId)) {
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
				item_id: `item_${modelCallId}_input`,
				conversation_id: conversationId,
				item_kind: "user_input",
				text_body: "Native ModelCall fixture owner.",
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
	};
}

function appendInTransaction(
	db: SessionDbHandle,
	event: FixtureEnvelope,
	persistenceEvent: ModelCallPersistenceEvent,
): void {
	db.transaction((tx) =>
		appendStorageModelCallPersistenceEventInTx(
			tx,
			persistenceEvent,
			event.occurred_at,
		),
	);
}

function defaultRequest(input: {
	provider_id: string;
	model_id: string;
	model_call_id: string;
	provenance: ModelRequestProvenance;
}): ModelRequest {
	return {
		model: {
			provider_id: input.provider_id,
			model_id: input.model_id,
		},
		input: [legacyActorHistoryItem(undefined)],
		provenance: input.provenance,
	};
}

function fixtureProvenance(
	db: SessionDbHandle,
	event: FixtureEnvelope,
	payloadProvenance: ModelRequestProvenance | undefined,
): ModelRequestProvenance {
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
