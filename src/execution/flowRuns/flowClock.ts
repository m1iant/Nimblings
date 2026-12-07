import { nowIso } from "../../core";

/** The Flow runtime's clock: the injected one when the caller supplied it, the wall clock otherwise. Read on every call. */
export function flowRunClock(deps: { now?: () => string }): () => string {
	return () => deps.now?.() ?? nowIso();
}
