import type { CaptainTurnService } from "../../turnLoop";
import { readToolResultFollowups } from "../../execution";
import type { ToolResultFollowupSnapshot } from "../../modelContext";
import { type ToolInvocationExecution, USER_INPUT_REQUEST_TOOL_ID } from "../../tools";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { CaptainExecutionControlHandle } from "./captainExecutionControl";

type CaptainModelToolCall = NonNullable<
	Awaited<ReturnType<CaptainTurnService["runTurn"]>>["toolCall"]
>;

/**
 * Waits for a single Captain model response's real Tool result Items. Deferred
 * Agent work is settled through its normalized dependency owner before the
 * following Captain ModelCall is composed.
 */
export async function waitForCaptainToolBatchSettlement(input: {
	context: AppServerContext;
	turnId: string;
	toolCalls: readonly CaptainModelToolCall[];
	executions: readonly ToolInvocationExecution[];
	control: CaptainExecutionControlHandle;
}): Promise<ToolResultFollowupSnapshot[]> {
	const expected = new Set(input.toolCalls.map((call) => call.tool_call_id));
	const hasDeferred = input.executions.some(
		(execution) => execution.result.completion === "deferred",
	);
	// A questionnaire waits for a person, often for minutes: look for the answer less often.
	const pollMs = input.toolCalls.some((call) => call.tool_id === USER_INPUT_REQUEST_TOOL_ID) ? 250 : 10;
	for (;;) {
		await input.control.checkpoint();
		if (hasDeferred) {
			await input.context.agentRuntime?.drainParentDependencies(
				input.turnId,
			);
		}
		const snapshots = readToolResultFollowups(
			input.context.db,
			input.turnId,
		)
			.map(({ snapshot }) => snapshot)
			.filter(
				(snapshot) =>
					typeof snapshot.toolCallId === "string" &&
					expected.has(snapshot.toolCallId),
			);
		const byToolCall = new Map(
			snapshots.map((snapshot) => [snapshot.toolCallId, snapshot]),
		);
		if (byToolCall.size === expected.size) {
			return input.toolCalls.map((call) => {
				const snapshot = byToolCall.get(call.tool_call_id);
				if (!snapshot) {
					throw new Error(
						`Captain Tool result ${call.tool_call_id} disappeared during settlement.`,
					);
				}
				return snapshot;
			});
		}
		if (!hasDeferred) {
			throw new Error(
				"Captain Tool batch completed without an exact durable Tool-result Item.",
			);
		}
		await input.control.checkpoint();
		await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
	}
}
