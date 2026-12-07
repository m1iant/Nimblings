import {
	linkFlowRunAttemptInTx,
	readAttemptAncestorIds,
	readFlowRunAttemptLinksSync,
} from "./flowAttemptLinks";
import {
	appendAcceptedItemInTx,
} from "../conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../conversations/turnWriter";
import {
	createNodeRunInTx,
} from "./nodeRunWriter";
import {
	readAINodeConversationScopeInTx,
	resolveAINodeOwnerInTx,
} from "./aiNodeConversationOwner";
import {
	readInheritedNodeRunFactsSync,
} from "./flowContinuationSource";
import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import type {
	UpstreamGuardRecovery,
} from "../../core";

export type GuardRepairPlan = {
	source_node_run_id: string;
	source_graph_node_id: string;
	repair_attempt: number;
};

/**
 * Resolves a failed incoming Guard to the latest same-Flow AINode producer.
 * The GuardCheck itself is the immutable repair-decision Event owner.
 */
export function planGuardRepairInTx(
	tx: StorageReader,
	input: {
		flow_run_id: string;
		source_graph_node_id: string;
		source_node_run_id?: string;
		max_repair_attempts: number;
	},
): GuardRepairPlan | undefined {
	// A continued Run repairs a producer it inherited: the producer attempt may
	// belong to an ancestor Run, while this Run's revision decides the node kind.
	const inherited = JSON.stringify(
		readInheritedNodeRunFactsSync(tx, input.flow_run_id)
			.filter((run) => run.graph_node_id === input.source_graph_node_id)
			.map((run) => run.node_run_id),
	);
	const source = tx.sqlite
		.prepare(`
			SELECT source.node_run_id, source.graph_node_id,
			       json_extract(graph_node.value, '$.kind') AS node_kind
			FROM node_runs source
			JOIN flow_runs flow ON flow.flow_run_id=?
			JOIN graph_snapshots snapshot
			  ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			JOIN json_each(snapshot.graph_json, '$.graph.nodes') graph_node
			  ON json_extract(graph_node.value, '$.graph_node_id')=source.graph_node_id
			WHERE (source.flow_run_id=? OR source.node_run_id IN (SELECT value FROM json_each(?)))
			  AND source.graph_node_id=?
			  AND source.status IN ('running','succeeded','failed')
			ORDER BY source.attempt DESC LIMIT 1
		`)
		.get(input.flow_run_id, input.flow_run_id, inherited, input.source_graph_node_id) as
		| {
				node_run_id: string;
				graph_node_id: string;
				node_kind: string;
		  }
		| undefined;
	if (
		!source ||
		source.node_kind !== "AINode" ||
		(input.source_node_run_id &&
			source.node_run_id !== input.source_node_run_id)
	)
		return undefined;
	const prior = tx.sqlite
		.prepare(`
			SELECT COUNT(*) AS total
			FROM guard_checks guard JOIN node_runs target
			  ON target.node_run_id=guard.node_run_id
			WHERE target.flow_run_id=?
			  AND json_extract(guard.result_json, '$.repair.selected')=1
			  AND json_extract(guard.result_json, '$.repair.source_graph_node_id')=?
		`)
		.get(input.flow_run_id, input.source_graph_node_id) as { total: number };
	if (prior.total >= input.max_repair_attempts) return undefined;
	return {
		source_node_run_id: source.node_run_id,
		source_graph_node_id: source.graph_node_id,
		repair_attempt: prior.total + 1,
	};
}

