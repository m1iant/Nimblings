import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";

import { ensureSecureDirectory } from "../scratch/scratchDirectoryManager";
import type { ShellOutputLimit, ShellOutputSpillSnapshot, ShellOutputStreamName } from "./types";

/** Hard disk safety cap per spilled command so runaway output cannot exhaust disk space. */
export const DEFAULT_MAX_SHELL_SPILL_BYTES = 50 * 1024 * 1024;
const MAX_EXCLUSIVE_OPEN_ATTEMPTS = 16;

export type ShellOutputSpillConfig = {
	spillDir: string;
	fileId: string;
	maxModelBytes: number;
	outputLimit: ShellOutputLimit;
	maxSpillBytes?: number;
	verifySpillDir?: () => boolean;
};

/**
 * Streams raw pre-truncation shell output bytes to disk as soon as the in-memory model/stream limit
 * is exceeded. Small commands that fit in memory never touch the filesystem.
 */
export class ShellOutputSpillWriter {
	private readonly spillDir: string;
	private readonly fileBase: string;
	private readonly maxModelBytes: number;
	private readonly maxStdoutBytes: number;
	private readonly maxStderrBytes: number;
	private readonly maxSpillBytes: number;
	private readonly verifySpillDir: (() => boolean) | undefined;
	private pendingChunks: Buffer[] = [];
	private stdoutBytes = 0;
	private stderrBytes = 0;
	private totalBytes = 0;
	private writtenBytes = 0;
	private spillCapped = false;
	private spilled = false;
	private failed = false;
	private closed = false;
	private fd: number | undefined;
	private filePath: string | undefined;

	constructor(config: ShellOutputSpillConfig) {
		this.spillDir = config.spillDir;
		this.fileBase = sanitizeSpillFileId(config.fileId);
		this.maxModelBytes = Math.max(0, config.maxModelBytes);
		this.maxStdoutBytes = Math.max(0, config.outputLimit.max_stdout_bytes);
		this.maxStderrBytes = Math.max(0, config.outputLimit.max_stderr_bytes);
		this.maxSpillBytes = clampMaxSpillBytes(config.maxSpillBytes);
		this.verifySpillDir = config.verifySpillDir;
	}

	/** Captures raw pre-router output bytes in arrival order without decoding or ANSI stripping. */
	pushBytes(stream: ShellOutputStreamName, chunk: Buffer): void {
		if (this.closed || this.failed || chunk.length === 0) return;

		if (stream === "stdout") this.stdoutBytes += chunk.length;
		else this.stderrBytes += chunk.length;
		this.totalBytes += chunk.length;

		if (!this.spilled) {
			if (!this.exceedsInMemoryBudget()) {
				// Copy slice so caller-reused buffers cannot mutate queued chunks.
				this.pendingChunks.push(Buffer.from(chunk));
				return;
			}
			this.beginSpill(chunk);
			return;
		}
		this.writeChunk(chunk);
	}

	push(stream: ShellOutputStreamName, text: string): void {
		if (text.length === 0) return;
		this.pushBytes(stream, Buffer.from(text, "utf8"));
	}

