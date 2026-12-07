import {
	completeModelCall,
	createActorConversation,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	publishArtifact,
	publishNodeResult,
	markFlowRunRunning,
	startModelCall,
	startNodeRun,
	startTurn,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../storage";
import { terminalizeFlowRun } from "./flowRunTerminalFixture";
import {
	linkNormalizedArtifactInTx,
} from "../../../../storage/operations/artifactLinkFactOwner";
import {
	appendAcceptedItemInTx,
} from "../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../storage/conversations/turnWriter";
import {
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../..";

export type ArtifactFactsFixture = {
	artifact_a_id: string;
	artifact_b_id: string;
	conversation_item_id: string;
	operation_id: string;
	node_result_id: string;
	publication_a_event_seq: number;
	publication_b_event_seq: number;
	operation_terminal_event_seq: number;
	item_link_a_event_seq: number;
	item_link_b_event_seq: number;
	node_result_publication_event_seq: number;
};

export function createArtifactFactsFixture(
	db: SessionDbHandle,
): ArtifactFactsFixture {
	const at = "2026-09-05T02:00:00.000Z";
	const actor = createActorConversation(db, {
		actor_id: "actor_artifact_facts",
		actor_kind: "captain",
		conversation_id: "conversation_artifact_facts",
		created_at: at,
	});
	const turn = db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: "item_artifact_facts_input",
			conversation_id: actor.conversation_id,
			item_kind: "user_input",
			text_body: "Publish linked Artifacts",
			created_at: at,
		});
		return createTurnInTx(tx, {
			turn_id: "turn_artifact_facts",
			conversation_id: actor.conversation_id,
			input_item_id: item.item_id,
			actor_id: actor.actor_id,
			created_at: at,
		});
	});
	startTurn(db, turn.turn_id, at);
	const model = startModelCall(db, {
		model_call_id: "model_artifact_facts",
		turn_id: turn.turn_id,
		provider_id: "artifact-fixture-provider",
		model_id: "deterministic",
		created_at: at,
	});
	const artifactA = publishArtifact(db, {
		artifact_id: "artifact_facts_a",
		artifact_kind: "test.artifact.a",
		mime: "text/plain; charset=utf-8",
		bytes: new TextEncoder().encode("artifact A"),
		links: [
			{ operation_id: model.model_call_id, role: "output", ordinal: 0 },
		],
		created_at: at,
	});
	const artifactB = publishArtifact(db, {
		artifact_id: "artifact_facts_b",
		artifact_kind: "test.artifact.b",
		mime: "application/json",
		bytes: new TextEncoder().encode('{"artifact":"B"}'),
		links: [
			{ operation_id: model.model_call_id, role: "attachment", ordinal: 0 },
		],
		created_at: at,
	});
	const publicationAEventSeq = subjectEventSeq(
		db,
		"artifact.published",
		"artifact",
		artifactA.artifact_id,
	);
	const publicationBEventSeq = subjectEventSeq(
		db,
		"artifact.published",
		"artifact",
		artifactB.artifact_id,
	);
	completeModelCall(db, {
		model_call_id: model.model_call_id,
		responses: [
			{
				item_id: "item_artifact_facts_output",
				item_kind: "assistant_output",
				text_body: "Artifacts published",
			},
		],
		outcome: "success",
		terminal_at: at,
	});
	const operationTerminalEventSeq = operationEventSeq(
		db,
		"operation.terminal",
		model.model_call_id,
	);
	const linkIds = db.transaction((tx) => ({
		a: linkNormalizedArtifactInTx(tx, artifactA.artifact_id, {
			conversation_item_id: "item_artifact_facts_output",
			role: "body",
			ordinal: 0,
		}),
		b: linkNormalizedArtifactInTx(tx, artifactB.artifact_id, {
			conversation_item_id: "item_artifact_facts_output",
			role: "attachment",
			ordinal: 0,
		}),
	}));
	const itemLinkAEventSeq = itemLinkEventSeq(db, linkIds.a);
	const itemLinkBEventSeq = itemLinkEventSeq(db, linkIds.b);
	terminalizeTurn(db, {
		turn_id: turn.turn_id,
		status: "completed",
		terminal_at: at,
	});

	const graph = createGraphWithSnapshot(db, {
		graph_id: "graph_artifact_facts",
		graph_snapshot_id: "snapshot_artifact_facts",
		graph_json: graphSnapshotDocument(
			graphPayloadFixture({
				contract: { variables: [], teammate_refs: [] },
				nodes: [
					{ graph_node_id: "start", kind: "StartNode", config: {} },
					{
						graph_node_id: "node",
						kind: "AINode",

						config: { initial_prompt: "Run", context_mode: "fresh" },
					},
					{ graph_node_id: "end", kind: "EndNode", config: {} },
				],
				edges: [
					{ edge_id: "edge_start_node", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "node" } },
					{ edge_id: "edge_node_end", kind: "execution", from: { graph_node_id: "node" }, to: { graph_node_id: "end" } },
				],
			}),
		),
		created_at: at,
	});
	createFlowRun(db, {
		flow_run_id: "flow_artifact_facts",
		graph_snapshot_id: graph.graph_snapshot_id,
		created_at: at,
	});
	markFlowRunRunning(db, "flow_artifact_facts", at);
	createNodeRun(db, {
		node_run_id: "node_artifact_facts",
		flow_run_id: "flow_artifact_facts",
		graph_node_id: "node",
		status: "ready",
		created_at: at,
	});
	startNodeRun(db, "node_artifact_facts", at);
	const result = publishNodeResult(db, {
		node_result_id: "result_artifact_facts",
		node_run_id: "node_artifact_facts",
		value: { kind: "artifact", artifact_id: artifactA.artifact_id },
		artifact_links: [
			{
				artifact_id: artifactB.artifact_id,
				role: "evidence",
				ordinal: 0,
			},
		],
		created_at: at,
	});
	const nodeResultPublicationEventSeq = subjectEventSeq(
		db,
		"node_result.published",
		"node_result",
		result.node_result_id,
	);
	terminalizeFlowRun(db, {
		flow_run_id: "flow_artifact_facts",
		status: "succeeded",
		terminal_at: at,
	});
	return {
		artifact_a_id: artifactA.artifact_id,
		artifact_b_id: artifactB.artifact_id,
		conversation_item_id: "item_artifact_facts_output",
		operation_id: model.model_call_id,
		node_result_id: result.node_result_id,
		publication_a_event_seq: publicationAEventSeq,
		publication_b_event_seq: publicationBEventSeq,
		operation_terminal_event_seq: operationTerminalEventSeq,
		item_link_a_event_seq: itemLinkAEventSeq,
		item_link_b_event_seq: itemLinkBEventSeq,
		node_result_publication_event_seq: nodeResultPublicationEventSeq,
	};
}

