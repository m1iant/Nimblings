import { lstatSync, readFileSync } from "node:fs";
import { writeAtomicJsonSidecar } from "../maintenance/atomicJsonSidecar";

export type ArchivedItems = { version: 1; nimblings: string[]; conversations: string[]; graphs: string[] };
export type ArchiveKind = "nimbling" | "conversation" | "graph";

export function readArchivedItems(dbPath: string): ArchivedItems {
	const path = dbPath + ".archived-items.json";
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return { version: 1, nimblings: [], conversations: [], graphs: [] };
	if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe archive record.");
	const record = JSON.parse(readFileSync(path, "utf8"));
	if (record?.version !== 1 || ![record.nimblings, record.conversations, record.graphs].every(
		ids => Array.isArray(ids) && ids.every(id => typeof id === "string" && id.trim()),
	)) throw new Error("Invalid archive record.");
	return record;
}

// Synchronous read-modify-write under the open Session's lifetime lock.
export function setArchivedItem(dbPath: string, kind: ArchiveKind, id: string, archived: boolean): ArchivedItems {
	if (!id.trim()) throw new Error("Missing archive item id.");
	const record = readArchivedItems(dbPath);
	const key = `${kind}s` as const;
	const ids = new Set(record[key]);
	if (ids.has(id) === archived) return record;
	if (archived) ids.add(id);
	else ids.delete(id);
	record[key] = [...ids];
	const path = dbPath + ".archived-items.json";
	writeAtomicJsonSidecar(path, record);
	return record;
}
