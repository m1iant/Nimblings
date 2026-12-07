/** A new attempt only. Kept outside persistent history, including after compaction. */
export function FLOW_HOST_REOPEN_OPENING_TEXT(scope: "run" | "visit"): string {
	return "[Runtime report, not a user message] The previous attempt of this task was interrupted when the host stopped. "
		+ "After the host restarted, the user chose Continue; the outcome of the interrupted work was not verified. "
		+ "This is a new attempt at the same task. Earlier actions may already have affected files or external systems. "
		+ (scope === "run" ? "Recorded results are kept, and no previous tool call was automatically resent. Check the recorded results and the current state before repeating an action. "
			: "No previous tool call was automatically resent. Check the current state before repeating an action. ")
		+ "Complete the original task under its existing instructions.";
}
