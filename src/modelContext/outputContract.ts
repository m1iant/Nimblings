import { AI_NODE_OUTPUT_PROMPT } from "../prompts";
import {
	OUTPUT_CONTRACT_LAYER_PRIORITY,
	type BuildOutputContractInput,
	type BuildOutputContractResult,
	type ModelOutputContract,
} from "./types";

const COMPLETE_TOOL = "tool:ai_node.complete" as const;
const FAIL_TOOL = "tool:ai_node.fail" as const;
const INPUT_REQUEST_TOOL = "tool:user.input_request" as const;

export function buildOutputContractLayer(
	input: BuildOutputContractInput = {},
): BuildOutputContractResult {
	const visible =
		input.availableToolIds === undefined
			? null
			: new Set(input.availableToolIds);
	const completionTools = [COMPLETE_TOOL, FAIL_TOOL].filter(
		(tool) => visible === null || visible.has(tool),
	) as ModelOutputContract["completion_tools"];
	const { resultContract, ...prompt } = AI_NODE_OUTPUT_PROMPT({
		resultContractText: input.resultContractText,
		completionTools,
		inputRequestTool: INPUT_REQUEST_TOOL,
		inputRequestVisible: visible === null || visible.has(INPUT_REQUEST_TOOL),
		behavioralVerdicts: input.behavioralValidator
			? (input.behavioralValidator.verdictValues ?? [
					"pass",
					"fail",
					"needs_user",
				])
			: undefined,
		requiresStructuredUserInput: input.requiresStructuredUserInput === true,
	});
	const contract: ModelOutputContract = {
		result_text_required: true,
		completion_tools: completionTools,
		input_request_tool: INPUT_REQUEST_TOOL,
		result_contract_text: resultContract,
		structured_result_hint: input.structuredResultHint,
	};
	return {
		contract,
		item: {
			kind: "output_contract",
			role_hint: "developer",
			layer: "output_contract",
			...prompt,
			provenance: input.provenance ?? { component: "llm-context" },
			priority: input.layerPriority ?? OUTPUT_CONTRACT_LAYER_PRIORITY,
		},
	};
}
