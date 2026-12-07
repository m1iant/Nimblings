import { flowTeammatesBusyDetailsSchema, type CommandResultDTO, type FlowTeammatesBusyDetails } from "../../core";

export type RunRefusal = { message: string; commandId?: string; details?: FlowTeammatesBusyDetails };

/** Preserve only the server's admission receipt; never infer blockers from its English message. */
export function commandRefusal(caught: unknown): RunRefusal {
	const refusal: RunRefusal = {message:commandErrorMessage(caught)};
	if (caught instanceof CommandRequestRejectedError && caught.result.status === "failed") {
		refusal.commandId = caught.result.command_id;
		if (caught.result.error.code === "flow_teammates_busy") {
			const details = flowTeammatesBusyDetailsSchema.safeParse(caught.result.error.details);
			if (details.success) refusal.details = details.data;
		}
	}
	return refusal;
}

export class CommandRouteError extends Error {
	readonly statusCode?: number;
	readonly body?: unknown;

	constructor(
		message: string,
		input: { statusCode?: number; body?: unknown } = {},
	) {
		super(message);
		this.name = "CommandRouteError";
		this.statusCode = input.statusCode;
		this.body = input.body;
	}
}

export class CommandRequestRejectedError extends CommandRouteError {
	readonly result: CommandResultDTO;

	constructor(result: CommandResultDTO) {
		super(commandResultMessage(result), { body: result });
		this.name = "CommandRejectedError";
		this.result = result;
	}
}

function commandResultMessage(result: CommandResultDTO): string {
	if (result.status === "failed") {
		if (result.command_type === "flow_run.restart") {
			const copy: Record<string, string> = {
				active_flow_run_exists: "Another FlowRun is active. Wait for it to finish or stop it before restarting.",
				session_paused: "Continue the Session before restarting this run.",
				session_kill_in_progress: "Wait for the Session Kill to finish before restarting.",
				flow_queue_held: "The FlowRun queue is on hold. Release it before restarting.",
				flow_queue_pending: "Another FlowRun is queued ahead of this one. Wait for it to start or cancel it before restarting.",
			};
			return copy[result.error.code] ?? "This run could not restart. Refresh the page and try again.";
		}
		return result.error.message;
	}
	if (result.status === "command_conflict") {
		return "That command id was already used for a different request.";
	}
	return "Command was not accepted.";
}

export function commandErrorMessage(caught: unknown): string {
	if (caught && typeof caught === "object" && "result" in caught) {
		const result = (caught as { result?: CommandResultDTO }).result;
		if (result) return commandResultMessage(result);
	}
	if (caught instanceof Error) return caught.message;
	return "Command failed.";
}

export function serverNetworkErrorMessage(error: unknown): string {
	const detail =
		error instanceof Error &&
		error.message &&
		!/^failed to fetch$/i.test(error.message)
			? ` (${error.message})`
			: "";
	return `Could not reach the Nimblings server. Check that it is still running and that the local network or proxy allows localhost.${detail}`;
}
