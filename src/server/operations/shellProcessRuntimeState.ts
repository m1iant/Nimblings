import { captainShellExitNoticeId, type JsonValue } from "../../core";
import { pendingEndConfirmation, shellStopFacts } from "../../execution";
import { isAncestorStopCode, isShellStopFenceDiagnostics, readNoticeDeliveryStatusSync, readShellProcessEndConfirmationSync, type ShellProcessDetailFact, type ShellProcessEndConfirmation } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type {
	ProcessStoppedByDTO,
	ShellProcessEndReason,
	ShellProcessRuntimeDTO,
	ShellProcessRuntimeOwner,
	ShellProcessRuntimeState,
	ShellProcessStopAttemptDTO,
} from "./processRouteContracts";

/**
 * The one place that turns stored Shell facts plus this host's memory into what
 * the page says about a background process.
 * The Processes list, the Operation detail of the launching call and the live
 * output route all call it.
 */

let hostStartedAtMs = Date.now();

/** Test seam: a later host start makes an older stored ending unconfirmable. */
export function setShellProcessHostStartedAtForTests(valueMs: number): void {
	hostStartedAtMs = valueMs;
}

/** When this host started, epoch ms: a Stop that ended before it was never confirmed by this host. */
export function shellProcessHostStartedAtMs(): number {
	return hostStartedAtMs;
}

export function resetShellProcessRuntimeStateForTests(): void {
	shellStopFacts.reset();
	hostStartedAtMs = Date.now();
}

type Diagnostics = {
	/** A named Agent that stopped the process with tool:shell.stop. */
	stoppedByAgent?: { kind: "captain" } | { kind: "teammate"; teammateId: string };
	code?: string;
	observationKind?: string;
	cleanupReason?: string;
	errorCode?: string;
};

/** Owner and stop facts taken at one moment by a reader that must not mix two moments. */
export type ShellRuntimeCapture = {
	held?: boolean;
	stopFailure?: ShellProcessStopAttemptDTO | undefined;
	stopInFlight?: boolean;
};

export function captureShellRuntimeFacts(
	context: Pick<AppServerContext, "shellProcessController">,
	processRef: string,
): ShellRuntimeCapture {
	return {
		held: context.shellProcessController?.snapshot?.(processRef) !== undefined,
		stopFailure: shellStopFacts.failure(processRef),
		stopInFlight: shellStopFacts.isInFlight(processRef),
	};
}

