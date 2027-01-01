/** FIFO admission. Aborted waiters never enter the operation. */
export function concurrencyLimit(max: number) {
	let running = 0;
	const waiting = new Set<() => void>();
	return function run<T>(signal: AbortSignal, work: () => Promise<T>, queued?: () => void): Promise<T> {
		return new Promise((resolve, reject) => {
			function cancel() {
				waiting.delete(start);
				reject(signal.reason);
			}
			function start() {
				waiting.delete(start);
				signal.removeEventListener("abort", cancel);
				running++;
				void (async () => {
					try {
						resolve(await work());
					} catch (error) {
						reject(error);
					} finally {
						running--;
						waiting.values().next().value?.();
					}
				})();
			}
			if (signal.aborted) return cancel();
			if (running < max) return start();
			waiting.add(start);
			signal.addEventListener("abort", cancel, { once: true });
			queued?.();
		});
	};
}
