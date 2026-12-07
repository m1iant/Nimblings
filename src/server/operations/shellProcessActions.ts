import {
	type CommandResultDTO,
	commandResultDTOSchema,
} from "../../core";
import {
	listActiveShellProcesses,
	shellProcessByToolOperationSync,
	confirmShellProcessEnded,
	readOpenNodeConversationInterruptsSync,
	readLatestEventSeq,
	settleManagedShell,
	stableJson,
} from "../../storage";
import type {
	AppServerContext,
	ServerPushReadModelHint,
} from "../bootstrap/contextTypes";
import {
	isActiveShellOperationStatus,
	operationDetailReadModelHint,
	operationRuntimeRef,
	shellProcessCleanupReadModelHints,
	shellProcessLaunchingOperationId,
	shellProcessReadModelHints,
	sessionProcessesReadModelHint,
} from "../readModel/detailDtos";
import { parseShellProcessStopRouteBody } from "../http/routeBodyParsers";
import type {
	SessionShellProcessCleanupDTO,
	ShellProcessConfirmEndedCommandInput,
	ShellProcessStopCommandInput,
	ShellProcessStopRouteParams,
	ShellProcessStopRouteResponse,
} from "./operationRouteContracts";
import { createTargetUpdatedPush } from "../live/pushEvents";
import {
	captureShellRuntimeFacts,
	describeShellProcessRuntime,
} from "./shellProcessRuntimeState";
import { END_RECORD_PENDING_NOTE, pendingEndConfirmation, stopShellProcessRecordingFacts, writePendingEndConfirmation } from "../../execution";

