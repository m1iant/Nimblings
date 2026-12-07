/** Model-facing names only; report kinds remain unchanged in storage. */
export function reopenReportItemLabel(kind: string): string {
	const names: Record<string, string> = { interrupted_turn: "Interrupted reply", interrupted_node: "Interrupted node attempt", paused_flow: "Paused FlowRun", held_queue: "Held message queue", unknown_operation: "Command with an unknown outcome", interrupted_background_turn: "Interrupted background agent", owed_notice: "Notice still owed", due_reminder: "Reminder that became due", kill_step: "Earlier Kill cleanup", pending_questionnaire: "Question awaiting your user", handback_step: "Earlier hand-back step" };
	return names[kind] ?? "Reported item";
}

type HandBackAction = { action: string; result: "done" | "already_resolved" | "failed" | "not_attempted_host_reopened" | undefined; reason?: string };
const actionResultText = (step: HandBackAction) => `${step.action}: ${step.result === "done" ? "done"
	: step.result === "already_resolved" ? "already handled before this hand-back"
	: step.result === "failed" ? `failed: ${step.reason ?? "the action could not be completed"}` : "not done"}`;

/** Conditional runtime text only: the base prompt and tool specifications stay byte-for-byte unchanged. */
export function reopenReportSectionText(input: {
	reopenedAt: string; conversation: string; note?: string | null; initiator?: string; resumed: boolean;
	items: Array<{ kind: string; id: string; source: string; excluded: boolean; resolved: boolean; unknown: boolean; notAttempted: boolean; failedBeforeReopen: boolean }>;
	steps: HandBackAction[]; others: Array<{ name: string; steps: HandBackAction[] }>;
}): string {
	const lines = ["[Runtime report, not a user message] Nimblings restarted at " + input.reopenedAt + `. ${input.initiator ? `${input.initiator} chose hand_back for selected report items` : "The user chose Hand everything back"}. Each agent receives its own part; this part covers your conversation only.`];
	if (input.note) lines.push(input.initiator ? input.note : `User note: ${input.note}`);
	if (input.resumed) lines.push("This is a new reply for the same input as the interrupted reply; the recorded history is kept. Earlier actions may already have affected files or external systems.");
	for (const item of input.items) {
		const state = item.excluded ? "Not handed back this time: this item was left out of the hand-back." : item.resolved ? "Confirmed: the earlier pending state has since been handled." : item.notAttempted ? "Not done: the host reopened again before this step was reached. It was not automatically resumed." : item.failedBeforeReopen ? "Failed before the host reopened again; the step was not automatically retried. A new hand-back action is required." : item.unknown ? "Unknown: it may still be running or may have ended; its external result has not been confirmed." : "Confirmed: this was left pending at restart; see the action results below for what was done now.";
		lines.push(`- ${reopenReportItemLabel(item.kind)} ${item.id}${item.source ? `, source (quoted): ${JSON.stringify(item.source)}` : ""}. ${state}`);
		if (item.kind === "interrupted_background_turn") lines.push("  This background task was cut off and was not delegated again. Check what it changed before deciding whether another task is needed.");
		if (item.kind === "owed_notice" || item.kind === "due_reminder") lines.push("  This is only a summary. The original notice is supplied separately through its usual path; mentioning it here does not mean it has been read.");
	}
	for (const step of input.steps) lines.push(`Action result: ${actionResultText(step)}.`);
	lines.push("No previous tool call was automatically replayed. For an unknown outcome, check the recorded results, files, processes and ports before repeating an action.");
	if (input.others.length) lines.push(`Also handed back: ${input.others.map(other => `${other.name} (${other.steps.map(actionResultText).join(", ")})`).join("; ")}. Do not redo their work.`);
	lines.push("This is a report, not a new instruction. It does not authorize work beyond the input and the user's note.");
	return lines.join("\n");
}
