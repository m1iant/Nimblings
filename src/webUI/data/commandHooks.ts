import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { CommandResultDTO } from "../../core";
import {
	type FlowRunRestartCommandInput,
	type ConversationInterruptCommandInput,
	commandClient,
	type FlowRunCommandInput,
} from "./commandClient";
import { qk } from "./queryKeys";

export function useControlCaptainTurnCommand() {
	return useCommandMutation(commandClient.controlCaptainTurn);
}

export function useResumeAgentTurnCommand() {
	return useCommandMutation(commandClient.resumeAgentTurn);
}

/** Re-read refusals/conflicts and ambiguous network outcomes without optimistic resolution. */
export function useAbandonInterruptedTurnCommand() {
	const client = useQueryClient();
	return useMutation({ mutationFn: commandClient.abandonInterruptedTurn, onSettled(ignoredData, ignoredError, input) {
		return client.invalidateQueries({ queryKey: ["read", input.sessionId] });
	} });
}

export function useConfirmGraphPreviewCommand() {
	return useCommandMutation(commandClient.confirmGraphPreview);
}

export function useRestoreGraphPreviewCommand() {
	return useCommandMutation(commandClient.restoreGraphPreview);
}

export function useUpdateAINodeCommand() {
	return useCommandMutation(commandClient.updateAINode);
}

export function useRunGraphVersionCommand() {
	return useCommandMutation(commandClient.runGraphVersion);
}

export function useRunGraphCommand() {
	return useCommandMutation(commandClient.runGraph);
}

export function usePauseFlowRunCommand() {
	return useCommandMutation((input: FlowRunCommandInput) =>
		commandClient.pauseFlowRun(input),
	);
}

export function useResumeFlowRunCommand() {
	return useCommandMutation((input: FlowRunCommandInput) =>
		commandClient.resumeFlowRun(input),
	);
}

export function useCancelFlowRunCommand() {
	return useCommandMutation((input: FlowRunCommandInput) =>
		commandClient.cancelFlowRun(input),
	);
}

export function useRestartFlowRunCommand() {
	return useCommandMutation((input: FlowRunRestartCommandInput) =>
		commandClient.restartFlowRun(input),
	);
}

export function useInterruptConversationCommand() {
	return useCommandMutation((input: ConversationInterruptCommandInput) =>
		commandClient.interruptConversation(input),
	);
}

export function useConfirmShellProcessEndedCommand() {
	return useCommandMutation(commandClient.confirmShellProcessEnded);
}

export function useMoveToolCallToBackgroundCommand() {
	return useCommandMutation(commandClient.moveToolCallToBackground);
}

export function useStopBackgroundAgentCommand() {
	return useCommandMutation(commandClient.stopBackgroundAgent);
}

export function useStopShellProcessCommand() {
	return useCommandMutation(commandClient.stopShellProcess);
}

function useCommandMutation<TInput>(
	mutationFn: (input: TInput) => Promise<CommandResultDTO>,
) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn,
		onSuccess(result) {
			return invalidateCommandResult(queryClient, result);
		},
	});
}

async function invalidateCommandResult(
	queryClient: ReturnType<typeof useQueryClient>,
	result: CommandResultDTO,
): Promise<void> {
	const refs = commandResultRefs(result);
	if (refs.some((ref) => ref.kind === "session")) {
		await queryClient.invalidateQueries({ queryKey: qk.sessions });
	}
	for (const ref of refs) {
		if (!("session_id" in ref) || typeof ref.session_id !== "string") continue;
		await queryClient.invalidateQueries({ queryKey: ["read", ref.session_id] });
		if (ref.kind === "graph_preview") {
			if (!ref.graph_preview_id) continue;
			await queryClient.invalidateQueries({
				queryKey: qk.graphPreview(ref.session_id, ref.graph_preview_id),
			});
		}
		if (ref.kind === "graph_version") {
			if (!ref.graph_version_id) continue;
			await queryClient.invalidateQueries({
				queryKey: qk.graphVersion(ref.session_id, ref.graph_version_id),
			});
		}
		if (ref.kind === "flow_run") {
			if (!ref.flow_run_id) continue;
			await queryClient.invalidateQueries({
				queryKey: qk.flowRun(ref.session_id, ref.flow_run_id),
			});
		}
		if (ref.kind === "node_run") {
			if (!ref.flow_run_id) continue;
			await queryClient.invalidateQueries({
				queryKey: qk.flowRun(ref.session_id, ref.flow_run_id),
			});
		}
		if (ref.kind === "operation") {
			if (!ref.operation_id) continue;
			await queryClient.invalidateQueries({
				queryKey: qk.operation(ref.session_id, ref.operation_id),
			});
		}
		if (ref.kind === "teammate") {
			await queryClient.invalidateQueries({
				queryKey: qk.teammates(ref.session_id),
			});
			if (!ref.teammate_id) continue;
			await queryClient.invalidateQueries({
				queryKey: qk.teammate(ref.session_id, ref.teammate_id),
			});
		}
	}
}

function commandResultRefs(result: CommandResultDTO): RuntimeRefLike[] {
	if (result.status === "accepted" && result.target_ref) {
		return [result.target_ref as RuntimeRefLike];
	}
	if (result.status === "completed" && result.result_ref) {
		return [result.result_ref as RuntimeRefLike];
	}
	if (result.status === "already_applied") {
		return [result.current_ref as RuntimeRefLike];
	}
	if (result.status === "command_conflict" && result.existing_result_ref) {
		return [result.existing_result_ref as RuntimeRefLike];
	}
	return [];
}

type RuntimeRefLike = {
	kind: string;
	session_id?: string;
	graph_preview_id?: string;
	graph_version_id?: string;
	flow_run_id?: string;
	operation_id?: string;
	teammate_id?: string;
};

/** Refresh winning storage facts on success, races and ambiguous network receipts. No optimistic cancellation. */
export function useCancelReminderAsUserCommand() {
 const client = useQueryClient();
 return useMutation({ mutationKey: ["reminder.cancel"], mutationFn: commandClient.cancelReminderAsUser, onSettled(ignoredData, ignoredError, input) {
  return client.invalidateQueries({ queryKey: ["read", input.sessionId] });
 } });
}