/** Creates the next AINode attempt and its causally linked repair Turn. */
export function createGuardRepairAttemptInTx(
	tx: StorageTransaction,
	input: {
		flow_run_id: string;
		plan: GuardRepairPlan;
		guard_check_id?: string;
		triggering_node_run_id?: string;
		producer_node_result_id?: string;
		prompt: string;
		node_run_id?: string;
		input_item_id?: string;
		turn_id?: string;
		created_at: string;
	},
): { node_run_id: string; turn_id: string } {
	const source = tx.sqlite
		.prepare(`
			SELECT turn_row.turn_id, turn_row.conversation_id, turn_row.actor_id,
			       turn_row.actor_discriminator, turn_row.execution_teammate_id
			FROM turns turn_row
			WHERE turn_row.node_run_id=?
			  AND turn_row.status IN ('completed','failed')
			ORDER BY turn_row.turn_ordinal DESC LIMIT 1
		`)
		.get(input.plan.source_node_run_id) as
		| {
				turn_id: string;
				conversation_id: string;
				actor_id: string | null;
				actor_discriminator: "actor_default_ai_node" | null;
				execution_teammate_id: string | null;
		  }
		| undefined;
	if (!source) {
		throw new Error(
			`guard_repair_source_turn_missing: ${input.plan.source_node_run_id}`,
		);
	}
	const node = createNodeRunInTx(tx, {
		node_run_id: input.node_run_id,
		flow_run_id: input.flow_run_id,
		graph_node_id: input.plan.source_graph_node_id,
		status: "ready",
		created_at: input.created_at,
	});
	const guardId =
		input.guard_check_id ??
		(
			tx.sqlite
				.prepare(
					`SELECT guard_check_id FROM guard_checks WHERE node_run_id=? AND outcome='failed' AND guard_id='output_guard' ORDER BY created_at DESC LIMIT 1`,
				)
				.get(input.plan.source_node_run_id) as
				| { guard_check_id: string }
				| undefined
		)?.guard_check_id;
	if (!guardId)
		throw new Error(
			`guard_repair_cause_missing: ${input.plan.source_node_run_id}`,
		);
	const cause = readGuardCauseInTx(tx, guardId);
	linkFlowRunAttemptInTx(tx, {
		node_run_id: node.node_run_id,
		previous_node_run_id: input.plan.source_node_run_id,
		kind: "guard_repair",
		cause_event_seq: cause.event_seq,
		guard_check_id: guardId,
		triggering_node_run_id: input.triggering_node_run_id,
		producer_node_result_id: input.producer_node_result_id,
		created_at: input.created_at,
	});
	// conversation_scope "visit": the repair is a new visit with its own new
	// Conversation. It opens with the message that opened the failed visit,
	// then the Guard feedback, since none of that visit's history is carried.
	// Otherwise, repairing an attempt a continued Run inherited: the repair runs
	// as this Run's revision binds the node. The inherited Conversation is kept
	// only while that binding is unchanged.
	const visit = readAINodeConversationScopeInTx(tx, input.flow_run_id, input.plan.source_graph_node_id) === "visit"
		? readVisitRepairOwnerInTx(tx, { flow_run_id: input.flow_run_id, graph_node_id: input.plan.source_graph_node_id, node_run_id: node.node_run_id, created_at: input.created_at })
		: undefined;
	const rebound = visit ? undefined : readReboundRepairOwnerInTx(tx, input, source.execution_teammate_id);
	const conversationId = visit?.conversationId ?? rebound?.conversationId ?? source.conversation_id;
	const openingText = visit ? readTurnOpeningTextInTx(tx, input.plan.source_node_run_id) : undefined;
	const item = appendAcceptedItemInTx(tx, {
		item_id: input.input_item_id,
		conversation_id: conversationId,
		item_kind: "system",
		text_body: openingText ? `${openingText}\n\n${input.prompt}` : input.prompt,
		created_at: input.created_at,
	});
	const owner = visit ?? rebound;
	const actor = owner
		? owner.actorOwner
			? {
					actor_id: owner.actorOwner.actor_id,
					execution_teammate_id: owner.teammateOwner ? owner.teammateId : undefined,
				}
			: { actor_discriminator: "actor_default_ai_node" as const }
		: source.actor_id
			? {
					actor_id: source.actor_id,
					execution_teammate_id: source.execution_teammate_id ?? undefined,
				}
			: { actor_discriminator: "actor_default_ai_node" as const };
	const turn = createTurnInTx(tx, {
		turn_id: input.turn_id,
		conversation_id: conversationId,
		input_item_id: item.item_id,
		...actor,
		node_run_id: node.node_run_id,
		...(conversationId === source.conversation_id ? { parent_turn_id: source.turn_id } : {}),
		created_at: input.created_at,
	});
	return { node_run_id: node.node_run_id, turn_id: turn.turn_id };
}