	/** Marks an active spill as incomplete (e.g. when a command's close could not be confirmed). */
	markIncomplete(): void {
		if (this.spilled) {
			this.spillCapped = true;
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.pendingChunks = [];
		if (this.fd !== undefined) {
			if (process.platform !== "win32") {
				try {
					fchmodSync(this.fd, 0o400);
				} catch {
					// Best-effort read-only hardening before closing.
				}
			}
			try {
				closeSync(this.fd);
			} catch {
				// Best-effort close on shutdown/exit.
			}
			this.fd = undefined;
		}
	}

	snapshot(): ShellOutputSpillSnapshot | undefined {
		if (!this.spilled || !this.filePath) return undefined;
		return {
			path: this.filePath,
			bytes: this.writtenBytes,
			total_bytes: this.totalBytes,
			truncated: this.spillCapped,
		};
	}

	private exceedsInMemoryBudget(): boolean {
		return (
			this.stdoutBytes > this.maxStdoutBytes ||
			this.stderrBytes > this.maxStderrBytes ||
			this.totalBytes > this.maxModelBytes
		);
	}

	private beginSpill(triggerChunk: Buffer): void {
		try {
			if (this.verifySpillDir) {
				// Re-verify managed ancestor/scope/spill identities right before opening without mutating unowned paths.
				if (!this.verifySpillDir()) {
					this.markFailed();
					return;
				}
			} else {
				ensureSecureDirectory(this.spillDir);
			}
			const opened = openExclusiveSpillFile(this.spillDir, this.fileBase);
			this.fd = opened.fd;
			this.filePath = opened.path;
			this.spilled = true;
			const buffered = this.pendingChunks;
			this.pendingChunks = [];
			for (const chunk of buffered) {
				this.writeChunk(chunk);
			}
			this.writeChunk(triggerChunk);
		} catch {
			this.markFailed();
		}
	}

	private writeChunk(chunk: Buffer): void {
		if (this.fd === undefined || this.spillCapped || this.failed) return;
		const remaining = this.maxSpillBytes - this.writtenBytes;
		if (remaining <= 0) {
			this.spillCapped = true;
			return;
		}
		const toWrite = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
		let offset = 0;
		try {
			while (offset < toWrite.length) {
				const written = writeSync(this.fd, toWrite, offset, toWrite.length - offset);
				if (written <= 0) {
					this.writtenBytes += offset;
					this.markFailed();
					return;
				}
				offset += written;
			}
			this.writtenBytes += offset;
			if (toWrite.length < chunk.length) {
				this.spillCapped = true;
			}
		} catch {
			this.writtenBytes += offset;
			this.markFailed();
		}
	}

	private markFailed(): void {
		this.failed = true;
		if (this.writtenBytes === 0) {
			this.spilled = false;
			this.filePath = undefined;
		} else {
			this.spillCapped = true;
		}
		this.pendingChunks = [];
		if (this.fd !== undefined) {
			try {
				closeSync(this.fd);
			} catch {
				// Ignore secondary close error.
			}
			this.fd = undefined;
		}
	}
}

function clampMaxSpillBytes(requested: number | undefined): number {
	if (requested === undefined || !Number.isFinite(requested)) {
		return DEFAULT_MAX_SHELL_SPILL_BYTES;
	}
	return Math.max(0, Math.min(Math.floor(requested), DEFAULT_MAX_SHELL_SPILL_BYTES));
}

function openExclusiveSpillFile(
	spillDir: string,
	fileBase: string,
): { fd: number; path: string } {
	const flags =
		constants.O_WRONLY |
		constants.O_CREAT |
		constants.O_EXCL |
		(constants.O_NOFOLLOW ?? 0);
	for (let attempt = 0; attempt < MAX_EXCLUSIVE_OPEN_ATTEMPTS; attempt++) {
		const candidateName =
			attempt === 0
				? `${fileBase}.log`
				: `${fileBase}-${randomBytes(4).toString("hex")}.log`;
		const targetPath = join(spillDir, candidateName);
		let fd: number;
		try {
			fd = openSync(targetPath, flags, 0o600);
		} catch (error) {
			const code =
				typeof error === "object" && error && "code" in error
					? (error as { code?: string }).code
					: undefined;
			// EEXIST / ELOOP / EMLINK / EISDIR: allocate a fresh unique filename rather than touching existing target.
			if (code === "EEXIST" || code === "ELOOP" || code === "EISDIR") {
				continue;
			}
			throw error;
		}
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1) {
				throw new Error(`Refusing non-regular or hardlinked spill target: ${targetPath}`);
			}
			if (
				process.platform !== "win32" &&
				typeof process.getuid === "function" &&
				stat.uid !== process.getuid()
			) {
				throw new Error(`Spill file is not owned by the current user: ${targetPath}`);
			}
			if (process.platform !== "win32") {
				fchmodSync(fd, 0o600);
			}
			return { fd, path: targetPath };
		} catch (error) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close error on failed verification.
			}
			throw error;
		}
	}
	throw new Error(`Unable to allocate an exclusive spill file in ${spillDir}`);
}

function sanitizeSpillFileId(fileId: string): string {
	const cleaned = fileId.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "");
	if (cleaned.length > 0 && cleaned === fileId && cleaned.length <= 80) {
		return cleaned;
	}
	const hash = createHash("sha256").update(fileId).digest("hex").slice(0, 12);
	const prefix = (cleaned || "shell").slice(0, 48);
	return `${prefix}-${hash}`;
}
