import { insertEventInTx } from "../eventInsert";
import type { StorageTransaction, StorageReader } from "../types";

export type ArtifactLinkOwner =
	| {
			operation_id: string;
			conversation_item_id?: never;
			node_result_id?: never;
	  }
	| {
			conversation_item_id: string;
			operation_id?: never;
			node_result_id?: never;
	  }
	| {
			node_result_id: string;
			operation_id?: never;
			conversation_item_id?: never;
	  };

export type NormalizedArtifactLink = ArtifactLinkOwner & {
	role: string;
	ordinal: number;
};

export function linkNormalizedArtifactInTx(
	tx: StorageTransaction,
	artifactId: string,
	link: NormalizedArtifactLink,
): number {
	assertArtifactRole(link);
	assertArtifactExists(tx, artifactId);
	assertArtifactLinkOwnerWritable(tx, artifactId, link);
	return insertNormalizedArtifactLinkInTx(tx, artifactId, link);
}

/**
 * The sole producer-null Item exception. The Command owner calls this only
 * after inserting the accepted user Item and its Command in the same
 * transaction. Ordinary input has no Turn; recovery or interrupt input has only
 * its newly allocated, not-yet-started exact replacement Turn.
 */
export function linkAcceptedUserInputArtifactInTx(
	tx: StorageTransaction,
	artifactId: string,
	link: Extract<NormalizedArtifactLink, { conversation_item_id: string }> & {
		command_id: string;
	},
): number {
	assertArtifactRole(link);
	assertArtifactExists(tx, artifactId);
	assertAcceptedUserInputAdmissionWritable(tx, link);
	return insertNormalizedArtifactLinkInTx(tx, artifactId, link);
}

/**
 * NodeResult publication's only artifact-valued composition primitive. The
 * NodeResult FK is deferred, so this exact result/0 link is staged before the
 * producer is terminalized and before the NodeResult row is inserted.
 */
export function stageNodeResultArtifactLinkInTx(
	tx: StorageTransaction,
	artifactId: string,
	input: {
		node_result_id: string;
		node_run_id: string;
		role?: "result" | "attachment" | "evidence";
		ordinal?: number;
	},
): number {
	assertArtifactExists(tx, artifactId);
	const role = input.role ?? "result";
	const ordinal = input.ordinal ?? 0;
	if (!new Set(["result", "attachment", "evidence"]).has(role)) {
		throw new Error(`artifact_role_invalid: ${role}`);
	}
	if (!Number.isInteger(ordinal) || ordinal < 0) {
		throw new Error("Artifact link ordinal must be a nonnegative integer.");
	}
	const owner = tx.sqlite
		.prepare(`
			SELECT node.node_run_id
			FROM node_runs node
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			WHERE node.node_run_id=?
			  AND node.status IN ('running','waiting_input','waiting_agent','waiting_tool')
			  AND flow.status NOT IN ('succeeded','failed','cancelled','interrupted')
			  AND NOT EXISTS (
			    SELECT 1 FROM node_results result WHERE result.node_result_id=?
			  )
		`)
		.get(input.node_run_id, input.node_result_id);
	if (!owner)
		throw new Error(
			`artifact_node_result_publication_fenced: ${input.node_run_id}`,
		);
	return insertNormalizedArtifactLinkInTx(tx, artifactId, {
		node_result_id: input.node_result_id,
		role,
		ordinal,
	});
}

/**
 * Storage-internal: the normalized body link of an oversized ToolResult Item,
 * written while that Item is appended (its owner admission already ran). The
 * role and ordinal are fixed; the link Event takes the Item's publication time.
 */
export function linkToolResultNormalizedArtifactInTx(
	tx: StorageTransaction,
	input: { artifact_id: string; conversation_item_id: string; occurred_at: string },
): number {
	const item = tx.sqlite
		.prepare("SELECT item_kind FROM conversation_items WHERE item_id=?")
		.get(input.conversation_item_id) as { item_kind: string } | undefined;
	if (item?.item_kind !== "tool_result") {
		throw new Error(`ToolResult normalized link requires a tool_result Item: ${input.conversation_item_id}`);
	}
	const artifact = tx.sqlite
		.prepare("SELECT artifact_kind FROM artifacts WHERE artifact_id=?")
		.get(input.artifact_id) as { artifact_kind: string } | undefined;
	if (artifact?.artifact_kind !== "tool.result.normalized") {
		throw new Error(`ToolResult normalized link requires a tool.result.normalized Artifact: ${input.artifact_id}`);
	}
	return insertNormalizedArtifactLinkInTx(
		tx,
		input.artifact_id,
		{ conversation_item_id: input.conversation_item_id, role: "tool.result.normalized", ordinal: 0 },
		input.occurred_at,
	);
}