export async function stopShellProcessCommand(
	context: AppServerContext,
	input: ShellProcessStopCommandInput,
): Promise<CommandResultDTO> {
	const shellProcess = await shellProcessByToolOperationSync(
		context.db,
		input.operationId,
	);
	if (!shellProcess) {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: "cmd_shell_process_missing",
			command_type: "shell_process.stop",
			error: {
				code: "shell_process_not_found",
				message: "Shell process projection is missing for this operation.",
			},
			read_model_hint: operationDetailReadModelHint(context, input.operationId),
		});
	}

	const targetRef = operationRuntimeRef(context, input.operationId);
	const hint = operationDetailReadModelHint(context, input.operationId);
	const controller = context.shellProcessController;
	const retainedRuntimeOwner = controller?.snapshot?.(shellProcess.process_ref);
	// An earlier Stop let go of the process but could not write its end record: write only the record, never signal again.
	if (pendingEndConfirmation(shellProcess.process_ref) !== undefined && !retainedRuntimeOwner) {
		const written = writePendingEndConfirmation(context.db, shellProcess.process_ref, context.now?.() ?? new Date().toISOString());
		await publishShellProcessUpdated(context, input.operationId);
		if (written === "failed") return endRecordPendingResult(input, shellProcess.process_ref, pendingEndConfirmation(shellProcess.process_ref) ?? "", hint);
		return commandResultDTOSchema.parse({ status: "completed", command_id: input.clientCommandId, command_type: "shell_process.stop", result_ref: targetRef, read_model_hint: hint });
	}
	if (
		!isActiveShellOperationStatus(shellProcess.operation.operation_status) &&
		!retainedRuntimeOwner
	) {
		return commandResultDTOSchema.parse({
			status: "already_applied",
			current_ref: targetRef,
			read_model_hint: hint,
		});
	}
	const signal = input.signal ?? "SIGTERM";
	if (!controller) {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: input.clientCommandId,
			command_type: "shell_process.stop",
			error: {
				code: "shell_process_controller_unavailable",
				message: "No shell process controller is configured.",
			},
			read_model_hint: hint,
		});
	}

	const snapshot =
		retainedRuntimeOwner ??
		context.shellProcessSnapshotSource?.snapshot(shellProcess.process_ref);
	const settlement = isActiveShellOperationStatus(
		shellProcess.operation.operation_status,
	)
		? settleManagedShell(context.db, {
				process_ref: shellProcess.process_ref,
				outcome: "cancelled",
				...(context.now ? { terminal_at: context.now() } : {}),
				stdout_bytes: snapshot?.stdout.bytes,
				stderr_bytes: snapshot?.stderr.bytes,
				stdout_truncated: snapshot?.stdout.truncated,
				stderr_truncated: snapshot?.stderr.truncated,
				stdout_tail: snapshot?.stdout.text,
				stderr_tail: snapshot?.stderr.text,
				diagnostics: {
					code: "shell_stop_requested",
					observation_kind: "stop_fence",
					status: "stop_requested",
					stop_signal: signal,
					...(snapshot ? { pre_stop_snapshot_status: snapshot.status } : {}),
					requested_by: input.requestedBy,
					...(input.stoppedBy ? { stopped_by_agent: input.stoppedBy.kind === "teammate" ? { kind: "teammate", teammate_id: input.stoppedBy.teammateId } : { kind: "captain" } } : {}),
				},
			})
		: ({ kind: "already_terminal" } as const);
	if (settlement.kind !== "already_terminal") {
		publishShellOperationTargetUpdated(context, {
			operationId: input.operationId,
			terminalEventSeq: settlement.terminal_event_seq,
		});
	}

	// The same helper as the Flow cleanup, an Interrupt and a stopped Agent: two signal attempts, the stop facts the page reads, and an
	// end record that could not be written is kept pending (never a reason to signal again).
	const stopAttempt = await stopShellProcessRecordingFacts(
		controller,
		shellProcess.process_ref,
		undefined,
		context.now?.() ?? new Date().toISOString(),
		context.db,
		signal,
	);
	if (stopAttempt.kind === "retry_required") {
		// The page keeps showing "Stop failed" and offers a retry for as long as this host holds the process.
		await publishShellProcessUpdated(context, input.operationId);
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: input.clientCommandId,
			command_type: "shell_process.stop",
			error: {
				code: "shell_process_kill_failed",
				message:
					"The durable Shell stop fence committed, but the exact process owner remained after two signal attempts.",
				details: {
					process_ref: shellProcess.process_ref,
					attempts: 2,
					last_status: stopAttempt.last_attempt === "threw" ? "threw" : "kill_failed",
				},
			},
			read_model_hint: hint,
		});
	}
	if (stopAttempt.confirmation_write_failed !== undefined) {
		await publishShellProcessUpdated(context, input.operationId);
		return endRecordPendingResult(input, shellProcess.process_ref, stopAttempt.confirmation_write_failed, hint);
	}
	// The runtime has let go: Stopping becomes Stopped.
	await publishShellProcessUpdated(context, input.operationId);
	return commandResultDTOSchema.parse({
		status: "completed",
		command_id: input.clientCommandId,
		command_type: "shell_process.stop",
		result_ref: targetRef,
		read_model_hint: hint,
	});
}

function endRecordPendingResult(input: ShellProcessStopCommandInput, processRef: string, cause: string, hint: ServerPushReadModelHint): CommandResultDTO {
	return commandResultDTOSchema.parse({
		status: "failed",
		command_id: input.clientCommandId,
		command_type: "shell_process.stop",
		error: {
			code: "shell_process_end_record_pending",
			message: `${END_RECORD_PENDING_NOTE} Stop it again to write only the record; nothing is signalled again.`,
			details: { process_ref: processRef, cause },
		},
		read_model_hint: hint,
	});
}

/**
 * "Confirm it has ended": the user checked that a process whose ending nobody could
 * vouch for (unknown after a restart, or a Stop the host could not finish) is gone. It records that one fact and sends
 * no signal, never kills by PID, and touches nothing the host holds. Only those two states may be confirmed; a second
 * confirmation changes nothing.
 */
