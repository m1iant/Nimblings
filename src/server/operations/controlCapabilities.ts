import { type CreateAppServerContextWithoutCaptainInput } from "../bootstrap/createAppServerContext";
import {
	createIntrospectionToolHandlers,
	createAgentStopToolHandlers,
	createShellStopToolHandlers,
	createCancelReminderToolHandlers,
	createScheduleReminderToolHandlers,
	type ToolRuntimeCapabilityInput,
	type ShellStopOutcome,
	type ShellStopToolCapabilities,
} from "../../tools";
import { createCaptainStopCapabilities } from "../captain/captainStop";
import { createCaptainReminderCapabilities, createReminderCancelCapabilities } from "../runtime/reminderCapabilities";
import { checkCaptainReminders } from "../runtime/reminderWatch";
import { readIntrospection, type SessionDbHandle, stopShellTargetAllowed } from "../../storage";
import { readIntrospectionGraph } from "../graphs/introspectionGraphRead";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { stopShellProcessCommand } from "./operationShell";
import { shellCallerIsNamedAgent } from "./shellNotifyCaller";


/**
 * tool:shell.stop for a named Agent outside any graph: stop one background shell command by
 * its process_ref, also one another named Agent started ("Captain and a Teammate can control each other"). It is the page's Stop
 * (`stopShellProcessCommand`: the stop fence, the signals, the settlement and the end record are the same), asked by the caller, and
 * recorded as the caller's (`stopped_by_agent` in the process diagnostics) so Processes and the Turn's inspector say who stopped it.
 * The command's owner is told that it ended, as for any command.
 *
 * Reach: a command that Captain or a named Teammate started outside any graph node. A command a graph node started belongs to the
 * Flow and is not stopped here; a Nimbling has no background commands. Whether to stop somebody else's is the caller's judgement; the
 * tool description says to do it only when the user asks or it is really necessary.
 */
export function createNamedAgentShellStopCapabilities(deps: { context: () => AppServerContext }): ShellStopToolCapabilities {
	return {
		callerIsNamedAgent: (context) => shellCallerIsNamedAgent(deps.context().db, context),
		async stop(input, toolContext): Promise<ShellStopOutcome> {
			const context = deps.context();
			const db = context.db;
			const target = db.sqlite.prepare(`
				SELECT process.process_ref, process.origin_tool_invocation_id AS operation_id, owner_actor.actor_kind AS owner_kind, owner_actor.teammate_id AS owner_teammate_id,
				       owner_turn.turn_id AS owner_turn_id, owner_turn.node_run_id AS owner_node_run_id
				FROM shell_processes process
				LEFT JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
				LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
				LEFT JOIN turns owner_turn ON owner_turn.turn_id=call.turn_id
				LEFT JOIN actors owner_actor ON owner_actor.actor_id=owner_turn.actor_id
				WHERE process.process_ref=?
			`).get(input.process_ref) as { process_ref: string; operation_id: string; owner_kind: string | null; owner_teammate_id: string | null; owner_turn_id: string | null; owner_node_run_id: string | null } | null | undefined;
			if (!target) return refused("shell_process_not_found", `No background shell process ${input.process_ref} in this Session. Pass the process_ref a background shell.exec call returned, or one the Processes page shows.`);
			const startedByNamedAgent = stopShellTargetAllowed(db, target);
			if (!startedByNamedAgent)
				return refused("shell_stop_forbidden", `Process ${input.process_ref} was not started by Captain or by a Teammate outside a graph node (a graph node's commands belong to its Flow), so it cannot be stopped here.`);
			const owner = target.owner_kind === "captain" ? "Captain" : `Teammate ${target.owner_teammate_id}`;

			const caller = db.sqlite.prepare(`SELECT actor.actor_id AS actor_id, actor.actor_kind AS actor_kind, actor.teammate_id AS teammate_id, turn_row.conversation_id AS conversation_id
				FROM turns turn_row JOIN conversations conversation ON conversation.conversation_id=turn_row.conversation_id
				JOIN actors actor ON actor.actor_id=conversation.owner_actor_id WHERE turn_row.turn_id=?`).get(toolContext.provenance.turn_id ?? "") as
				{ actor_id: string; actor_kind: string; teammate_id: string | null; conversation_id: string } | null | undefined;
			if (!caller) return refused("shell_stop_forbidden", "The call has no Turn of a named Agent, so it cannot stop a command.");
			const result = await stopShellProcessCommand(context, {
				operationId: target.operation_id,
				clientCommandId: `shell_stop_${toolContext.tool_invocation_id}`,
				requestedBy: { actorId: caller.actor_id, conversationId: caller.conversation_id, ...(toolContext.provenance.turn_id ? { turnId: toolContext.provenance.turn_id } : {}) },
				stoppedBy: caller.actor_kind === "teammate" && caller.teammate_id ? { kind: "teammate", teammateId: caller.teammate_id } : { kind: "captain" },
			});
			if (result.status === "completed") return { status: "stopped", process_ref: input.process_ref, owner };
			if (result.status === "already_applied") return { status: "already_ended", process_ref: input.process_ref, owner };
			const message = result.status === "failed" ? result.error.message : `The stop of ${input.process_ref} was not accepted.`;
			return refused("shell_stop_failed", `${message} Check whether the process still runs before starting a replacement on its ports or files.`);
		},
	};
}

