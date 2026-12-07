import type { CommandDetailDTO } from "../../../../server/runtime/commandRouteContracts";
import type { ConversationTurnPageDTO } from "../../../../server/conversations/conversationTurnContracts";
import {
	PUBLIC_READ_POLL_INTERVAL_MS,
	type ActionDeadline,
	runWithinActionDeadline,
} from "./waitObserver";

type PublicRequest = {
	method: "GET" | "POST";
	path: string;
	body?: unknown;
	signal?: AbortSignal;
};

export type CaptainCommandTerminal = {
	command: CommandDetailDTO;
	turn: ConversationTurnPageDTO;
};

/** One admitted POST is followed by exact public Command and Turn reads. */
export async function waitForCaptainCommand(input: {
	action_id: string;
	client_command_id?: string;
	session_id: string;
	admission: Record<string, unknown>;
	deadline: ActionDeadline;
	request(request: PublicRequest): Promise<unknown>;
	resolve_terminal(terminal: CaptainCommandTerminal):
		| Promise<{
				result_ref?: Record<string, unknown>;
				failure_message?: string;
		  }>
		| { result_ref?: Record<string, unknown>; failure_message?: string };
	/** Authoring may stop at an authenticated missing ModelResponse while the Captain Turn remains open. */
	on_nonterminal?: (terminal: CaptainCommandTerminal) => void | Promise<void>;
	retry_delay?: (milliseconds: number) => Promise<void>;
}): Promise<Record<string, unknown>> {
	const commandId = input.admission.command_id;
	const target = input.admission.target_ref as
		| Record<string, unknown>
		| undefined;
	if (
		input.admission.status !== "accepted" ||
		typeof commandId !== "string" ||
		!commandId ||
		target?.kind !== "conversation" ||
		target.session_id !== input.session_id ||
		target.conversation_id !== "conversation_captain"
	) {
		throw new Error(
			"Accepted Captain command has no exact Session/Conversation admission.",
		);
	}
	const prefix = `/sessions/${encodeURIComponent(input.session_id)}`;
	const request = (path: string) =>
		runWithinActionDeadline(input.deadline, (signal) =>
			input.request({ method: "GET", path, signal }),
		);
	const failure = (message: string): Record<string, unknown> => ({
		...input.admission,
		status: "failed",
		error: { code: "captain_user_message_failed", message },
	});
	const clientCommandId = input.client_command_id ?? `normalized_${input.action_id.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`;
	let appliedTurnId: string | undefined;
	while (true) {
		const command = (await request(
			`${prefix}/commands/${encodeURIComponent(commandId)}`,
		)) as CommandDetailDTO;
		if (
			command.status !== "ok" ||
			command.kind !== "command" ||
			command.session_id !== input.session_id ||
			command.command_id !== commandId ||
			command.command_type !== "captain.send_message" ||
			command.queue.scope !== "conversation:conversation_captain" ||
			command.target.kind !== "conversation_send" ||
			command.target.conversation_id !== "conversation_captain" ||
			!command.target.input_item_id
		) {
			throw new Error("Captain Command read differs from the admitted command.");
		}
		if (
			command.command_status === "cancelled" ||
			command.command_status === "failed"
		) {
			return failure(
				`The admitted Captain command settled as ${command.command_status}: ${command.failure_code ?? "no failure code"}.`,
			);
		}
		if (command.command_status === "applied") {
			if (
				command.effect?.kind !== "turn" ||
				!command.effect.turn_id ||
				(appliedTurnId && appliedTurnId !== command.effect.turn_id)
			) {
				throw new Error(
					"Applied Captain Command has no stable exact Turn effect.",
				);
			}
			appliedTurnId = command.effect.turn_id;
			const turn = (await request(
				`${prefix}/conversations/conversation_captain/turns/${encodeURIComponent(appliedTurnId)}`,
			)) as ConversationTurnPageDTO;
			if (
				turn.status !== "ok" ||
				turn.kind !== "conversation_turn" ||
				turn.session_id !== input.session_id ||
				turn.conversation_id !== "conversation_captain" ||
				turn.turn_id !== appliedTurnId ||
				turn.turn.turn_id !== appliedTurnId ||
				turn.turn.conversation_id !== "conversation_captain" ||
				turn.turn_status !== turn.turn.status ||
				turn.turn.input_item_id !== command.target.input_item_id ||
				turn.turn.input_item?.accepted_command_id !== commandId ||
				turn.turn.input_item.accepted_client_command_id !== clientCommandId
			) {
				throw new Error(
					"Captain Turn read is not the exact applied input of this normalized command.",
				);
			}
			if (
				["completed", "failed", "cancelled", "interrupted"].includes(
					turn.turn_status,
				)
			) {
				const terminal = await runWithinActionDeadline(
					input.deadline,
					() => input.resolve_terminal({ command, turn }),
				);
				if (turn.turn_status !== "completed") {
					return failure(
						terminal.failure_message ??
							turn.turn.failure?.message ??
							`The exact Captain Turn settled as ${turn.turn_status}.`,
					);
				}
				if (!terminal.result_ref)
					throw new Error(
						"Completed Captain Turn has no resolved native result reference.",
					);
				return {
					...input.admission,
					status: "completed",
					result_ref: terminal.result_ref,
				};
			}
			await input.on_nonterminal?.({ command, turn });
		} else if (command.command_status !== "queued") {
			throw new Error("Captain Command has an unsupported execution state.");
		}
		await runWithinActionDeadline(input.deadline, () =>
			(input.retry_delay ?? delay)(PUBLIC_READ_POLL_INTERVAL_MS),
		);
	}
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((done) => setTimeout(done, milliseconds));
}
