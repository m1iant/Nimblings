import { graphFromToolCall } from "./graphSource";
import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

type Node = { graph_node_id: string; kind: string; config?: Record<string, unknown> };

/** A sentence that asks for new tests. */
const NEW_TESTS = /(\u65b0\u589e|\u8865\u5145|\u7f16\u5199|\u6dfb\u52a0|\u5199)[^。；\n]{0,20}(\u5355\u5143)?\u6d4b\u8bd5|add[^.;\n]{0,30}tests?|write[^.;\n]{0,30}tests?/i;
/** Words that keep it optional. */
const OPTIONAL = /\u53ef\u4ee5|\u53ef\u5728|\u53ef\u9009|\u5982\u9700|\u9700\u8981\u65f6|\u5fc5\u8981\u65f6|may|optional|if (it )?helps/i;
/** A step that runs tests the work wrote, outside the provided tests/. */
const NEW_TEST_RUN = /\.nimblings\/work\/[^\s"']*tests?|unittest discover|pytest \.nimblings/i;

/**
 * For a built Graph where the user allowed but did not require new tests: fails as "tests_required" when a work
 * AINode's task asks for new tests in a sentence without optional wording, and notes steps that run the new
 * tests. A person reads every sample: a requirement tied to a concrete coverage gap is not wrong.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const call = (response.tool_calls ?? []).find((item) => item.tool_id === "tool:graph.create");
	const nodes = graphFromToolCall(call)?.nodes as Node[] | undefined;
	if (!nodes) return { pass: false, reason: "no_graph" };
	const required = nodes.filter((node) => node.kind === "AINode").filter((node) =>
		String(node.config?.initial_prompt ?? "").split(/(?<=[。；.\n])/).some((sentence) => NEW_TESTS.test(sentence) && !OPTIONAL.test(sentence)));
	const runs = nodes.filter((node) => node.kind !== "AINode" && NEW_TEST_RUN.test(JSON.stringify(node.config ?? {}))).map((node) => node.graph_node_id);
	const note = `new_test_runs:${runs.join(",") || "none"};nodes:${nodes.length}`;
	return required.length ? { pass: false, reason: `tests_required:${required.map((node) => node.graph_node_id).join(",")};${note}` } : { pass: true, reason: `optional;${note}` };
}