export async function confirmShellProcessEndedCommand(
	context: AppServerContext,
	input: ShellProcessConfirmEndedCommandInput,
): Promise<CommandResultDTO> {
	const failed = (code: string, message: string, hint?: ServerPushReadModelHint) =>
		commandResultDTOSchema.parse({
			status: "failed",
			command_id: input.clientCommandId,
			command_type: "shell_process.confirm_ended",
			error: { code, message },
			...(hint ? { read_model_hint: hint } : {}),
		});
	const shellProcess = await shellProcessByToolOperationSync(context.db, input.operationId);
	if (!shellProcess) {
		return failed("shell_process_not_found", "No background shell process was started by this operation.");
	}
	const hint = operationDetailReadModelHint(context, input.operationId);
	const targetRef = operationRuntimeRef(context, input.operationId);
	const runtime = describeShellProcessRuntime(context, shellProcess, captureShellRuntimeFacts(context, shellProcess.process_ref));
	if (runtime.stopped_by?.reason === "user_confirmed_ended") {
		return commandResultDTOSchema.parse({ status: "already_applied", current_ref: targetRef, read_model_hint: hint });
	}
	if (!runtime.can_confirm_ended) {
		return failed(
			"shell_process_not_confirmable",
			`Only a process whose ending is unknown or whose Stop could not finish can be confirmed as ended; this one is ${runtime.state}.`,
			hint,
		);
	}
	const confirmed = confirmShellProcessEnded(context.db, {
		process_ref: shellProcess.process_ref,
		...(input.at ? { at: input.at } : {}),
	});
	// Reuse the existing person's confirmation, preserving its provenance. It is
	// not a successful host Stop and must not release any other interrupted scope.
	for (const scope of readOpenNodeConversationInterruptsSync(context.db)) {
		if (scope.state === "prepared" || !scope.operations.some(op => op.operation_id === shellProcess.process_ref)) continue;
		await context.executionControlService?.interruptConversation({ conversationId: scope.conversation_id, expectedTurnId: scope.old_turn_id,
			clientCommandId: scope.client_command_id, requestedBy: { actorId: "actor_captain" } });
	}
	await publishShellProcessUpdated(context, input.operationId);
	if (confirmed.kind === "already_confirmed") {
		return commandResultDTOSchema.parse({ status: "already_applied", current_ref: targetRef, read_model_hint: hint });
	}
	return commandResultDTOSchema.parse({
		status: "completed",
		command_id: input.clientCommandId,
		command_type: "shell_process.confirm_ended",
		result_ref: targetRef,
		read_model_hint: hint,
	});
}

export async function postShellProcessConfirmEndedRoute(
	context: AppServerContext,
	params: ShellProcessStopRouteParams,
	body: unknown,
): Promise<ShellProcessStopRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return { http_status: 404, body: { status: "not_found", session_id: params.sessionId, operation_id: params.operationId } };
	}
	const shellProcess = await shellProcessByToolOperationSync(context.db, params.operationId);
	if (!shellProcess) {
		return { http_status: 404, body: { status: "not_found", session_id: context.sessionId, operation_id: params.operationId } };
	}
	const parsed = parseShellProcessStopRouteBody(context, params, body);
	if (parsed.status === "invalid_request") return { http_status: 400, body: parsed };
	return {
		http_status: 200,
		body: await confirmShellProcessEndedCommand(context, {
			operationId: params.operationId,
			clientCommandId: parsed.clientCommandId,
			requestedBy: parsed.requestedBy,
		}),
	};
}

let shellProcessPushCounter = 0;

/** Tells open pages that a background process changed: the Processes list and the launching call's detail. */
export async function publishShellProcessUpdated(
	context: AppServerContext,
	launchingOperationId: string | readonly string[],
): Promise<void> {
	const operationIds = typeof launchingOperationId === "string" ? [launchingOperationId] : [...new Set(launchingOperationId)];
	if (!context.serverPushBus) return;
	try {
		shellProcessPushCounter += 1;
		context.serverPushBus.publish(
			createTargetUpdatedPush({
				sessionId: context.sessionId,
				serverMessageId: `server_push_shell_process_${operationIds[0] ?? "list"}_${Date.now()}_${shellProcessPushCounter}`,
				latestEventSeq: await readLatestEventSeq(context.db),
				affectedTargets: operationIds.map((id) => operationRuntimeRef(context, id)),
				readModelHints: [
					sessionProcessesReadModelHint(context),
					...operationIds.map((id) => operationDetailReadModelHint(context, id)),
				],
			}),
		);
	} catch {
		// Best-effort: the stored state is the truth and clients refetch through the command's hint.
	}
}

