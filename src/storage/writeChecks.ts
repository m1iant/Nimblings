import type { SessionDbHandle, StorageTransaction } from "./types";

/** Small row-count and presence checks shared by the storage write owners. */
export function required<T>(value: T | null | undefined, label: string): T {
	if (value === null || value === undefined)
		throw new Error(`${label} is required.`);
	return value;
}
export function requireOne(changes: number, message: string): void {
	if (changes !== 1) throw new Error(message);
}
export function graphFlowFactImmediate<T>(
	db: SessionDbHandle,
	fn: (tx: StorageTransaction) => T,
): T {
	if (!db.transactionImmediate) {
		throw new Error(
			"Session DB does not support BEGIN IMMEDIATE for the normalized Graph/Flow owner.",
		);
	}
	return db.transactionImmediate(fn);
}
export function graphExecutionImmediate<T>(
	db: SessionDbHandle,
	fn: (tx: StorageTransaction) => T,
): T {
	if (!db.transactionImmediate) {
		throw new Error(
			"Normalized Graph execution requires BEGIN IMMEDIATE authority.",
		);
	}
	return db.transactionImmediate(fn);
}