export function describeShellProcessRuntime(
	context: Pick<AppServerContext, "db" | "shellProcessController">,
	shellProcess: ShellProcessDetailFact,
	/** A reader that took the owner fact at the same moment as its stored facts passes it in. */
	options: ShellRuntimeCapture = {},
): ShellProcessRuntimeDTO {
	const status = shellProcess.operation.operation_status;
	const active = status === "starting" || status === "running";
	const held =
		options.held ??
		context.shellProcessController?.snapshot?.(shellProcess.process_ref) !==
			undefined;
	const diagnostics = readDiagnostics(shellProcess.diagnostics_json);
	// A person's "it has ended" settles a process whose ending nobody could vouch for; the host's memory no longer matters.
	const stored = active ? undefined : readEndConfirmation(context, shellProcess.process_ref);
	// A Stop that succeeded is written when the host lets go. A reader that captured the process as still held saw the moment before that,
	// so it must not mix in the confirmation that landed since (one moment per read); a person's confirmation always counts.
	const confirmation = stored && (stored.confirmed_by === "user" || !held) ? stored : undefined;
	// Only a person's confirmation is the end reason; a Stop that succeeded (confirmed by the system) keeps its own reason.
	const userConfirmed = confirmation?.confirmed_by === "user";
	const endReason = active ? undefined : userConfirmed ? "user_confirmed_ended" : endReasonOf(shellProcess, diagnostics);
	const stopFence = isStopFence(diagnostics);
	const ownerWhenReleased = unconfirmedByRestart(
		shellProcess,
		diagnostics,
		stopFence,
	)
		? "unknown"
		: "released";
	const runtimeOwner: ShellProcessRuntimeOwner = held
		? "held"
		: active
			? "unknown"
			: ownerWhenReleased;
	const attempt = held
		? ("stopFailure" in options ? options.stopFailure : shellStopFacts.failure(shellProcess.process_ref))
		: undefined;
	const inFlight =
		held && (options.stopInFlight ?? shellStopFacts.isInFlight(shellProcess.process_ref));

	let state: ShellProcessRuntimeState;
	if (active) state = status;
	else if (confirmation) state = "stopped";
	// A held process whose ending is a Stop: under way, or failed and askable again. Not "still stopping" forever.
	else if (held && stopFence) state = inFlight ? "stopping" : "stop_failed";
	else if (held) state = endedState(shellProcess, endReason);
	else if (runtimeOwner === "unknown") state = "unknown";
	else state = endedState(shellProcess, endReason);

	// This host stopped it and still owes the record: Stop is offered again, and only writes the record.
	const recordPending = !active && !held && !confirmation && pendingEndConfirmation(shellProcess.process_ref) !== undefined;
	const noticeExhausted = noticeDeliveryExhausted(context, shellProcess);
	const stoppedBy = active ? undefined : userConfirmed && confirmation ? confirmedBy(confirmation.confirmed_at) : stoppedByOf(shellProcess, diagnostics);
	return {
		state,
		...(endReason ? { end_reason: endReason } : {}),
		runtime_owner: runtimeOwner,
		can_stop: !confirmation && (active || (held && stopFence) || recordPending),
		...(recordPending ? { end_record_pending: true as const } : {}),
		...(!confirmation && (state === "unknown" || state === "stop_failed") ? { can_confirm_ended: true as const } : {}),
		...(stoppedBy ? { stopped_by: stoppedBy } : {}),
		...(confirmation ? { end_confirmation: confirmation.reason } : {}),
		...(attempt && !inFlight && !confirmation ? { stop_attempt: attempt } : {}),
		stops_with: stopsWith(shellProcess),
		...(noticeExhausted ? { notice_delivery_exhausted: true as const } : {}),
	};
}

function readEndConfirmation(
	context: Pick<AppServerContext, "db">,
	processRef: string,
): ShellProcessEndConfirmation | undefined {
	try {
		return readShellProcessEndConfirmationSync(context.db, processRef);
	} catch {
		return undefined;
	}
}

function confirmedBy(at: string): ProcessStoppedByDTO {
	return { kind: "user", label: "User", reason: "user_confirmed_ended", at };
}

/**
 * Who ended a process on purpose, from what the ending recorded. A page Stop is the user's (only the page can ask for one);
 * a cleanup that ended it for a larger thing (the Flow, the Session, a Turn, recovery) is the system's. A natural exit, a
 * loss, and any ending that recorded no reason have no stopper: the page shows a dash, it never guesses.
 */
function stoppedByOf(shellProcess: ShellProcessDetailFact, diagnostics: Diagnostics): ProcessStoppedByDTO | undefined {
	const at = shellProcess.operation.terminal_at ?? undefined;
	if (diagnostics.code === "shell_stop_requested") {
		const agent = diagnostics.stoppedByAgent;
		if (agent?.kind === "captain") return { kind: "captain", label: "Captain", reason: "shell_stop_tool", ...(at ? { at } : {}) };
		if (agent?.kind === "teammate") return { kind: "teammate", label: `Teammate ${agent.teammateId}`, reason: "shell_stop_tool", ...(at ? { at } : {}) };
		return { kind: "user", label: "User", reason: "page_stop", ...(at ? { at } : {}) };
	}
	if (diagnostics.observationKind === "stop_fence" && diagnostics.cleanupReason) {
		return { kind: "system", label: "System", reason: diagnostics.cleanupReason, ...(at ? { at } : {}) };
	}
	// Stopped together with the Agent Turn that started it (who stopped that Turn is on the Agent's row).
	if (isAncestorStopCode(diagnostics.code)) {
		return { kind: "system", label: "System", reason: "turn_interrupted", ...(at ? { at } : {}) };
	}
	return undefined;
}