function subjectEventSeq(
	db: SessionDbHandle,
	eventType: string,
	subjectKind: string,
	subjectId: string,
): number {
	const row = db.sqlite
		.prepare(`
			SELECT event_seq FROM events
			WHERE event_type=? AND subject_kind=? AND subject_id=?
		`)
		.get(eventType, subjectKind, subjectId) as { event_seq: number } | undefined;
	if (!row) throw new Error(`Missing ${eventType} Event for ${subjectId}.`);
	return row.event_seq;
}

function operationEventSeq(
	db: SessionDbHandle,
	eventType: string,
	operationId: string,
): number {
	const row = db.sqlite
		.prepare(
			"SELECT event_seq FROM events WHERE event_type=? AND operation_id=?",
		)
		.get(eventType, operationId) as { event_seq: number } | undefined;
	if (!row) throw new Error(`Missing ${eventType} Event for ${operationId}.`);
	return row.event_seq;
}

function itemLinkEventSeq(db: SessionDbHandle, artifactLinkId: number): number {
	const row = db.sqlite
		.prepare(`
			SELECT event_seq FROM events
			WHERE event_type='conversation_item.artifact_linked'
			  AND json_extract(payload_json, '$.artifact_link_id')=?
		`)
		.get(artifactLinkId) as { event_seq: number } | undefined;
	if (!row) throw new Error(`Missing Item ArtifactLink Event ${artifactLinkId}.`);
	return row.event_seq;
}