function insertNormalizedArtifactLinkInTx(
	tx: StorageTransaction,
	artifactId: string,
	link: NormalizedArtifactLink,
	occurredAt?: string,
): number {
	const ownerColumn = artifactLinkOwnerColumn(link);
	const ownerId = artifactLinkOwnerId(link);
	const existing = tx.sqlite
		.prepare(`
			SELECT artifact_link_id, artifact_id FROM artifact_links
			WHERE ${ownerColumn}=? AND role=? AND ordinal=?
		`)
		.get(ownerId, link.role, link.ordinal) as
		| { artifact_link_id: number; artifact_id: string }
		| undefined;
	if (existing) {
		if (existing.artifact_id !== artifactId) {
			throw new Error(
				"Artifact link coordinate already names another Artifact.",
			);
		}
		return existing.artifact_link_id;
	}
	const result = tx.sqlite
		.prepare(`
			INSERT INTO artifact_links (
			  artifact_id, operation_id, conversation_item_id, node_result_id,
			  role, ordinal
			) VALUES (?, ?, ?, ?, ?, ?)
		`)
		.run(
			artifactId,
			link.operation_id ?? null,
			link.conversation_item_id ?? null,
			link.node_result_id ?? null,
			link.role,
			link.ordinal,
		);
	const artifactLinkId = Number(result.lastInsertRowid);
	if (link.conversation_item_id !== undefined) {
		insertEventInTx(tx, {
			event_type: "conversation_item.artifact_linked",
			subject_kind: "conversation_item",
			subject_id: link.conversation_item_id,
			...(occurredAt === undefined ? {} : { occurred_at: occurredAt }),
			payload: { artifact_link_id: artifactLinkId },
		});
	}
	return artifactLinkId;
}

function assertArtifactExists(
	tx: StorageReader,
	artifactId: string,
): void {
	const artifact = tx.sqlite
		.prepare("SELECT 1 FROM artifacts WHERE artifact_id=?")
		.get(artifactId);
	if (!artifact)
		throw new Error(`Artifact link references missing Artifact ${artifactId}.`);
}

function assertArtifactLinkOwnerWritable(
	tx: StorageReader,
	artifactId: string,
	link: NormalizedArtifactLink,
): void {
	if (link.operation_id !== undefined) {
		assertOperationOwnerWritable(tx, link.operation_id);
		return;
	}
	if (link.conversation_item_id !== undefined) {
		assertItemOwnerWritable(tx, link.conversation_item_id);
		return;
	}
	if (link.node_result_id !== undefined) {
		assertNodeResultOwnerWritable(
			tx,
			artifactId,
			link.node_result_id,
			link.role,
		);
		return;
	}
	throw new Error("Artifact link owner is required.");
}

