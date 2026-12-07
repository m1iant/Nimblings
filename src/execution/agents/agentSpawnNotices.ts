import { DEFAULT_TOOL_OUTPUT_TOKEN_LIMIT, firstLineWithin, TOOL_OUTPUT_BYTE_HARD_CAP } from "../../core";
import {
	deliverAgentSpawnNoticesIntoTurn,
	readAgentSpawnChildOutcomeSync,
	readUndeliveredAgentSpawnNoticesForTurnSync,
	type SessionDbHandle,
	type UndeliveredAgentSpawnNotice,
	type StorageReader,
} from "../../storage";

/**
 * The result of a background spawn reaches its caller as a runtime notice. The notice says it comes from the
 * runtime, never from the user, and names the spawn, the Agent and how its round ended.
 */

/** A notice's result text is cut like an ordinary tool result: the default model-visible tool-output size. */
const NOTICE_RESULT_MAX_BYTES = Math.min(TOOL_OUTPUT_BYTE_HARD_CAP, DEFAULT_TOOL_OUTPUT_TOKEN_LIMIT);

/**
 * What the caller's model reads.
 */
export function AGENT_SPAWN_NOTICE_TEXT(input: {
	agentSpawnId: string;
	modelToolCallId?: string;
	agentLabel: string;
	actorId: string;
	task?: string;
	status: "completed" | "failed" | "cancelled" | "interrupted";
	result?: string;
	error?: { code: string; message: string };
	/** Who stopped a cancelled or interrupted round, in words: "you", "Captain", "Teammate tester", "the user"; absent when the runtime ended it or it is not recorded. */
	stoppedBy?: string;
	/** Why an interrupted round stopped, when it is recorded: a host restart (startup recovery marks it). */
	interruptedBy?: "host_restart";
}): string {
	const restart = input.status === "interrupted" && input.interruptedBy === "host_restart";
	const outcome = {
		completed: "finished its task",
		failed: "failed",
		cancelled: `was stopped before it finished${input.stoppedBy ? ` by ${input.stoppedBy}` : ""}`,
		// A restart is said only when recovery recorded it; a round the user (or anyone) interrupted says who; otherwise no cause is guessed.
		interrupted: restart ? "was interrupted by a host restart and was not run again" : `was interrupted${input.stoppedBy ? ` by ${input.stoppedBy}` : ""}`,
	}[input.status];
	const lines = [
		`[Runtime notice, not a user message] ${input.agentLabel} (actor_id ${input.actorId}) ${outcome}: the agent.spawn ${input.agentSpawnId}${input.modelToolCallId ? ` (your tool call ${input.modelToolCallId})` : ""} that you started with mode "background".`,
	];
	if (input.task) lines.push(`Task: ${firstLineWithin(input.task, 300)}`);
	if (input.status === "completed") lines.push("Result:", input.result ?? "(the Agent gave no text)");
	if (input.status === "failed")
		lines.push(`Error: ${input.error ? `${input.error.code}: ${input.error.message}` : "the Agent failed without a recorded reason."}`);
	if (input.status === "cancelled") lines.push("Nothing more will come from this spawn.");
	if (input.status === "interrupted")
		lines.push(restart
			? "Its work may be partly done. Check what it changed before relying on it, and spawn it again if you still need the result."
			: input.stoppedBy === "the user"
				? "Its work may be partly done. Check what it changed before relying on it. Nothing more will come from this spawn. The user stopped it, so whether to run it again is for the user to say."
				: "Its work may be partly done. Check what it changed before relying on it.");
	return lines.join("\n");
}

/** Keeps the head and the tail of a long result, like the model-visible cut of a long tool output. */
function boundedResult(text: string): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= NOTICE_RESULT_MAX_BYTES) return text;
	const head = Math.floor(NOTICE_RESULT_MAX_BYTES * 0.75);
	const tail = NOTICE_RESULT_MAX_BYTES - head;
	const decode = (slice: Buffer) => slice.toString("utf8").replace(/�/g, "");
	return `${decode(bytes.subarray(0, head))}\n[… ${bytes.length - NOTICE_RESULT_MAX_BYTES} bytes of the result omitted …]\n${decode(bytes.subarray(bytes.length - tail))}`;
}

/** Who stopped a round, as its starter reads it: itself ("you"), Captain, a Teammate, the user; nothing for the runtime's own ends. */
function stopperWords(stopper: { kind: string; actor_id?: string; teammate_id?: string } | undefined, notice: UndeliveredAgentSpawnNotice): string | undefined {
	if (!stopper) return undefined;
	if (stopper.kind === "captain") return notice.caller_actor_kind === "captain" ? "you" : "Captain";
	if (stopper.kind === "teammate") return stopper.actor_id !== undefined && stopper.actor_id === notice.caller_actor_id ? "you" : `Teammate ${stopper.teammate_id ?? ""}`.trim();
	if (stopper.kind === "user") return "the user";
	return undefined;
}

export function agentSpawnNoticeText(db: StorageReader, notice: UndeliveredAgentSpawnNotice): string {
	const outcome = readAgentSpawnChildOutcomeSync(db, notice.child_turn_id);
	const label = notice.child_actor_kind === "teammate" && notice.child_teammate_id
		? `Teammate ${notice.child_teammate_id}`
		: notice.child_actor_kind === "nimbling" ? "Nimbling" : "Agent";
	return AGENT_SPAWN_NOTICE_TEXT({
		agentSpawnId: notice.agent_spawn_id,
		...(notice.model_tool_call_id ? { modelToolCallId: notice.model_tool_call_id } : {}),
		agentLabel: label,
		actorId: notice.child_actor_id,
		...(notice.task_text ? { task: notice.task_text } : {}),
		status: notice.child_status,
		...(outcome.text !== undefined ? { result: boundedResult(outcome.text) } : {}),
		...(outcome.error ? { error: outcome.error } : {}),
		...(stopperWords(outcome.stopped_by, notice) ? { stoppedBy: stopperWords(outcome.stopped_by, notice) as string } : {}),
		...(outcome.stopped_by?.kind === "system" && outcome.stopped_by.reason === "host_restart" ? { interruptedBy: "host_restart" as const } : {}),
	});
}

/**
 * Hands every ended, undelivered notify round to the running Turn, before its next model request.
 * Returns how many notices were added.
 */
export function deliverAgentSpawnNoticesForTurn(db: SessionDbHandle, turnId: string, at?: string): number {
	const notices = readUndeliveredAgentSpawnNoticesForTurnSync(db, turnId);
	if (notices.length === 0) return 0;
	return deliverAgentSpawnNoticesIntoTurn(db, {
		turn_id: turnId,
		notices: notices.map((notice) => ({ agent_spawn_id: notice.agent_spawn_id, text: agentSpawnNoticeText(db, notice) })),
		...(at ? { at } : {}),
	}).length;
}
