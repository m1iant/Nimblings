export function isTerminalTurnStatus(status: string): boolean {
	return (
		status === "completed" ||
		status === "failed" ||
		status === "cancelled" ||
		status === "interrupted"
	);
}
