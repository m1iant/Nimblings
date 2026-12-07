/** User policy: coverage must not add executable counters to application source. */
export function rejectSourceCounterCoverage(path: string): never {
	throw new Error(
		`${path}: source-counter instrumentation was disabled by the user. Use native runtime coverage; never fall back to injected counters.`,
	);
}

export const NATIVE_COVERAGE_LIMITATION =
	"Full-project native coverage is unavailable: the current Bun/Vitest and standalone Bun native exports do not provide the per-function identities needed to merge line/function coverage accurately. All normalized Scenarios remain required; browser-only or Node-only results are not a full-project baseline.";