/** A new Conversation owned by the repair NodeRun of a conversation_scope "visit" node (never bound to a Teammate). */
function readVisitRepairOwnerInTx(
	tx: StorageTransaction,
	input: { flow_run_id: string; graph_node_id: string; node_run_id: string; created_at: string },
): ReturnType<typeof resolveAINodeOwnerInTx> & { teammateId?: string } {
	return resolveAINodeOwnerInTx(tx, {
		flow_run_id: input.flow_run_id,
		graph_node_id: input.graph_node_id,
		node_run_id: input.node_run_id,
		parent_actor_id: readCaptainActorIdInTx(tx),
		created_at: input.created_at,
	});
}

/** The text that opened a NodeRun's first Turn: the visit's message, or for a repair its message and feedback. */
function readTurnOpeningTextInTx(tx: StorageReader, nodeRunId: string): string | undefined {
	const row = tx.sqlite
		.prepare(`
			SELECT item.text_body FROM turns turn_row
			JOIN conversation_items item ON item.item_id=turn_row.input_item_id
			WHERE turn_row.node_run_id=? ORDER BY turn_row.turn_ordinal LIMIT 1
		`)
		.get(nodeRunId) as { text_body: string | null } | null | undefined;
	return row?.text_body ?? undefined;
}

function readCaptainActorIdInTx(tx: StorageReader): string | undefined {
	return (tx.sqlite
		.prepare("SELECT actor_id FROM actors WHERE actor_kind='captain' ORDER BY created_at, actor_id LIMIT 1")
		.get() as { actor_id: string } | null | undefined)?.actor_id;
}

/**
 * When the repaired attempt belongs to an ancestor Run and this Run's revision
 * binds the node to a different Teammate (or to none), the owner this Run's
 * node resolves to; otherwise undefined.
 */
function readReboundRepairOwnerInTx(
	tx: StorageTransaction,
	input: { flow_run_id: string; plan: GuardRepairPlan; created_at: string },
	sourceTeammateId: string | null,
): (ReturnType<typeof resolveAINodeOwnerInTx> & { teammateId?: string }) | undefined {
	const sourceRun = tx.sqlite
		.prepare("SELECT flow_run_id FROM node_runs WHERE node_run_id=?")
		.get(input.plan.source_node_run_id) as { flow_run_id: string };
	if (sourceRun.flow_run_id === input.flow_run_id) return undefined;
	const binding = tx.sqlite
		.prepare(`
			SELECT json_extract(graph_node.value, '$.teammate_ref.teammateId') AS teammate_id
			FROM flow_runs flow JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			JOIN json_each(snapshot.graph_json, '$.graph.nodes') graph_node
			  ON json_extract(graph_node.value, '$.graph_node_id')=?
			WHERE flow.flow_run_id=?
		`)
		.get(input.plan.source_graph_node_id, input.flow_run_id) as { teammate_id: string | null } | undefined;
	const teammateId = binding?.teammate_id ?? undefined;
	if ((teammateId ?? null) === sourceTeammateId) return undefined;
	const captainActor = tx.sqlite
		.prepare("SELECT actor_id FROM actors WHERE actor_kind='captain' ORDER BY created_at, actor_id LIMIT 1")
		.get() as { actor_id: string } | undefined;
	return {
		...resolveAINodeOwnerInTx(tx, {
			flow_run_id: input.flow_run_id,
			graph_node_id: input.plan.source_graph_node_id,
			teammate_id: teammateId,
			parent_actor_id: captainActor?.actor_id,
			created_at: input.created_at,
		}),
		teammateId: teammateId,
	};
}

