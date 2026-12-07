/** Runs one close step and logs its start, end and duration, so a close that never returns shows which step it is in. */
export async function closePhase<T>(label: string, step: () => Promise<T> | T): Promise<T> {
	const startedAt = Date.now();
	console.info(`[nimblings] close step start: ${label}`);
	try {
		const result = await step();
		console.info(`[nimblings] close step done: ${label} (${Date.now() - startedAt} ms)`);
		return result;
	} catch (error) {
		console.error(`[nimblings] close step failed: ${label} (${Date.now() - startedAt} ms):`, error instanceof Error ? error.message : String(error));
		throw error;
	}
}
