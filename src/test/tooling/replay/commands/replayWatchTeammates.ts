import {
	type Dirent,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { resolve } from "node:path";

export type ReplayWatchTeammateFiles = readonly Readonly<{
	local?: boolean;
	fileName: string;
	bytes: Buffer;
}>[];

/** Capture the closed runtime's files before its owned workspace is cleaned. */
export function captureReplayWatchTeammates(
	workspace: string,
): ReplayWatchTeammateFiles {
	return [...captureLayer(workspace, false), ...captureLayer(workspace, true)];
}

function captureLayer(workspace: string, local: boolean): ReplayWatchTeammateFiles {
	const teammateRoot = resolve(workspace, ".nimblings", local ? "teammates.local" : "teammates");
	let entries: Dirent[];
	try {
		entries = readdirSync(teammateRoot, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	// Match the file-backed registry's discovery boundary. Retain the bytes,
	// including invalid definitions/diagnostics, without re-authoring any content.
	return entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.sort((left, right) => left.name.localeCompare(right.name))
		.map((entry) => ({
			...(local ? { local } : {}),
			fileName: entry.name,
			bytes: readFileSync(resolve(teammateRoot, entry.name)),
		}));
}

/** Restore into the new viewing workspace before its product registry loads. */
export function restoreReplayWatchTeammates(
	workspace: string,
	files: ReplayWatchTeammateFiles,
): void {
	if (files.length === 0) return;
	for (const file of files) {
		const teammateRoot = resolve(workspace, ".nimblings", file.local ? "teammates.local" : "teammates");
		mkdirSync(teammateRoot, { recursive: true });
		writeFileSync(resolve(teammateRoot, file.fileName), file.bytes);
	}
}