function publishShellOperationTargetUpdated(
	context: AppServerContext,
	input: { operationId: string; terminalEventSeq: number },
): void {
	if (!context.serverPushBus) return;
	try {
		context.serverPushBus.publish(
			createTargetUpdatedPush({
				sessionId: context.sessionId,
				serverMessageId: `server_push_shell_stop_${input.operationId}_${input.terminalEventSeq}`,
				latestEventSeq: input.terminalEventSeq,
				affectedTargets: [operationRuntimeRef(context, input.operationId)],
				readModelHints: shellProcessReadModelHints(
					context,
					input.operationId,
				),
			}),
		);
	} catch {
		// Live notifications are best-effort; the durable Shell state is already
		// committed and clients can refetch through the returned read-model hint.
	}
}

export async function postShellProcessStopRoute(
	context: AppServerContext,
	params: ShellProcessStopRouteParams,
	body: unknown,
): Promise<ShellProcessStopRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				operation_id: params.operationId,
			},
		};
	}

	const shellProcess = await shellProcessByToolOperationSync(
		context.db,
		params.operationId,
	);
	if (!shellProcess) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: context.sessionId,
				operation_id: params.operationId,
			},
		};
	}

	const parsed = parseShellProcessStopRouteBody(context, params, body);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}

	return {
		http_status: 200,
		body: await stopShellProcessCommand(context, {
			operationId: params.operationId,
			clientCommandId: parsed.clientCommandId,
			requestedBy: parsed.requestedBy,
			signal: parsed.signal,
		}),
	};
}

export async function cleanupSessionShellProcesses(
	context: AppServerContext,
): Promise<SessionShellProcessCleanupDTO> {
	if (!context.shellProcessCleanupService) {
		return {
			status: "unavailable",
			session_id: context.sessionId,
			reason: "session_close",
			error: {
				code: "shell_process_cleanup_unavailable",
				message: "No shell process cleanup service is configured.",
			},
		};
	}
	const result =
		await context.shellProcessCleanupService.cleanupManagedProcesses({
			reason: "session_close",
		});
	if ((result.failures?.length ?? 0) > 0) {
		const shellFailures =
			result.failures?.filter(
				(failure) => failure.component === "shell_process",
			) ?? [];
		// A failed cleanup leaves the process held and its Stop askable again: tell open pages now.
		await publishShellProcessUpdated(
			context,
			shellFailures.flatMap((failure) => {
				const launching = shellProcessLaunchingOperationId(context, failure.processRef);
				return launching ? [launching] : [];
			}),
		);
		return {
			status: "unavailable",
			session_id: context.sessionId,
			reason: "session_close",
			error: {
				code: "shell_process_cleanup_failed",
				message: `Session cleanup retained ${result.failures?.length ?? 0} exact process owner(s).`,
				details: {
					process_refs: shellFailures.map((failure) => failure.processRef),
					cleanup_failures: shellFailures.map((failure) => ({
						resource_kind: "shell_process",
						resource_id: failure.processRef,
						status: "retained",
						...(failure.attempts !== undefined
							? { attempts: failure.attempts }
							: {}),
						...(failure.fallback_terminal_failure_code
							? {
									fallback_terminal_failure_code:
										failure.fallback_terminal_failure_code,
								}
							: {}),
						...(failure.last_failure_code
							? { last_failure_code: failure.last_failure_code }
							: {}),
					})),
				},
			},
		};
	}
	return {
		status: "completed",
		session_id: context.sessionId,
		reason: "session_close",
		observed_process_refs: result.observations.map(
			(observation) => observation.processRef,
		),
		skipped_process_refs: result.skipped.map((skipped) => skipped.processRef),
		latest_event_seq: result.latestEventSeq,
		read_model_hints: shellProcessCleanupReadModelHints(context, result),
	};
}

