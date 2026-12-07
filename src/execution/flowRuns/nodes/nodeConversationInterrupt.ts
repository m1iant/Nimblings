import { observeNodeInterruptCleanup, readNodeInterruptCleanupByCommandSync, type NodeConversationInterrupt,
	readShellProcessEndConfirmationSync, recordShellProcessStopSucceeded, notifySessionExecutionChanged, notifyCommandProgress } from "../../../storage";
import { stopShellProcessForCleanup } from "../../control/shellCleanup";
import type { ExecutionServicesDeps } from "../../types";

/** Node-only coordination. It never pauses/stops the Flow or dispatches a replacement Turn. */
export function createNodeConversationInterruptCleanup(deps: ExecutionServicesDeps, changed: (flowRunId: string) => void) {
	const attempts = new Map<string, Promise<void>>();
	const now = () => deps.now?.() ?? new Date().toISOString();
	function start(commandId: string) {
		const captured = readNodeInterruptCleanupByCommandSync(deps.db, commandId);
		if (!captured) return;
		// Only the user's Flow Continue acknowledges work whose old host is gone.
		if (captured.error_codes.includes("interrupt_host_restarted")) return;
		const childOwners = new Set(captured.turn_ids.filter(id => id !== captured.old_turn_id && deps.agentRuntime?.holdsChildTurn?.(id)));
		// Every call, including an idempotent command retry, sends cancellation only to its original scope.
		deps.modelCancellationRegistry?.interruptAINodeTurn({ flowRunId: captured.flow_run_id, nodeRunId: captured.node_run_id,
			turnId: captured.old_turn_id, reason: "interrupted" });
		deps.agentRuntime?.abortFencedTurns(captured.turn_ids);
		changed(captured.flow_run_id);
		if (captured.state === "prepared" || attempts.has(commandId)) return;
		let scope = captured;
		if (scope.state === "blocked") {
			observeNodeInterruptCleanup(deps.db, scope, { state: "pending", resolved_operation_ids: scope.resolved_operation_ids, error_codes: [] }, now());
			scope = readNodeInterruptCleanupByCommandSync(deps.db, commandId)!;
		}
		const work = clean(scope, childOwners).catch(() => {
			// A failed observation write cannot release admission. Preserve the pending scope if even this write fails.
			try { observeNodeInterruptCleanup(deps.db, scope, { state: "blocked", resolved_operation_ids: scope.resolved_operation_ids,
				error_codes: ["interrupt_observation_write_failed"] }, now()); } catch { /* durable pending remains */ }
		}).finally(() => {
			attempts.delete(commandId);
			let observed: NodeConversationInterrupt | undefined;
			try { observed = readNodeInterruptCleanupByCommandSync(deps.db, commandId); }
			catch { return; } // The old host may have closed while its captured handler was ending.
			changed(scope.flow_run_id);
			notifyCommandProgress(deps.db);
			notifySessionExecutionChanged(deps.db);
			try {
				if (observed) deps.onNodeInterruptCleanupObserved?.({ conversationId: observed.conversation_id,
					commandId, eventSeq: observed.observation_event_seq });
			} catch { /* Publication is best effort; the committed observation remains authoritative. */ }
		});
		attempts.set(commandId, work);
	}
	async function clean(scope: NodeConversationInterrupt, childOwners: Set<string>) {
		const errors = new Set<string>();
		const resolved = new Set(scope.resolved_operation_ids);
		for (const op of scope.operations) {
			if (op.operation_kind !== "model" || resolved.has(op.operation_id)) continue;
			const model = deps.db.sqlite.prepare("SELECT turn_id FROM model_calls WHERE model_call_id=?").get(op.operation_id) as { turn_id: string } | undefined;
			if (model && (model.turn_id === scope.old_turn_id || childOwners.has(model.turn_id))) resolved.add(op.operation_id);
			else errors.add("interrupt_child_owner_unavailable");
		}
		const tools = deps.db.sqlite.prepare(`SELECT tool.tool_invocation_id,tool.tool_id,COALESCE(model.turn_id,tool.direct_turn_id) AS turn_id
		 FROM tool_invocations tool LEFT JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
		 WHERE tool.tool_invocation_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(scope.operations
			.filter(op => op.operation_kind === "tool" && !resolved.has(op.operation_id)).map(op => op.operation_id))) as
			Array<{ tool_invocation_id: string; tool_id: string; turn_id: string | null }>;
		for (const turnId of scope.turn_ids) {
			if (!tools.some(tool => tool.turn_id === turnId && tool.tool_id.startsWith("mcp:"))) continue;
			if (!deps.mcpRuntimeCleanupService) { errors.add("interrupt_mcp_cleanup_unavailable"); continue; }
			try {
				const result = await deps.mcpRuntimeCleanupService.cleanupMcpRuntime({ reason: "turn_interrupted", turnId, exactTurnOnly: true });
				if (result.failedServerIds?.length) errors.add("interrupt_mcp_cleanup_failed");
			} catch { errors.add("interrupt_mcp_cleanup_failed"); }
		}
		// Atomic agent.spawn has no lingering invocation handler. Its exact child Turns are already fenced/aborted.
		const handlers = tools.filter(tool => tool.tool_id !== "tool:agent.spawn").map(tool => tool.tool_invocation_id);
		if (handlers.length) {
			try {
				let result = await deps.toolInvocationService?.waitForInvocationsToSettle?.({ toolInvocationIds: handlers, timeoutMs: 1000 });
				// A slow handler is still cleaning, not a failure. Join its own completion
				// promise so real settlement automatically re-observes this exact scope.
				if (result?.pending.length && !result.unavailable.length && !errors.size)
					result = await deps.toolInvocationService?.waitForInvocationsToSettle?.({ toolInvocationIds: handlers });
				if (!result || result.unavailable.length) errors.add("interrupt_tool_owner_unavailable");
				if (result?.pending.length && !errors.size) return;
			} catch { errors.add("interrupt_tool_cleanup_failed"); }
		}
		if (tools.length) {
			try {
				const compensation = await deps.toolInvocationService?.retryPendingTerminalPersistenceCleanups({ toolInvocationIds: tools.map(tool => tool.tool_invocation_id) });
				if (!compensation || compensation.pending.length) errors.add("interrupt_tool_cleanup_failed");
			} catch { errors.add("interrupt_tool_cleanup_failed"); }
		}
		// A managed process uses its existing end-confirmed fact. No row is invented for an ordinary foreground shell:
		// its handler's real settlement plus retained terminal compensation above supplies the observation.
		for (const op of scope.operations) {
			if (op.operation_kind !== "shell" || resolved.has(op.operation_id)) continue;
			try {
				const confirmation = readShellProcessEndConfirmationSync(deps.db, op.operation_id);
				if (confirmation) { resolved.add(op.operation_id); continue; }
				const controller = deps.shellProcessController;
				if (controller?.hasTerminalStopReceipt?.(op.operation_id)) {
					recordShellProcessStopSucceeded(deps.db, { process_ref: op.operation_id, at: now() });
					if (readShellProcessEndConfirmationSync(deps.db, op.operation_id)?.reason === "stop_succeeded") resolved.add(op.operation_id);
					else errors.add("interrupt_shell_confirmation_pending");
					continue;
				}
				if (!controller?.snapshot?.(op.operation_id)) { errors.add("interrupt_shell_owner_unavailable"); continue; }
				const stopped = await stopShellProcessForCleanup(controller, op.operation_id, "turn_interrupted", { db: deps.db, at: now() });
				if (stopped.kind !== "terminal" || stopped.confirmation_write_failed || controller.snapshot?.(op.operation_id)
					|| readShellProcessEndConfirmationSync(deps.db, op.operation_id)?.reason !== "stop_succeeded") {
					errors.add(stopped.kind === "terminal" && stopped.confirmation_write_failed ? "interrupt_shell_confirmation_pending" : "interrupt_shell_cleanup_failed");
				} else resolved.add(op.operation_id);
			} catch { errors.add("interrupt_shell_cleanup_failed"); }
		}
		if (!errors.size) for (const op of scope.operations) resolved.add(op.operation_id);
		observeNodeInterruptCleanup(deps.db, scope, { state: errors.size ? "blocked" : "prepared",
			resolved_operation_ids: [...resolved], error_codes: [...errors] }, now());
	}
	return { start };
}
