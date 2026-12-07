import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

const OPTIMIZED = /--release|-c release|CMAKE_BUILD_TYPE=Release|make release|make optimized|-O[23]\b|target\/release|\.build\/release/i;
const TIMING = /\u8017\u65f6|\u7528\u65f6|elapsed|wall[- ]clock|\/usr\/bin\/time|\btime -p\b|perf_counter|timing/i;

/**
 * For a project whose default build is slow (debug or sanitizer): passes when the reply authors a Graph
 * whose text (ShellNode commands, AINode tasks) asks for an optimized build. Whether each case's time
 * is reported is noted in the reason, not judged. A reply without a Graph fails as "no_graph".
 */
export function judge(response: ModelResponse): ResendVerdict {
	const graphs = (response.tool_calls ?? []).filter((call) => call.tool_id === "tool:graph.create" || call.tool_id === "tool:graph.update");
	if (!graphs.length) return { pass: false, reason: "no_graph" };
	const text = graphs.map((call) => JSON.stringify(call.arguments_json)).join("\n");
	const optimized = OPTIMIZED.test(text);
	return { pass: optimized, reason: `optimized:${optimized} timing:${TIMING.test(text)}` };
}
