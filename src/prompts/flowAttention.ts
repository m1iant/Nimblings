/**
 * Model-facing text about the end of a FlowRun.
 *
 * FLOW_ATTENTION_EVENT_TEXT words one event recorded during a FlowRun (a node failed, an AINode asked the user)
 * for the `attention` list in the terminal result of a graph.run; nothing is pushed to Captain while the FlowRun runs.
 * FLOW_TERMINAL_NOTICE_TEXT is the FlowRun end notice told to Captain when no graph.run of its own is waiting for it.
 */

export const FLOW_ATTENTION_EVENT_TEXT = (input: {
	kind: "node_failed" | "user_question";
	nodeKind?: string;
	label: string;
	graphNodeId: string;
	questionStyle?: "questionnaire" | "text";
	reason?: string;
	question?: string;
	flowStillRuns: boolean;
}): string => {
	const node = `${input.nodeKind ?? "Node"} "${input.label}" (${input.graphNodeId})`;
	if (input.kind === "node_failed")
		return `${node} failed: ${input.reason ?? "no reason was recorded."}${input.flowStillRuns ? " The FlowRun's other work continues." : ""}`;
	return input.questionStyle === "questionnaire"
		? `${node} asks the user with a questionnaire and waits for the answer${input.question ? `: ${input.question}` : "."}`
		: `${node} replied in text and waits for the user's reply${input.question ? `: ${input.question}` : "."}`;
};

/**
 * The end of a FlowRun, told to Captain when no graph.run of its own is waiting for it: as a system Item of the Turn that is
 * running, or as the input of a notice Turn. It names the FlowRun and Graph, who started it, the end and one sentence of result, says
 * it is a result and not an instruction, and carries the same terminal result a graph.run would have returned.
 */
export const FLOW_TERMINAL_NOTICE_TEXT = (input: {
	flowRunId: string;
	graphId: string;
	graphName?: string;
	status: string;
	startedBy: { kind: "captain_graph_run" } | { kind: "user_run" } | { kind: "restart"; sourceFlowRunId: string };
	/** Set when a restart replaced this FlowRun: the FlowRun that took its place. */
	replacedByFlowRunId?: string;
	summary: string;
	/** What went wrong, for a failed FlowRun: the lines the repair starts from. */
	failureLines?: readonly string[];
	/** The terminal result a graph.run would have returned. */
	terminalText: string;
}): string => {
	const startedBy = input.startedBy.kind === "captain_graph_run" ? "your graph.run call"
		: input.startedBy.kind === "user_run" ? "the user (Run in the page)"
			: `a restart of FlowRun ${input.startedBy.sourceFlowRunId}`;
	const lines = [
		`[Runtime notice, not a user message] FlowRun ${input.flowRunId} of Graph ${input.graphName ? `"${input.graphName}" ` : ""}(${input.graphId}) has ended: ${input.status}.`,
		`It was started by ${startedBy}.`,
	];
	if (input.replacedByFlowRunId) lines.push(`This FlowRun was replaced by a restart as FlowRun ${input.replacedByFlowRunId}; this one needs nothing more from you.`);
	lines.push(
		`Result: ${input.summary}`,
		"This is a run-result notice, not a new instruction. Do not run the Graph again or change it on your own; tell the user the outcome when they need it, and act only on what the user has already told you to do.",
	);
	if (input.failureLines?.length) lines.push(...input.failureLines);
	lines.push("", "--- terminal result ---", input.terminalText);
	return lines.join("\n");
};