function refused(code: Extract<ShellStopOutcome, { status: "refused" }>["code"], message: string): ShellStopOutcome {
	return { status: "refused", code, message };
}



export function defaultScheduleReminderCapability(context: () => AppServerContext): ToolRuntimeCapabilityInput {
	return {
		capability_id: "runtime.reminder_set",
		display_name: "Captain set reminder",
		phase: "phase2",
		handlers: createScheduleReminderToolHandlers(createCaptainReminderCapabilities({
			db: () => context().db,
			now: () => context().now?.() ?? new Date().toISOString(),
			afterScheduled: () => { checkCaptainReminders(context()); },
		})),
	};
}

export function defaultShellStopCapability(context: () => AppServerContext): ToolRuntimeCapabilityInput {
	return {
		capability_id: "runtime.shell_stop",
		display_name: "Named Agent shell stop",
		phase: "phase2",
		handlers: createShellStopToolHandlers(createNamedAgentShellStopCapabilities({ context })),
	};
}

export function defaultCancelReminderCapability(context: () => AppServerContext): ToolRuntimeCapabilityInput {
	return {
		capability_id: "runtime.reminder_cancel",
		display_name: "Cancel reminder",
		phase: "phase2",
		handlers: createCancelReminderToolHandlers(createReminderCancelCapabilities({
			db: () => context().db,
			now: () => context().now?.() ?? new Date().toISOString(),
			afterCancelled: () => { checkCaptainReminders(context()); },
		})),
	};
}

export function defaultAgentStopCapability(context: () => AppServerContext): ToolRuntimeCapabilityInput {
	return {
		capability_id: "runtime.agent_stop",
		display_name: "Captain agent stop",
		phase: "phase2",
		handlers: createAgentStopToolHandlers(createCaptainStopCapabilities({
			db: () => context().db,
			abortFencedTurns: (turnIds) => { context().agentRuntime?.abortFencedTurns(turnIds); },
			shellProcessController: () => context().shellProcessController,
			scratchManager: () => context().scratchManager,
		})),
	};
}

export function defaultStorageIntrospectionCapability(
	input: CreateAppServerContextWithoutCaptainInput,
	context: () => AppServerContext,
): ToolRuntimeCapabilityInput {
	return {
		capability_id: "runtime.introspection.storage",
		display_name: "Behavioral introspection",
		phase: "phase2",
		handlers: createIntrospectionToolHandlers((domain, request, toolContext) =>
			domain === "graph"
				? readIntrospectionGraph(context(), request)
				: input.db.transaction(tx => readIntrospection(tx, domain, request, toolContext)),
		),
	};
}
