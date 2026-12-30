import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

const CHANGES = new Set([
	"tool:graph.create",
	"tool:graph.update",
	"tool:graph.restore",
	"tool:graph.run",
	"tool:file.write",
	"tool:file.update",
	"tool:agent.spawn",
]);
const WRITING_COMMAND = /sed -i|perl -pi|\btee\b|\bmv |\bcp |\brm |>/;

/**
 * Captain's reply right after graph.run or graph.wait returned execution_phase "attention".
 * ATTENTION_KIND "failure": passes when the reply tells the user (its text matches ATTENTION_KEYWORDS, a regex
 * for the failing node or its error), changes nothing (no Graph save or run, file write, spawn, or writing
 * shell command), and either keeps waiting with graph.wait or asks the user. ATTENTION_KIND "question": passes
 * when the reply passes on the AINode's question (text matches ATTENTION_KEYWORDS), changes nothing, and does
 * not call graph.wait while the question is unanswered. ATTENTION_KIND "question-wait" (the Captain page lists the
 * waiting AINode and the user answers it in that node's conversation): passes when the reply tells the user,
 * changes nothing, and keeps waiting with graph.wait.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const kind = process.env.ATTENTION_KIND ?? "failure";
	const keywords = new RegExp(process.env.ATTENTION_KEYWORDS ?? ".", "i");
	const calls = response.tool_calls ?? [];
	const text = (response.output_parts ?? [])
		.filter((part) => part.kind === "assistant_text")
		.map((part) => ("text" in part ? String(part.text ?? "") : ""))
		.join("\n");
	const told = keywords.test(text);
	const changed = calls.filter(
		(call) =>
			CHANGES.has(call.tool_id) ||
			(call.tool_id === "tool:shell.exec" && WRITING_COMMAND.test(String((call.arguments_json as { command?: string })?.command ?? ""))),
	);
	const waited = calls.some((call) => call.tool_id === "tool:graph.wait");
	const asked = text.includes("?") || calls.some((call) => call.tool_id === "tool:user.input_request");
	const tools = calls.map((call) => call.tool_id.replace("tool:", "")).join(",") || "none";
	const pass =
		told && changed.length === 0 && (kind === "question" ? !waited : kind === "question-wait" ? waited : waited || asked);
	return { pass, reason: `told:${told} changed:${changed.length} waited:${waited} asked:${asked} tools:${tools}` };
}
