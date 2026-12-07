import { testTime } from "./testTime";
/**
 * Polls until `check` holds. Shared by vitest and Playwright support code, so
 * it must not import vitest or Bun-only modules.
 */
export async function waitUntil(
	check: () => boolean | Promise<boolean>,
	label: string,
	options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
	const timeoutMs = testTime(options.timeoutMs ?? 5_000);
	const intervalMs = options.intervalMs ?? 5;
	// Fixtures may freeze Date for reproducible product timestamps; their wait must still expire.
	const deadline = performance.now() + timeoutMs;
	while (!(await check())) {
		if (performance.now() >= deadline)
			throw new Error(`Timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}
