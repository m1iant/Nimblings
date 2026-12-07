import { useId } from "react";
import type { CommandResultDTO } from "../../../core";
import { useConversationCommandExecutor } from "./conversationInputHooks";
import { type ConversationInputCell } from "./conversationInputStore";
import { useInputCell } from "./useConversationInputStore";
import { type PreparedConversationCommand } from "./conversationInputTransport";
import { conversationTransportFailure } from "./conversationInputTransport";

type ActionJob = {
	command: PreparedConversationCommand;
	onAccepted?: (result: CommandResultDTO) => void;
	onFailed?: (error: unknown) => void;
};
export type InputActionState = {
	busy: boolean;
	pending?: ActionJob;
	feedback?: {
		text: string;
		error: boolean;
		retry: boolean;
		expiresAt?: number;
	};
};

function publishFeedback(
	cell: ConversationInputCell<InputActionState>,
	state: InputActionState,
) {
	cell.set(state);
	const feedback = state.feedback;
	if (!feedback?.expiresAt) return;
	setTimeout(
		() => {
			if (cell.get().value.feedback === feedback)
				cell.set((current) => ({ ...current, feedback: undefined }));
		},
		Math.max(0, feedback.expiresAt - Date.now()),
	);
}

/** The page owner retains the exact admitted intent across editor unmounts and ambiguous retries. */
export async function executeInputAction(
	cell: ConversationInputCell<InputActionState>,
	job: ActionJob,
	submit: (command: PreparedConversationCommand) => Promise<CommandResultDTO>,
): Promise<void> {
	if (cell.get().value.busy) return;
	cell.set({ busy: true, pending: job });
	let result: CommandResultDTO;
	try {
		result = await submit(job.command);
	} catch (error) {
		const failure = conversationTransportFailure(error);
		const committedCleanup =
			failure?.code === "cleanup_retry_required" &&
			(job.command.intent === "interrupt" || job.command.intent === "run_now");
		const retry = !committedCleanup && failure?.disposition === "same_command";
		publishFeedback(cell, {
			busy: false,
			pending: retry ? job : undefined,
			feedback: {
				text: committedCleanup
					? "Input accepted; stopping previous work needs attention. Use Retry stopping in the conversation."
					: (failure?.message ??
						"The request could not be prepared. Review the input and try again."),
				error: true,
				retry,
			},
		});
		if (committedCleanup && failure?.result) job.onAccepted?.(failure.result);
		else job.onFailed?.(error);
		return;
	}
	publishFeedback(cell, {
		busy: false,
		feedback: {
			text: inputCommandReceipt(job.command.intent, result),
			error: false,
			retry: false,
			expiresAt: Date.now() + 4000,
		},
	});
	job.onAccepted?.(result);
}

export function useConversationInputAction(scope?: string) {
	const localId = useId();
	const state = useInputCell<InputActionState>(
		`action:${scope ?? localId}`,
		() => ({ busy: false }),
	);
	const submit = useConversationCommandExecutor();
	return {
		busy: state.value.busy,
		locked: state.value.busy || Boolean(state.value.pending),
		feedback: state.value.feedback,
		run: (
			prepare: () => PreparedConversationCommand,
			onAccepted?: ActionJob["onAccepted"],
			onFailed?: ActionJob["onFailed"],
		) => {
			if (state.cell.get().value.busy || state.cell.get().value.pending) return;
			try {
				void executeInputAction(
					state.cell,
					{ command: prepare(), onAccepted, onFailed },
					submit,
				);
			} catch (error) {
				publishFeedback(state.cell, {
					busy: false,
					feedback: {
						text:
							conversationTransportFailure(error)?.message ??
							(error instanceof Error
								? error.message
								: "Review the input before sending."),
						error: true,
						retry: false,
					},
				});
			}
		},
		retry: () => {
			const pending = state.cell.get().value.pending;
			if (pending) void executeInputAction(state.cell, pending, submit);
		},
	};
}

export function inputCommandReceipt(
	intent: PreparedConversationCommand["intent"],
	result: CommandResultDTO,
): string {
	if (intent === "steer")
		return "Message accepted. Delivery to the next model request is shown in the conversation.";
	if (intent === "run_now")
		return result.status === "accepted"
			? "Accepted. Stopping the current work before the selected input starts."
			: "Replacement prepared. Follow its progress in the conversation.";
	if (intent === "answer") return "Answer accepted.";
	if (intent === "session_control") return "Session control accepted.";
	return "Change accepted. The list will refresh.";
}

export function InputActionFeedback(props: {
	action: ReturnType<typeof useConversationInputAction>;
	/** Show only failures: the control's own state already says the action took effect. */
	errorsOnly?: boolean;
}) {
	const { action } = props;
	if (!action.feedback || (props.errorsOnly && !action.feedback.error)) return null;
	return (
		<div
			className={
				action.feedback.error
					? "command-error input-action-feedback"
					: "muted input-action-feedback"
			}
			role={action.feedback.error ? "alert" : "status"}
		>
			<span>{action.feedback.text}</span>
			{action.feedback.retry ? (
				<button
					type="button"
					className="text-button"
					disabled={action.busy}
					onClick={action.retry}
				>
					Retry same action
				</button>
			) : null}
		</div>
	);
}