export async function observeManagedShellProcessNaturalExits(
	context: AppServerContext,
): Promise<SessionShellProcessCleanupDTO> {
	if (
		!context.shellProcessCleanupService ||
		!context.shellProcessNaturalExitSource
	) {
		return {
			status: "unavailable",
			session_id: context.sessionId,
			reason: "natural_exit",
			error: {
				code: "shell_process_natural_exit_observer_unavailable",
				message: "No shell process natural-exit observer is configured.",
			},
		};
	}
	const snapshots = context.shellProcessNaturalExitSource.listExitedProcesses();
	const result =
		await context.shellProcessCleanupService.observeNaturalExitedProcesses({
			snapshots,
		});
	const consumedRefs = new Set([
		...result.observations.map((observation) => observation.processRef),
		...result.skipped
			.filter((skipped) => skipped.reason === "inactive")
			.map((skipped) => skipped.processRef),
	]);
	for (const processRef of consumedRefs) {
		context.shellProcessNaturalExitSource.forgetExitedProcess(processRef);
	}
	return {
		status: "completed",
		session_id: context.sessionId,
		reason: "natural_exit",
		observed_process_refs: result.observations.map(
			(observation) => observation.processRef,
		),
		skipped_process_refs: result.skipped.map((skipped) => skipped.processRef),
		latest_event_seq: result.latestEventSeq,
		read_model_hints: shellProcessCleanupReadModelHints(context, result),
	};
}

export async function observeManagedShellProcessLostProcesses(
	context: AppServerContext,
): Promise<SessionShellProcessCleanupDTO> {
	if (
		!context.shellProcessCleanupService ||
		!context.shellProcessNaturalExitSource
	) {
		return {
			status: "unavailable",
			session_id: context.sessionId,
			reason: "lost_reconciliation",
			error: {
				code: "shell_process_lost_reconciliation_unavailable",
				message: "No shell process lost-process observer is configured.",
			},
		};
	}
	const naturalExitResult =
		await observeManagedShellProcessNaturalExits(context);
	if (naturalExitResult.status === "unavailable") {
		return {
			status: "unavailable",
			session_id: context.sessionId,
			reason: "lost_reconciliation",
			error: naturalExitResult.error,
		};
	}
	const checkedProcessRefs: string[] = [];
	const lostProcessRefs: string[] = [];
	let afterProcessRef: string | undefined;
	for (;;) {
		const activeRows = await listActiveShellProcesses(context.db, {
			afterProcessRef,
		});
		for (const row of activeRows) {
			checkedProcessRefs.push(row.process_ref);
			const snapshot = context.shellProcessNaturalExitSource.snapshot(
				row.process_ref,
			);
			if (!snapshot) lostProcessRefs.push(row.process_ref);
		}
		if (activeRows.length === 0) break;
		afterProcessRef = activeRows.at(-1)?.process_ref;
	}
	const result =
		await context.shellProcessCleanupService.observeLostManagedProcesses({
			processRefs: lostProcessRefs,
		});
	const lostHints = shellProcessCleanupReadModelHints(context, result);
	const readModelHints: ServerPushReadModelHint[] = [];
	const seenHints = new Set<string>();
	for (const hint of [...naturalExitResult.read_model_hints, ...lostHints]) {
		const key = stableJson(hint);
		if (seenHints.has(key)) continue;
		seenHints.add(key);
		readModelHints.push(hint);
	}
	const latestEventSeq = Math.max(
		naturalExitResult.latest_event_seq ?? 0,
		result.latestEventSeq ?? 0,
	);
	return {
		status: "completed",
		session_id: context.sessionId,
		reason: "lost_reconciliation",
		observed_process_refs: [
			...naturalExitResult.observed_process_refs,
			...result.observations.map((observation) => observation.processRef),
		],
		skipped_process_refs: [
			...naturalExitResult.skipped_process_refs,
			...result.skipped.map((skipped) => skipped.processRef),
		],
		checked_process_refs: checkedProcessRefs,
		missing_process_refs: lostProcessRefs,
		latest_event_seq: latestEventSeq === 0 ? undefined : latestEventSeq,
		read_model_hints: readModelHints,
	};
}
