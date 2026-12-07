import { markRequiredContextItem, type ModelInputItem } from "../../modelContext";
import { FLOW_HOST_REOPEN_OPENING_TEXT, NODE_TURN_INTERRUPT_OPENING_TEXT, TURN_INTERRUPT_OPENING_TEXT } from "../../prompts";
import { readFlowRunHostReopenOpeningSync, readNodeInterruptOpeningSync, readTurnInterruptOpeningWorkSync, type SessionDbHandle, type StorageReader } from "../../storage";

export function readNodeTurnInterruptOpening(db: StorageReader, turnId: string): ModelInputItem[] {
	// A host retry opens a new attempt, not every later Turn in that attempt.
	// Model retries/checkpoints of this first Turn still read the same transient report.
	const turn = db.sqlite.prepare(`SELECT current.node_run_id FROM turns current WHERE current.turn_id=?
		AND NOT EXISTS(SELECT 1 FROM turns earlier WHERE earlier.node_run_id=current.node_run_id
		 AND earlier.turn_ordinal<current.turn_ordinal)`).get(turnId) as {node_run_id: string | null} | undefined;
	const retry = turn?.node_run_id ? readFlowRunHostReopenOpeningSync(db, turn.node_run_id) : undefined;
	if (retry) return [markRequiredContextItem<ModelInputItem>({kind:"context",role_hint:"developer",layer:"owning_actor_history",
		title:"New attempt",priority:7,text:FLOW_HOST_REOPEN_OPENING_TEXT(retry.conversation_scope),
		provenance:{component:"storage",ref:`host-reopen:${retry.pause_event_seq}:${turn!.node_run_id}`}})];
	const opening = readNodeInterruptOpeningSync(db, turnId);
	return opening ? [markRequiredContextItem<ModelInputItem>({ kind: "context", role_hint: "developer", layer: "owning_actor_history",
		title: "Interrupted Turn", priority: 7, text: NODE_TURN_INTERRUPT_OPENING_TEXT(opening),
		provenance: { component: "storage", ref: opening.fact.command_id } })] : [];
}

/** Transient request context: no Item, delivery or read mark is stored, including for repeated requests of this opening. */
export function readTurnInterruptOpening(db: StorageReader, turnId: string): ModelInputItem[] {
	const facts = readTurnInterruptOpeningWorkSync(db, turnId);
	return facts.map((fact) => markRequiredContextItem<ModelInputItem>({
		kind: "context", role_hint: "developer", layer: "owning_actor_history", title: "Interrupted Turn", priority: 7,
		text: TURN_INTERRUPT_OPENING_TEXT({ turnId: fact.interrupted_turn_id, openingKind: fact.opening_kind, foregroundFlow: fact.foreground_flow,
			backgroundCommand: fact.background_command, backgroundAgent: fact.background_agent }),
		provenance: { component: "storage", ref: fact.interrupt_command_id },
	}));
}
