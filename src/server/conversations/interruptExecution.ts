import { abortFencedTurns, driveTurn } from "../captain/turnDriver";
import type {
	QueueRunNowRequest,
	TurnInterruptRequest,
	TurnInterruptSummary,
} from "../../core";
import type {
	FlowRunMcpRuntimeCleanupService,
	FlowRunModelCancellationRegistry,
} from "../../execution";
import { stopShellProcessForCleanup } from "../../execution";
import type { SubmitCommandResult } from "../../storage";
import { notifyCommandProgress } from "../../storage";
import { readTurnInterruptSummarySync } from "../../storage";
import {
	markTurnInterruptCleanupPrepared,
	markTurnInterruptCleanupProgress,
	markTurnInterruptCleanupRetryRequired,
	submitQueueRunNowCommand,
	submitTurnInterruptCommand,
} from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { publishConversationTargetUpdated } from "../live";

export type InterruptExecutionService = {
	supports(target: {
		conversationId: string;
		turnId: string | null;
		nodeRunId?: string;
	}): boolean;
	submit(
		request: TurnInterruptRequest | QueueRunNowRequest,
	): SubmitCommandResult;
	retryCleanup(commandId: string): void;
	/** Await only the currently scheduled cleanup attempt, never replacement execution. */
	waitForCleanup?(commandId: string, timeoutMs?: number): Promise<boolean>;
	waitForIdle(): Promise<void>;
};

