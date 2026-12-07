import { useEffect, useState } from "react";

/**
 * Current wall-clock time in milliseconds, refreshed every `intervalMs`
 * while `enabled`. Mount one per page and pass the value down so every
 * live duration ticks from the same interval.
 */
export function useTickingNow(intervalMs: number, enabled: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!enabled) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), intervalMs);
		return () => clearInterval(timer);
	}, [intervalMs, enabled]);
	return now;
}
