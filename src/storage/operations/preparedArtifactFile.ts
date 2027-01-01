import { createHash } from "node:crypto";
import { constants, fstatSync, lstatSync, renameSync, utimesSync, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import { fsyncDirectory } from "../utils";

export type FileIdentity = { dev: number; ino: number; mtimeMs: number; ctimeMs: number };
export function fileIdentity(stat: Stats): FileIdentity {
	if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe upload file.");
	const { dev, ino, mtimeMs, ctimeMs } = stat;
	return { dev, ino, mtimeMs, ctimeMs };
}
export function checkFile(stat: Stats, expected: FileIdentity, size: number) {
	const actual = fileIdentity(stat);
	if (actual.dev !== expected.dev || actual.ino !== expected.ino || stat.size !== size ||
		actual.mtimeMs !== expected.mtimeMs || actual.ctimeMs !== expected.ctimeMs)
		throw new Error("Upload file changed.");
}

/** Runs at upload completion, before admission can start a SQLite transaction. */
export async function sealUpload(path: string, expected: FileIdentity, size: number) {
	const file = await open(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		checkFile(fstatSync(file.fd), expected, size);
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(256 * 1024);
		for (let offset = 0; offset < size;) {
			const { bytesRead } = await file.read(buffer, 0, Math.min(size - offset, buffer.length), offset);
			if (!bytesRead) throw new Error("Incomplete upload.");
			hash.update(buffer.subarray(0, bytesRead));
			offset += bytesRead;
		}
		await file.sync();
		checkFile(fstatSync(file.fd), expected, size);
		checkFile(lstatSync(path), expected, size);
		return hash.digest("hex");
	} finally { await file.close(); }
}

export type PreparedArtifactFile = {
	size_bytes: number; sha256: string;
	move(destination: string): void;
	rollback(): void;
};

/** Move the sealed inode only at before_commit. No payload bytes enter the transaction. */
export function preparedArtifactFile(path: string, identity: FileIdentity, size_bytes: number, sha256: string,
	restore: (identity: FileIdentity) => void): PreparedArtifactFile {
	let moved: string | undefined;
	return {
		size_bytes, sha256,
		move(destination) {
			checkFile(lstatSync(path), identity, size_bytes);
			if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error("Artifact path occupied.");
			renameSync(path, destination);
			moved = destination;
			const now = new Date();
			utimesSync(destination, now, now);
			fsyncDirectory(dirname(path));
		},
		rollback() {
			if (!moved) return;
			const stat = lstatSync(moved);
			if (stat.dev !== identity.dev || stat.ino !== identity.ino || stat.nlink !== 1 || stat.size !== size_bytes ||
				lstatSync(path, { throwIfNoEntry: false })) throw new Error("Cannot restore changed upload.");
			renameSync(moved, path);
			restore(fileIdentity(lstatSync(path)));
			fsyncDirectory(dirname(moved));
			moved = undefined;
		},
	};
}
