import { submitAINodeUserMessage } from "./aiNodeMessage";
import type {
	ContinueAINodeAfterTurnCommandInput,
	ExecutionControlCommandResult,
	ExecutionServicesDeps,
} from "../../types";

const AI_NODE_CONTINUE_FALLBACK_HANDOFF_TEXT =
	"The user chose to continue to the next step, with nothing to add.";

export async function continueAINodeAfterTurn(
	deps: ExecutionServicesDeps,
	input: ContinueAINodeAfterTurnCommandInput,
): Promise<ExecutionControlCommandResult> {
	const result = await submitAINodeUserMessage(deps, {
		nodeRunId: input.nodeRunId,
		messageText:
			input.handoffText?.trim() || AI_NODE_CONTINUE_FALLBACK_HANDOFF_TEXT,
		clientCommandId: input.clientCommandId,
		requestedBy: input.requestedBy,
	});
	return { ...result, commandType: "ai_node.continue" };
}