function assertOperationOwnerWritable(
	tx: StorageReader,
	operationId: string,
): void {
	const owner = tx.sqlite
		.prepare(`
			SELECT operation_kind FROM operations
			WHERE operation_id=? AND operation_status NOT IN ('finished','crashed')
		`)
		.get(operationId) as
		| { operation_kind: "model" | "tool" | "typescript" | "shell" }
		| undefined;
	if (!owner) throw new Error(`artifact_operation_fenced: ${operationId}`);
	if (owner.operation_kind === "shell") return;
	const writable =
		owner.operation_kind === "model"
			? tx.sqlite
					.prepare(`
						SELECT 1 FROM model_calls call
						JOIN turns turn_row ON turn_row.turn_id=call.turn_id
						LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
						LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
						WHERE call.model_call_id=?
						  AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
						  AND (turn_row.node_run_id IS NULL OR (
						    node.status NOT IN ('succeeded','failed','cancelled','interrupted')
						    AND flow.status NOT IN ('succeeded','failed','cancelled','interrupted')
						  ))
					`)
					.get(operationId)
			: owner.operation_kind === "typescript"
				? tx.sqlite
						.prepare(`
							SELECT 1 FROM typescript_executions execution
							JOIN node_runs node ON node.node_run_id=execution.node_run_id
							JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
							WHERE execution.typescript_execution_id=?
							  AND node.status NOT IN ('succeeded','failed','cancelled','interrupted')
							  AND flow.status NOT IN ('succeeded','failed','cancelled','interrupted')
						`)
						.get(operationId)
				: tx.sqlite
						.prepare(`
							SELECT 1 FROM tool_invocations tool
							LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
							LEFT JOIN turns turn_row ON turn_row.turn_id=COALESCE(call.turn_id, tool.direct_turn_id)
							LEFT JOIN node_runs turn_node ON turn_node.node_run_id=turn_row.node_run_id
							LEFT JOIN flow_runs turn_flow ON turn_flow.flow_run_id=turn_node.flow_run_id
							LEFT JOIN node_runs direct_node ON direct_node.node_run_id=tool.direct_node_run_id
							LEFT JOIN flow_runs direct_flow ON direct_flow.flow_run_id=direct_node.flow_run_id
							WHERE tool.tool_invocation_id=? AND (
							  (turn_row.turn_id IS NOT NULL
							    AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
							    AND (turn_row.node_run_id IS NULL OR (
							      turn_node.status NOT IN ('succeeded','failed','cancelled','interrupted')
							      AND turn_flow.status NOT IN ('succeeded','failed','cancelled','interrupted')
							    )))
							  OR (direct_node.node_run_id IS NOT NULL
							    AND direct_node.status NOT IN ('succeeded','failed','cancelled','interrupted')
							    AND direct_flow.status NOT IN ('succeeded','failed','cancelled','interrupted'))
							)
						`)
						.get(operationId);
	if (!writable)
		throw new Error(`artifact_operation_ancestry_fenced: ${operationId}`);
}

function assertItemOwnerWritable(tx: StorageReader, itemId: string): void {
	const owner = tx.sqlite
		.prepare(`
			SELECT item.item_kind, item.producer_turn_id,
			  CASE WHEN item.producer_turn_id IS NULL THEN 0
			       WHEN conversation.closed_at IS NULL
			        AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
			        AND (turn_row.node_run_id IS NULL OR (
			          node.status NOT IN ('succeeded','failed','cancelled','interrupted')
			          AND flow.status NOT IN ('succeeded','failed','cancelled','interrupted')
			        )) THEN 1 ELSE 0 END AS writable
			FROM conversation_items item
			JOIN conversations conversation ON conversation.conversation_id=item.conversation_id
			LEFT JOIN turns turn_row ON turn_row.turn_id=item.producer_turn_id
			LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			WHERE item.item_id=?
		`)
		.get(itemId) as
		| { item_kind: string; producer_turn_id: string | null; writable: number }
		| undefined;
	if (!owner) throw new Error(`artifact_item_missing: ${itemId}`);
	if (owner.producer_turn_id === null) {
		throw new Error(`artifact_item_admission_required: ${itemId}`);
	}
	if (owner.writable !== 1) throw new Error(`artifact_item_fenced: ${itemId}`);
}

