/** Completion comparison only: persisted assistant Items and completion text keep their original bytes. */
export function assistantTextMatchesItems(joinedItems: string, completionText: string): boolean {
	return joinedItems.trim() === completionText.trim();
}
