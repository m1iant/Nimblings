import { agentSpawnBackgroundSql, shellBackgroundCallSql, type TurnInterruptSummary } from "../../core";
import { appendAcceptedItemInTx } from "./conversationItemWriter";
import { readShellProcessEndConfirmationSync } from "../operations/shellProcessEndConfirmation";
import type { StorageTransaction, StorageReader } from "../types";

const ITEM_PREFIX = "item_send_now_cleanup_";

/** A report is part of the replacement, never an independently delivered notice. */
export function readTurnInterruptCleanupNoteItemIdSync(source: StorageReader, turnId: string): string | undefined {
	return (source.sqlite.prepare(`
		SELECT item.item_id FROM conversation_items item
		JOIN events transition ON transition.subject_kind='command' AND transition.event_type='interrupt.transitioned'
		  AND item.item_id=? || transition.subject_id
		WHERE item.producer_turn_id=? AND json_extract(transition.payload_json, '$.replacement_turn_id')=item.producer_turn_id
	`).get(ITEM_PREFIX, turnId) as { item_id: string } | null)?.item_id;
}

/** Append once, in the transaction that makes exact cleanup prepared, before dispatch can run. */
export function appendTurnInterruptCleanupNoteInTx(tx: StorageTransaction, summary: TurnInterruptSummary, at: string): void {
	const scope = summary.cleanup.scope;
	if (summary.cleanup.status !== "prepared" || !scope || !summary.old_turn_id) return;
	const itemId = `${ITEM_PREFIX}${summary.interrupt_command_id}`;
	if (tx.sqlite.prepare("SELECT 1 FROM conversation_items WHERE item_id=?").get(itemId)) return;
	const shellIds = scope.operations.filter((operation) => operation.operation_kind === "shell").map((operation) => operation.operation_id);
	const shells = tx.sqlite.prepare(`
		SELECT process.process_ref, json_extract(call.json_body, '$.model_tool_call_id') AS model_tool_call_id,
		       COALESCE(json_extract(call.json_body, '$.arguments_json.command'), json_extract(tool.direct_input_json, '$.command'), '') AS command
		FROM shell_processes process JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
		LEFT JOIN conversation_items call ON call.item_id=tool.source_tool_call_item_id
		WHERE process.process_ref IN (SELECT value FROM json_each(?)) AND ${shellBackgroundCallSql("call", "tool")}
		ORDER BY process.process_ref
	`).all(JSON.stringify(shellIds)) as Array<{ process_ref: string; model_tool_call_id: string | null; command: string }>;
	const ended = interruptedTurnsOfThisStop(tx, summary);
	const tasks = tx.sqlite.prepare(`
		SELECT spawn.agent_spawn_id, spawn.child_turn_id, COALESCE(item.text_body, json_extract(item.json_body, '$.text'), '') AS task
		FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
		JOIN conversation_items item ON item.item_id=child.input_item_id
		WHERE spawn.child_turn_id IN (SELECT value FROM json_each(?)) AND ${agentSpawnBackgroundSql("spawn")}
		ORDER BY spawn.agent_spawn_id
	`).all(JSON.stringify([...ended].filter((id) => id !== summary.old_turn_id))) as Array<{ agent_spawn_id: string; child_turn_id: string; task: string }>;
	if (!shells.length && !tasks.length) return;
	const failures = earlierCleanupFailures(tx, summary);
	const lines = [`[Runtime report, not a user message] Send now replaced the earlier Turn ${summary.old_turn_id} with this Turn. The following background work was affected by that replacement:`];
	for (const shell of shells) {
		const identity = `Background command ${shell.process_ref}`;
		const confirmation = readShellProcessEndConfirmationSync(tx, shell.process_ref);
		const status = confirmation?.reason === "user_confirmed_ended"
			? "The user confirmed it had ended; this does not confirm that the stop attempt succeeded."
			: confirmation
				? "Its end after the stop was confirmed."
				: "Stop was requested; its end has not been confirmed in the stored facts.";
		lines.push(`${identity}${shell.model_tool_call_id ? ` (tool call ${shell.model_tool_call_id})` : ""}: ${oneLine(shell.command)}. ${status}`);
		const shellFailures = failures.shells.get(shell.process_ref);
		if (shellFailures) lines.push(`Earlier cleanup attempt for ${identity}: stopping or cleanup failed (attempt codes: ${[...shellFailures].sort().join(", ")}). A later cleanup attempt completed before this Turn was allowed to start. ${status}`);
	}
	for (const task of tasks) {
		lines.push(`Background task ${task.agent_spawn_id} (Turn ${task.child_turn_id}): ${oneLine(task.task)}. Its Turn was interrupted and its execution cleanup completed; this does not undo its earlier effects.`);
	}
	if (failures.scope.size) lines.push(`Earlier cleanup attempt for the interrupted work: cleanup failed (${[...failures.scope].sort().join(", ")}). A later cleanup attempt completed before this Turn was allowed to start.`);
	lines.push("This reports cleanup of the earlier work. It is not an instruction to resume or repeat it. Follow the new user message. Changes or external effects produced before the stop may remain; check them before relying on or repeating that work.");
	appendAcceptedItemInTx(tx, { item_id: itemId, conversation_id: summary.conversation_id, item_kind: "system", text_body: lines.join("\n"), producer_turn_id: summary.replacement_turn_id, created_at: at });
}