function assertAcceptedUserInputAdmissionWritable(
	tx: StorageReader,
	input: { conversation_item_id: string; command_id: string },
): void {
	const admitted = tx.sqlite
		.prepare(`
			SELECT 1
			FROM conversation_items item
			JOIN conversations conversation
			  ON conversation.conversation_id=item.conversation_id
			JOIN commands command_row ON command_row.input_item_id=item.item_id
			WHERE item.item_id=?
			  AND item.item_kind='user_input'
			  AND item.producer_turn_id IS NULL
			  AND conversation.closed_at IS NULL
			  AND command_row.command_id=?
			  AND (
			    (command_row.status='queued' AND NOT EXISTS (
			      SELECT 1 FROM turns turn_row WHERE turn_row.input_item_id=item.item_id
			    ))
			    OR (command_row.status='applied' AND command_row.command_type='turn.interrupt_and_run'
			      AND command_row.target_conversation_id=item.conversation_id
			      AND command_row.created_at=item.created_at
			      AND EXISTS (
			        SELECT 1 FROM turns fresh JOIN turns old_turn ON old_turn.turn_id=command_row.target_turn_id
			        JOIN events transition ON transition.subject_kind='command' AND transition.subject_id=command_row.command_id
			          AND transition.event_type='interrupt.transitioned'
			        JOIN events required ON required.subject_kind='command' AND required.subject_id=command_row.command_id
			          AND required.event_type='interrupt.cleanup_required' AND required.caused_by_event_seq=transition.event_seq
			        WHERE fresh.turn_id=command_row.applied_turn_id AND fresh.input_item_id=item.item_id
			          AND fresh.conversation_id=item.conversation_id AND old_turn.conversation_id=fresh.conversation_id
			          AND fresh.status='queued' AND fresh.started_at IS NULL AND fresh.created_at=command_row.created_at
			          AND fresh.actor_id IS old_turn.actor_id
			          AND fresh.actor_discriminator IS old_turn.actor_discriminator
			          AND fresh.execution_teammate_id IS old_turn.execution_teammate_id
			          AND (
			            (old_turn.status='interrupted' AND fresh.node_run_id IS old_turn.node_run_id)
			            OR (old_turn.status IN ('pausing','paused') AND old_turn.node_run_id IS NOT NULL AND fresh.node_run_id IS NULL)
			          )
			          AND json_extract(transition.payload_json,'$.replacement_turn_id')=fresh.turn_id
			          AND json_extract(transition.payload_json,'$.old_turn_id')=old_turn.turn_id
			          AND json_extract(transition.payload_json,'$.input_item_id')=item.item_id
			      )
			    )
			  )
		`)
		.get(input.conversation_item_id, input.command_id);
	if (!admitted) {
		throw new Error(
			`artifact_user_input_admission_fenced: ${input.conversation_item_id}`,
		);
	}
}

function assertNodeResultOwnerWritable(
	tx: StorageReader,
	artifactId: string,
	nodeResultId: string,
	role: string,
): void {
	const owner = tx.sqlite
		.prepare(`
			SELECT result.value_kind, flow.status AS flow_status
			FROM node_results result
			JOIN node_runs node ON node.node_run_id=result.node_run_id
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			WHERE result.node_result_id=?
		`)
		.get(nodeResultId) as
		| { value_kind: string; flow_status: string }
		| undefined;
	if (!owner) throw new Error(`artifact_node_result_missing: ${nodeResultId}`);
	if (!artifactId.trim()) throw new Error("Artifact link id is required.");
	if (!role.trim() || !owner.value_kind || !owner.flow_status) {
		throw new Error(`artifact_node_result_missing: ${nodeResultId}`);
	}
	throw new Error(`artifact_node_result_fenced: ${nodeResultId}`);
}

function assertArtifactRole(link: NormalizedArtifactLink): void {
	if (!Number.isInteger(link.ordinal) || link.ordinal < 0) {
		throw new Error("Artifact link ordinal must be a nonnegative integer.");
	}
	const allowed =
		link.operation_id !== undefined
			? new Set([
					"input",
					"output",
					"diagnostic",
					"attachment",
					"model.provider.request",
					"model.provider.response",
					"model.provider.error",
					"tool.file.write.diff",
					"tool.result.artifact",
				])
			: link.conversation_item_id !== undefined
				? new Set(["body", "attachment"])
				: new Set(["result", "attachment", "evidence"]);
	if (!allowed.has(link.role))
		throw new Error(`artifact_role_invalid: ${link.role}`);
}

function artifactLinkOwnerColumn(link: ArtifactLinkOwner): string {
	if (link.operation_id !== undefined) return "operation_id";
	if (link.conversation_item_id !== undefined) return "conversation_item_id";
	return "node_result_id";
}

function artifactLinkOwnerId(link: ArtifactLinkOwner): string {
	if (link.operation_id !== undefined) return link.operation_id;
	if (link.conversation_item_id !== undefined) return link.conversation_item_id;
	if (link.node_result_id !== undefined) return link.node_result_id;
	throw new Error("Artifact link owner is required.");
}
