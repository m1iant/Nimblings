export function NODE_TURN_INTERRUPT_OPENING_TEXT(input: { commands: boolean; subAgents: boolean; userConfirmedCommand?: boolean; confirmation?: "user_continue_after_restart" }): string {
	const work = input.commands && input.subAgents ? "commands and sub-agents" : input.commands ? "commands" : input.subAgents ? "sub-agents" : undefined;
	return "[Runtime report, not a user message] The user interrupted your previous Turn on this task before it finished. "
		+ (input.confirmation ? "After the host restarted, the user chose Continue; the outcome of the interrupted work was not verified. "
			: input.userConfirmedCommand ? "Stopping its command failed; the user later confirmed that the command had ended. "
			: work ? `The ${work} it was waiting on were stopped; changes they had already made remain. ` : "")
		+ "The task is still open. Follow the user's reply, and call ai_node.complete only when the task is done.";
}
