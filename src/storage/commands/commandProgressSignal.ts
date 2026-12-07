import type { StorageReader } from "../types";

// Hints only: subscribers always re-read durable facts. Different database
// connections/processes are covered by the caller's bounded read-only polling.
const listeners = new WeakMap<object, Set<() => void>>();

export function subscribeCommandProgress(
	db: StorageReader,
	listener: () => void,
): () => void {
	let set = listeners.get(db.sqlite);
	if (!set) {
		set = new Set();
		listeners.set(db.sqlite, set);
	}
	set.add(listener);
	return () => set.delete(listener);
}

/** Call only after commit; never starts execution or writes queue state. */
export function notifyCommandProgress(db: StorageReader): void {
	for (const listener of [...(listeners.get(db.sqlite) ?? [])]) listener();
}