/** Durable transition first; asynchronous, exact resource cleanup precedes dispatch. */
export function createInterruptExecutionService(
	context: AppServerContext,
	deps: {
		aiNodeRuntimeAvailable: boolean;
		modelCancellationRegistry: FlowRunModelCancellationRegistry;
		mcpRuntimeCleanupService?: FlowRunMcpRuntimeCleanupService;
	},
): InterruptExecutionService {
	const cleaning = new Map<string, Promise<void>>();
	const dispatching = new Map<string, Promise<unknown>>();
	const changed = (summary: TurnInterruptSummary) => {
		notifyCommandProgress(context.db);
		publishConversationTargetUpdated(context, {
			conversationId: summary.conversation_id,
			serverMessageId: `server_push_interrupt_${summary.interrupt_command_id}_${summary.cleanup.status}`,
		});
	};
	const dispatch = (summary: TurnInterruptSummary) => {
		const work = driveTurn(context, { kind: "replacement", summary, dispatching });
		if (!work) return;
		dispatching.set(summary.replacement_turn_id, work);
		void work
			.catch((error) =>
				console.error(
					"[nimblings] Interrupt replacement dispatch failed:",
					error,
				),
			)
			.finally(() => {
				dispatching.delete(summary.replacement_turn_id);
			});
	};
	const clean = async (commandId: string) => {
		const initial = readTurnInterruptSummarySync(context.db, commandId);
		if (!initial) return;
		let summary: TurnInterruptSummary = initial;
		if (
			summary.cleanup.status === "not_required" ||
			summary.cleanup.status === "prepared"
		) {
			dispatch(summary);
			return;
		}
		const scope = summary.cleanup.scope;
		const required = summary.cleanup.required_event_seq;
		if (!scope || required === undefined)
			throw new Error(
				"Interruption cleanup is missing its exact required scope.",
			);
		const coordinate = {
			command_id: commandId,
			required_event_seq: required,
			scope,
		};
		const completed = new Set(summary.cleanup.completed_keys);
		const failures = new Set<string>();
		const progress = (keys: string[]) => {
			if (!keys.length) return;
			summary = markTurnInterruptCleanupProgress(context.db, {
				...coordinate,
				completed_keys: keys,
				now: context.now?.(),
			});
			for (const key of keys) completed.add(key);
			changed(summary);
		};
		// Abort every exact runtime before awaiting any external process cleanup.
		abortFencedTurns(context, { kind: "interrupt-cleanup", turnIds: scope.turn_ids, modelCancellationRegistry: deps.modelCancellationRegistry, failures });
		const toolIds = scope.operations
			.filter((operation) => operation.operation_kind === "tool")
			.map((operation) => operation.operation_id);
		const tools = context.db.sqlite
			.prepare(`SELECT tool.tool_invocation_id,tool.tool_id,COALESCE(model.turn_id,tool.direct_turn_id) AS turn_id
			FROM tool_invocations tool LEFT JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
			WHERE tool.tool_invocation_id IN (SELECT value FROM json_each(?))`)
			.all(JSON.stringify(toolIds)) as {
			tool_invocation_id: string;
			tool_id: string;
			turn_id: string | null;
		}[];
		const remainingTools = tools.filter(
			(tool) => !tool.turn_id || !completed.has(`turn:${tool.turn_id}`),
		);
		for (const turnId of scope.turn_ids) {
			if (completed.has(`turn:${turnId}`)) continue;
			try {
				const hasMcp = remainingTools.some(
					(tool) => tool.turn_id === turnId && tool.tool_id.startsWith("mcp:"),
				);
				if (hasMcp && !deps.mcpRuntimeCleanupService) {
					failures.add("interrupt_mcp_cleanup_unavailable");
					continue;
				}
				const result = await deps.mcpRuntimeCleanupService?.cleanupMcpRuntime({
					reason: "turn_interrupted",
					turnId,
					exactTurnOnly: true,
				});
				if (result?.failedServerIds?.length)
					failures.add("interrupt_mcp_cleanup_failed");
			} catch {
				failures.add("interrupt_mcp_cleanup_failed");
			}
		}
		// Atomic spawn admissions have no lingering handler; their child Turns are
		// included above. Every other captured invocation needs actual settlement,
		// including a foreground shell which has no managed process_ref.
		const handlerIds = remainingTools
			.filter((tool) => tool.tool_id !== "tool:agent.spawn")
			.map((tool) => tool.tool_invocation_id);
		if (handlerIds.length) {
			try {
				const result =
					await context.toolInvocationService?.waitForInvocationsToSettle?.({
						toolInvocationIds: handlerIds,
						timeoutMs: 1000,
					});
				if (!result || result.unavailable.length)
					failures.add("interrupt_tool_owner_unavailable");
				if (result?.pending.length)
					failures.add("interrupt_tool_cleanup_pending");
			} catch {
				failures.add("interrupt_tool_cleanup_failed");
			}
		}
		try {
			const compensation =
				await context.toolInvocationService?.retryPendingTerminalPersistenceCleanups(
					{
						toolInvocationIds: remainingTools.map(
							(tool) => tool.tool_invocation_id,
						),
					},
				);
			for (const item of compensation?.cleaned ?? [])
				if (
					item.resource_kind === "shell_process" &&
					scope.operations.some(
						(operation) =>
							operation.operation_kind === "shell" &&
							operation.operation_id === item.resource_id,
					)
				)
					progress([`shell:${item.resource_id}`]);
			if (compensation?.pending.length)
				failures.add("interrupt_tool_cleanup_failed");
		} catch {
			failures.add("interrupt_tool_cleanup_failed");
		}
		for (const operation of scope.operations) {
			if (
				operation.operation_kind !== "shell" ||
				completed.has(`shell:${operation.operation_id}`)
			)
				continue;
			try {
				const controller = context.shellProcessController;
				if (controller?.hasTerminalStopReceipt?.(operation.operation_id)) {
					progress([`shell:${operation.operation_id}`]);
					continue;
				}
				// A terminal DB fence alone never proves that a physical process exited.
				if (!controller?.snapshot?.(operation.operation_id)) {
					failures.add("interrupt_shell_owner_unavailable");
					continue;
				}
				const result = await stopShellProcessForCleanup(
					controller,
					operation.operation_id,
					"turn_interrupted",
					{ db: context.db, at: context.now?.() ?? new Date().toISOString() },
				);
				if (
					result.kind !== "terminal" ||
					!result.stopResult.found ||
					!["exited", "stopped", "killed"].includes(result.stopResult.status) ||
					controller.snapshot(operation.operation_id)
				) {
					failures.add("interrupt_shell_cleanup_failed");
					continue;
				}
				progress([`shell:${operation.operation_id}`]);
			} catch {
				failures.add("interrupt_shell_cleanup_failed");
			}
		}
		if (![...failures].some((code) => !code.startsWith("interrupt_shell_"))) {
			progress(
				scope.turn_ids
					.filter((turnId) => !completed.has(`turn:${turnId}`))
					.map((turnId) => `turn:${turnId}`),
			);
		}

		if (failures.size) {
			changed(
				markTurnInterruptCleanupRetryRequired(context.db, {
					...coordinate,
					failure_codes: [...failures],
					now: context.now?.(),
				}),
			);
			return;
		}
		summary = markTurnInterruptCleanupPrepared(context.db, {
			...coordinate,
			now: context.now?.(),
		});
		changed(summary);
		dispatch(summary);
	};
	const service: InterruptExecutionService = {
		supports(target) {
			const captainConversationMatch = context.db.sqlite
				.prepare(
					"SELECT 1 FROM conversations c JOIN actors a ON a.actor_id=c.owner_actor_id WHERE c.conversation_id=? AND a.actor_kind='captain'",
				)
				.get(target.conversationId);
			return captainConversationMatch
				? context.captainInteractionService?.supportsInputInterruption === true
				: deps.aiNodeRuntimeAvailable;
		},
		submit(request) {
			const selected = "queue_scope" in request;
			const conversationId = selected
				? request.queue_scope.slice("conversation:".length)
				: request.conversation_id;
			const options = {
				runtimeAvailable: service.supports({
					conversationId,
					turnId: request.expected_turn_id,
					nodeRunId: request.expected_node_run_id,
				}),
			};
			const result = selected
				? submitQueueRunNowCommand(context.db, request, options)
				: submitTurnInterruptCommand(context.db, request, options);
			if (result.kind === "accepted" || result.kind === "idempotent")
				service.retryCleanup(result.command.command_id);
			return result;
		},
		retryCleanup(commandId) {
			if (cleaning.has(commandId)) return;
			const work = Promise.resolve()
				.then(() => clean(commandId))
				.catch((error) => {
					const summary = readTurnInterruptSummarySync(context.db, commandId);
					if (
						summary?.cleanup.scope &&
						summary.cleanup.required_event_seq !== undefined &&
						!["prepared", "not_required"].includes(summary.cleanup.status)
					) {
						changed(
							markTurnInterruptCleanupRetryRequired(context.db, {
								command_id: commandId,
								required_event_seq: summary.cleanup.required_event_seq,
								scope: summary.cleanup.scope,
								failure_codes: ["interrupt_cleanup_failed"],
								now: context.now?.(),
							}),
						);
					}
					throw error;
				});
			cleaning.set(commandId, work);
			void work
				.catch((error) =>
					console.error("[nimblings] Interrupt cleanup failed:", error),
				)
				.finally(() => cleaning.delete(commandId));
		},
		async waitForCleanup(commandId, timeoutMs = 1500) {
			const work = cleaning.get(commandId);
			if (!work) return true;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				return await Promise.race([
					work.then(() => true, () => true),
					new Promise<boolean>((resolve) => {
						timer = setTimeout(() => resolve(false), Math.max(0, Math.min(timeoutMs, 5000)));
					}),
				]);
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		},
		async waitForIdle() {
			while (cleaning.size) await Promise.allSettled([...cleaning.values()]);
		},
	};
	return service;
}