/** The result identity was captured from the actual rejected Guard input. */
export function readRejectedGuardProducerInTx(
	tx: StorageReader,
	flowRunId: string,
	nodeResultId: string,
): Omit<UpstreamGuardRecovery, "kind" | "guard_check_id"> | undefined {
	// A continued Run's rejected input may come from an attempt it inherited.
	const inherited = JSON.stringify(readInheritedNodeRunFactsSync(tx, flowRunId).map((run) => run.node_run_id));
	const owner = tx.sqlite
		.prepare(`SELECT node.node_run_id, result.node_result_id, turn.turn_id
		FROM node_results result JOIN node_runs node ON node.node_run_id=result.node_run_id
		JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
		JOIN json_each(snapshot.graph_json,'$.graph.nodes') graph_node ON json_extract(graph_node.value,'$.graph_node_id')=node.graph_node_id
		JOIN turns turn ON turn.node_run_id=node.node_run_id
		JOIN conversations conversation ON conversation.conversation_id=turn.conversation_id
		LEFT JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
		WHERE result.node_result_id=? AND (node.flow_run_id=? OR node.node_run_id IN (SELECT value FROM json_each(?)))
		AND node.status='succeeded' AND turn.status='completed'
		AND json_extract(graph_node.value,'$.kind')='AINode' AND conversation.closed_at IS NULL
		AND (conversation.owner_discriminator='actor_default_ai_node' OR (actor.actor_kind='teammate' AND actor.parent_actor_id IS NULL)
		  OR (actor.actor_kind='ordinary' AND turn.actor_id=actor.actor_id))
		AND node.attempt=(SELECT MAX(later.attempt) FROM node_runs later WHERE later.graph_node_id=node.graph_node_id
		  AND (later.flow_run_id=? OR later.node_run_id IN (SELECT value FROM json_each(?))))
		ORDER BY turn.turn_ordinal DESC LIMIT 1
	`)
		.get(nodeResultId, flowRunId, inherited, flowRunId, inherited) as
		| { node_run_id: string; node_result_id: string; turn_id: string }
		| undefined;
	return (
		owner && {
			producer_node_run_id: owner.node_run_id,
			producer_node_result_id: owner.node_result_id,
			producer_turn_id: owner.turn_id,
		}
	);
}

export function readGuardCauseInTx(
	tx: StorageReader,
	guardCheckId: string,
): { event_seq: number; node_run_id: string } {
	const row = tx.sqlite
		.prepare(`SELECT event.event_seq,guard.node_run_id FROM guard_checks guard JOIN events event
		ON event.subject_id=guard.guard_check_id AND event.subject_kind='guard_check' AND event.event_type='guard_check.recorded'
		WHERE guard.guard_check_id=? AND guard.outcome='failed'`)
		.get(guardCheckId) as
		| { event_seq: number; node_run_id: string }
		| undefined;
	if (!row) throw new Error(`guard_repair_cause_missing: ${guardCheckId}`);
	return row;
}

/** A ready consumer is the durable recheck obligation. It is created with the
 * successful result, before the recovery pointer is advanced. No Guard executes
 * here; normal runtime admission evaluates it after restart or scheduling. */
export function createGuardRechecksForPublishedResultInTx(
	tx: StorageTransaction,
	input: {
		node_run_id: string;
		node_result_id: string;
		event_seq: number;
		created_at: string;
	},
): void {
	const owner = tx.sqlite
		.prepare(`SELECT flow_run_id FROM node_runs WHERE node_run_id=?`)
		.get(input.node_run_id) as { flow_run_id: string };
	const links = readFlowRunAttemptLinksSync(tx, owner.flow_run_id);
	const ancestors = new Set(readAttemptAncestorIds(links, input.node_run_id));
	const obligations = links.filter(
		(link) =>
			ancestors.has(link.node_run_id) &&
			link.triggering_node_run_id &&
			link.guard_check_id &&
			link.kind !== "guard_recheck",
	);
	const seen = new Set<string>();
	for (const link of obligations) {
		const targetId = link.triggering_node_run_id!;
		if (seen.has(targetId)) continue;
		seen.add(targetId);
		if (
			links.some(
				(existing) =>
					existing.kind === "guard_recheck" &&
					existing.previous_node_run_id === targetId,
			)
		)
			continue;
		const target = tx.sqlite
			.prepare(`SELECT graph_node_id,attempt FROM node_runs node WHERE node_run_id=? AND flow_run_id=? AND status='failed'
		AND attempt=(SELECT MAX(later.attempt) FROM node_runs later WHERE later.flow_run_id=node.flow_run_id AND later.graph_node_id=node.graph_node_id)`)
			.get(targetId, owner.flow_run_id) as
			| { graph_node_id: string; attempt: number }
			| undefined;
		if (!target) continue;
		const fresh = createNodeRunInTx(tx, {
			flow_run_id: owner.flow_run_id,
			graph_node_id: target.graph_node_id,
			status: "ready",
			created_at: input.created_at,
		});
		linkFlowRunAttemptInTx(tx, {
			node_run_id: fresh.node_run_id,
			previous_node_run_id: targetId,
			kind: "guard_recheck",
			cause_event_seq: input.event_seq,
			guard_check_id: link.guard_check_id,
			producer_node_run_id: input.node_run_id,
			producer_node_result_id: input.node_result_id,
			created_at: input.created_at,
		});
	}
}
