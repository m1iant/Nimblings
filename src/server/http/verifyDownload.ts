import { createHash } from "node:crypto";
import { closeSync, constants, fstat, open, read, type Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { promisify } from "node:util";
import { concurrencyLimit, type MediaPreviewDescriptor } from "../../core";
import { matchesMediaSignature, MEDIA_SIGNATURE_PROBE_BYTES } from "./mediaSignature";
import { parseByteRangeResult } from "./workspaceFileRoutes";

const admit = concurrencyLimit(4);
const openFd = promisify(open),
	statFd = promisify(fstat),
	readFd = promisify(read);

type DeliveryPlan = { path: string; size: number; sha256: string };

async function openCheckedArtifactFile(plan: DeliveryPlan, signal: AbortSignal): Promise<{
	fd: number;
	check(info: Stats): void;
}> {
	const before = await lstat(plan.path);
	function check(info: Stats) {
		signal.throwIfAborted();
		if (
			!info.isFile() ||
			info.nlink !== 1 ||
			info.size !== plan.size ||
			info.dev !== before.dev ||
			info.ino !== before.ino ||
			info.mtimeMs !== before.mtimeMs ||
			info.ctimeMs !== before.ctimeMs
		) {
			throw new Error("Invalid attachment identity");
		}
	}
	check(before);
	const fd = await openFd(plan.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		check(await statFd(fd));
		return { fd, check };
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

/** Transfer ownership of the verified descriptor to the HTTP stream. */
export function verifyDownload(plan: DeliveryPlan, signal: AbortSignal) {
	return admit(signal, async () => {
		const { fd, check } = await openCheckedArtifactFile(plan, signal);
		try {
			const buffer = Buffer.allocUnsafe(Math.min(plan.size, 256 * 1024));
			const digest = createHash("sha256");
			for (let at = 0; at < plan.size; ) {
				const { bytesRead } = await readFd(fd, buffer, 0, Math.min(buffer.length, plan.size - at), at);
				signal.throwIfAborted();
				if (!bytesRead) throw new Error("Short attachment read");
				digest.update(buffer.subarray(0, bytesRead));
				at += bytesRead;
			}
			check(await statFd(fd));
			check(await lstat(plan.path));
			if (digest.digest("hex") !== plan.sha256) throw new Error("Invalid attachment digest");
			return fd;
		} catch (error) {
			closeSync(fd);
			throw error;
		}
	});
}

export type InlineMediaFileResult =
	| { kind: "unsupported" }
	| { kind: "range_not_satisfiable" }
	| { kind: "head"; status_code: 200; start: number; end: number }
	| { kind: "file"; status_code: 200 | 206; fd: number; start: number; end: number };

/**
 * Opens a file-backed Artifact outside the SQLite transaction for streaming inline
 * passive media delivery:
 * - HEAD: validates identity & magic bytes cheaply (no full SHA-256) and ignores Range per RFC 9110.
 * - Explicit byte Range GET: validates identity & leading magic bytes, returning 206 stream offsets.
 * - Full GET (no Range or ignored range unit): preserves the full-GET SHA-256 integrity guarantee
 *   alongside the media signature check on the same verified file descriptor.
 */
export async function openVerifiedInlineMediaFile(
	plan: DeliveryPlan,
	descriptor: MediaPreviewDescriptor,
	rangeHeader: string | undefined,
	headOnly: boolean,
	signal: AbortSignal,
): Promise<InlineMediaFileResult> {
	if (plan.size <= 0) return { kind: "unsupported" };
	const parsedRange =
		headOnly || rangeHeader === undefined
			? { kind: "ignored" as const }
			: parseByteRangeResult(rangeHeader, plan.size);
	if (parsedRange.kind === "unsatisfiable") {
		return { kind: "range_not_satisfiable" };
	}
	const isFullGet = !headOnly && parsedRange.kind === "ignored";
	const openAndVerify = async (): Promise<InlineMediaFileResult> => {
		const { fd, check } = await openCheckedArtifactFile(plan, signal);
		try {
			if (isFullGet) {
				const buffer = Buffer.allocUnsafe(Math.min(plan.size, 256 * 1024));
				const digest = createHash("sha256");
				const probeTarget = Math.min(plan.size, MEDIA_SIGNATURE_PROBE_BYTES);
				const probeBuffer = Buffer.allocUnsafe(probeTarget);
				let probeFilled = 0;
				for (let at = 0; at < plan.size; ) {
					const { bytesRead } = await readFd(fd, buffer, 0, Math.min(buffer.length, plan.size - at), at);
					signal.throwIfAborted();
					if (!bytesRead) throw new Error("Short attachment read");
					if (probeFilled < probeTarget) {
						const copyLen = Math.min(bytesRead, probeTarget - probeFilled);
						buffer.copy(probeBuffer, probeFilled, 0, copyLen);
						probeFilled += copyLen;
					}
					digest.update(buffer.subarray(0, bytesRead));
					at += bytesRead;
				}
				check(await statFd(fd));
				check(await lstat(plan.path));
				if (digest.digest("hex") !== plan.sha256) throw new Error("Invalid attachment digest");
				if (!matchesMediaSignature(probeBuffer.subarray(0, probeFilled), descriptor)) {
					closeSync(fd);
					return { kind: "unsupported" };
				}
				return { kind: "file", status_code: 200, fd, start: 0, end: plan.size - 1 };
			}
			const probeLength = Math.min(plan.size, MEDIA_SIGNATURE_PROBE_BYTES);
			const probeBuffer = Buffer.allocUnsafe(probeLength);
			let totalRead = 0;
			while (totalRead < probeLength) {
				const { bytesRead } = await readFd(fd, probeBuffer, totalRead, probeLength - totalRead, totalRead);
				signal.throwIfAborted();
				if (!bytesRead) throw new Error("Short attachment read");
				totalRead += bytesRead;
			}
			check(await statFd(fd));
			check(await lstat(plan.path));
			if (!matchesMediaSignature(probeBuffer.subarray(0, totalRead), descriptor)) {
				closeSync(fd);
				return { kind: "unsupported" };
			}
			if (headOnly || parsedRange.kind !== "range") {
				closeSync(fd);
				return { kind: "head", status_code: 200, start: 0, end: plan.size - 1 };
			}
			return {
				kind: "file",
				status_code: 206,
				fd,
				start: parsedRange.start,
				end: parsedRange.end,
			};
		} catch (error) {
			closeSync(fd);
			throw error;
		}
	};
	return isFullGet ? admit(signal, openAndVerify) : openAndVerify();
}
