import { agentSpawnBackgroundSql } from "../../core";
import type { StorageTransaction, StorageReader } from "../types";

/**
 * A background spawn's child round ended outside the drain that ran it: a Stop of that one queued or waiting
 * child, or of a scope holding it. The drain's own end has its callback; this hint covers the rest, so the
 * caller's notice is checked even when no drain is active. Hints only: listeners re-read durable facts.
 */
const listeners = new WeakMap<object, Set<() => void>>();

export function subscribeAgentSpawnNoticeReady(db: StorageReader, listener: () => void): () => void {
	let set = listeners.get(db.sqlite);
	if (!set) {
		set = new Set();
		listeners.set(db.sqlite, set);
	}
	set.add(listener);
	return () => set.delete(listener);
}

/** Call only after commit. */
export function notifyAgentSpawnNoticeReady(db: StorageReader): void {
	for (const listener of [...(listeners.get(db.sqlite) ?? [])]) listener();
}

/** Inside a Stop transaction: once it commits, signal if it ended a background spawn's child round. */
export function signalAgentSpawnNoticeAfterCommitInTx(tx: StorageTransaction, turnIds: readonly string[]): void {
	if (turnIds.length === 0 || !tx.registerTransactionHooks) return;
	const ended = tx.sqlite.prepare(`SELECT 1 FROM agent_spawns spawn WHERE ${agentSpawnBackgroundSql("spawn")}
		AND spawn.child_turn_id IN (SELECT value FROM json_each(?)) LIMIT 1`).get(JSON.stringify(turnIds));
	if (!ended) return;
	tx.registerTransactionHooks({ after_commit: () => notifyAgentSpawnNoticeReady(tx) });
}