/**
 * stopExactTurnInTx writes a contiguous block: descendant terminals, captured
 * Operation terminals (and cancelled questionnaires), then the old Turn terminal.
 * Stop at the block's boundary, rather than comparing clocks: the closure also
 * contains historical children, including ones interrupted in the same millisecond.
 */
function interruptedTurnsOfThisStop(tx: StorageReader, summary: TurnInterruptSummary): Set<string> {
	const scope = summary.cleanup.scope!;
	const terminal = tx.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='turn.terminal' AND subject_kind='turn' AND subject_id=? AND event_seq<? ORDER BY event_seq DESC LIMIT 1")
		.get(summary.old_turn_id!, summary.transition_event_seq) as { event_seq: number } | null;
	if (!terminal) return new Set();
	const turns = new Set(scope.turn_ids);
	const operations = new Set(scope.operations.map((operation) => operation.operation_id));
	const rows = tx.sqlite.prepare(`SELECT event_type, subject_id, operation_id, payload_json FROM events
		WHERE event_seq<=? ORDER BY event_seq DESC LIMIT ?`).all(terminal.event_seq, scope.operations.length * 2 + turns.size + 1) as Array<{ event_type: string; subject_id: string | null; operation_id: string | null; payload_json: string }>;
	const ended = new Set<string>();
	for (const row of rows) {
		const body = JSON.parse(row.payload_json) as { status?: string; outcome?: string; stopped_by?: { reason?: string } };
		if (row.event_type === "turn.terminal" && row.subject_id && turns.has(row.subject_id) && body.status === "interrupted"
			&& (row.subject_id === summary.old_turn_id || body.stopped_by?.reason === "ancestor")) ended.add(row.subject_id);
		else if (row.event_type === "operation.terminal" && row.operation_id && operations.has(row.operation_id) && body.outcome === "interrupted") continue;
		else if (row.event_type === "input_request.cancelled" && row.subject_id && operations.has(row.subject_id)) continue;
		else break;
	}
	return ended;
}

/** Use keys at each failure Event to locate shell failures; retain other failures at scope level. */
function earlierCleanupFailures(tx: StorageReader, summary: TurnInterruptSummary): { shells: Map<string, Set<string>>; scope: Set<string> } {
	const rows = tx.sqlite.prepare(`SELECT event_type, payload_json FROM events WHERE subject_kind='command' AND subject_id=?
		AND caused_by_event_seq=? AND event_seq<=? AND event_type IN ('interrupt.cleanup_progress','interrupt.cleanup_retry_required') ORDER BY event_seq`)
		.all(summary.interrupt_command_id, summary.cleanup.required_event_seq!, summary.cleanup.prepared_event_seq!) as Array<{ event_type: string; payload_json: string }>;
	const done = new Set<string>();
	const failures = new Map<string, Set<string>>();
	const scopeFailures = new Set<string>();
	for (const row of rows) {
		const body = JSON.parse(row.payload_json) as { completed_keys?: string[]; failure_codes?: string[] };
		if (row.event_type === "interrupt.cleanup_progress") for (const key of body.completed_keys ?? []) done.add(key);
		else {
			for (const code of body.failure_codes ?? []) if (!code.startsWith("interrupt_shell_")) scopeFailures.add(code);
			const shellCodes = (body.failure_codes ?? []).filter((code) => code.startsWith("interrupt_shell_"));
			if (!shellCodes.length) continue;
			for (const operation of summary.cleanup.scope!.operations) {
				if (operation.operation_kind !== "shell" || done.has(`shell:${operation.operation_id}`)) continue;
				const codes = failures.get(operation.operation_id) ?? new Set<string>();
				for (const code of shellCodes) codes.add(code);
				failures.set(operation.operation_id, codes);
			}
		}
	}
	return { shells: failures, scope: scopeFailures };
}

function oneLine(text: string): string {
	const normalized = text.replace(/\s+/gu, " ").trim();
	return normalized.length > 300 ? `${normalized.slice(0, 300)}…` : normalized;
}