function readDiagnostics(value: JsonValue | undefined): Diagnostics {
	const record = asRecord(value);
	if (!record) return {};
	const error = asRecord(record.error);
	const agent = asRecord(record.stopped_by_agent);
	const stoppedByAgent: Diagnostics["stoppedByAgent"] = agent?.kind === "captain"
		? { kind: "captain" }
		: agent?.kind === "teammate" && typeof agent.teammate_id === "string" ? { kind: "teammate", teammateId: agent.teammate_id } : undefined;
	return {
		...(stoppedByAgent ? { stoppedByAgent } : {}),
		code: typeof record.code === "string" ? record.code : undefined,
		observationKind:
			typeof record.observation_kind === "string"
				? record.observation_kind
				: undefined,
		cleanupReason:
			typeof record.cleanup_reason === "string"
				? record.cleanup_reason
				: undefined,
		errorCode: typeof error?.code === "string" ? error.code : undefined,
	};
}

function isStopFence(diagnostics: Diagnostics): boolean {
	return isShellStopFenceDiagnostics(diagnostics.code, diagnostics.observationKind);
}

/**
 * A Stop writes its ending before the signal is sent, so after a host restart
 * nothing can say whether the signal ever reached the process. The same holds
 * for the restart recovery's own "loss unknown" ending.
 */
function unconfirmedByRestart(
	shellProcess: ShellProcessDetailFact,
	diagnostics: Diagnostics,
	stopFence: boolean,
): boolean {
	if (diagnostics.code === "process_loss_unknown") return true;
	if (!stopFence) return false;
	const endedAt = Date.parse(shellProcess.operation.terminal_at ?? "");
	return Number.isFinite(endedAt) && endedAt < hostStartedAtMs;
}

function endReasonOf(
	shellProcess: ShellProcessDetailFact,
	diagnostics: Diagnostics,
): ShellProcessEndReason {
	if (diagnostics.code === "process_loss_unknown") return "host_restart";
	if (diagnostics.code === "shell_stop_requested") return diagnostics.stoppedByAgent ? "agent_stop" : "page_stop";
	if (isAncestorStopCode(diagnostics.code)) return "turn_interrupted";
	if (diagnostics.observationKind === "stop_fence") {
		switch (diagnostics.cleanupReason) {
			case "flow_terminal":
				return "flow_ended";
			case "session_close":
				return "session_closed";
			case "session_kill":
				return "session_killed";
			case "turn_interrupted":
				return "turn_interrupted";
			case "recovery_cancel":
				return "recovery";
			default:
				return "unknown";
		}
	}
	if (
		diagnostics.observationKind === "lost" ||
		diagnostics.errorCode === "shell_process_lost"
	) {
		return "lost";
	}
	const terminal = shellProcess.terminal;
	if (terminal?.kind === "exit" || terminal?.kind === "signal") return "exited";
	return "unknown";
}

function endedState(
	shellProcess: ShellProcessDetailFact,
	endReason: ShellProcessEndReason | undefined,
): ShellProcessRuntimeState {
	switch (endReason) {
		case "exited":
			return "exited";
		case "page_stop":
		case "agent_stop":
		case "flow_ended":
		case "session_closed":
		case "session_killed":
		case "turn_interrupted":
		case "recovery":
			return "stopped";
		case "lost":
			return "lost";
		default:
			return shellProcess.terminal?.kind === "exit" ? "exited" : "unknown";
	}
}

function stopsWith(shellProcess: ShellProcessDetailFact): "flow" | "session" {
	const fromNode = Boolean(shellProcess.node_run_id);
	if (fromNode && shellProcess.cleanup_policy?.kill_on_flow_terminal !== false) {
		return "flow";
	}
	return "session";
}

/** Its end notice was sent three times and none of them reached the model (storage reads the delivery rows). */
function noticeDeliveryExhausted(
	context: Pick<AppServerContext, "db">,
	shellProcess: ShellProcessDetailFact,
): boolean {
	try {
		// The notice id is the call's: a command that is told of nothing has no delivery rows, so it is never exhausted.
		return readNoticeDeliveryStatusSync(context.db, { kind: "runtime_notice", id: captainShellExitNoticeId(shellProcess.origin_tool_invocation_id) }).exhausted;
	} catch {
		return false;
	}
}

function asRecord(
	value: JsonValue | undefined,
): Record<string, JsonValue> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, JsonValue>)
		: undefined;
}
