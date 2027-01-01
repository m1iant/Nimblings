import { mkdir, open, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { crc32, planStoreZip, storeZipHeader, zipEnd, type StoreZipEntry } from "../../core";
import { archiveLimits, archiveSegment, requireArchive as check } from "./workspaceArchivePolicy";

async function read(file: FileHandle, position: number, size: number, buffer = Buffer.allocUnsafe(size)) {
	for (let n = 0; n < size;) {
		const { bytesRead } = await file.read(buffer, n, size - n, position + n);
		check(bytesRead);
		n += bytesRead;
	}
	return buffer.subarray(0, size);
}

async function manifest(file: FileHandle, root: string, limits: typeof archiveLimits) {
	const { size } = await file.stat();
	check(size >= 22 && size <= 2 ** 31);
	const end = await read(file, size - 22, 22);
	check(end.readUInt32LE() === 0x06054b50);
	const wide = end.readUInt16LE(10) === 65535;
	check(!wide || size >= 98);
	const tail = wide ? await read(file, size - 98, 98) : end;
	if (wide) {
		check(tail.readUInt32LE(56) === 0x07064b50 && tail.readBigUInt64LE(64) === BigInt(size - 98));
		check(tail.readUInt32LE() === 0x06064b50 && tail.readBigUInt64LE(4) === 44n);
	}
	const count = wide ? Number(tail.readBigUInt64LE(32)) : end.readUInt16LE(10);
	const length = end.readUInt32LE(12), offset = end.readUInt32LE(16);
	check(count && count <= limits.entries && length <= limits.pathBytes + count * 46 && offset + length + tail.length === size);
	const cd = await read(file, offset, length);
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const entries: StoreZipEntry[] = [], checksums: number[] = [];
	const dirs = new Set<string>(), names = new Set<string>();
	let pos = 0, extracted = 0, pathBytes = 0;
	for (let i = 0; i < count; i++) {
		if (i && i % 1024 === 0) await new Promise<void>(resolve => setImmediate(resolve));
		check(pos + 46 <= length && cd.readUInt32LE(pos) === 0x02014b50);
		const bytes = cd.readUInt32LE(pos + 24), n = cd.readUInt16LE(pos + 28);
		pathBytes += n;
		extracted += bytes;
		check(pos + 46 + n <= length && pathBytes <= limits.pathBytes && extracted <= limits.extractedBytes);
		let path: string;
		try { path = decoder.decode(cd.subarray(pos + 46, pos + 46 + n)); }
		catch { check(false); }
		const dir = path.endsWith("/");
		const name = dir ? path.slice(0,-1) : path;
		const parts = name.split("/");
		check(parts.length <= limits.depth && parts[0] === root && (i === 0 ? dir && name === root : dirs.has(name.slice(0,name.lastIndexOf("/")) + "/")));
		parts.forEach(archiveSegment);
		const key = name.toUpperCase().toLowerCase().normalize("NFC");
		check(!names.has(key));
		names.add(key);
		const crc = cd.readUInt32LE(pos + 16);
		if (dir) {
			check(!bytes && !crc);
			dirs.add(path);
		}
		checksums.push(crc);
		entries.push({ path, size: BigInt(bytes) });
		pos += 46 + n;
	}
	// Reconstruct v1 records to validate every flag, offset and size, including ZIP64 sentinels.
	const plan = planStoreZip(entries);
	check(pos === length && tail.equals(zipEnd(plan)));
	pos = 0;
	for (const [i, entry] of plan.entries.entries()) {
		if (i && i % 1024 === 0) await new Promise<void>(resolve => setImmediate(resolve));
		check(cd.subarray(pos,pos + entry.centralLength).equals(storeZipHeader(entry, checksums[i]!)));
		pos += entry.centralLength;
	}
	return { plan, checksums, summary: { archive_bytes: size, extracted_bytes: extracted,
		file_count: count - dirs.size, directory_count: dirs.size } };
}

export async function extractWorkspaceArchive(file: FileHandle, root: string, stage: string, options?: Partial<typeof archiveLimits>) {
	const { plan, checksums, summary } = await manifest(file, root, { ...archiveLimits, ...options });
	await mkdir(stage, 0o700);
	try {
		const files: number[] = [];
		const target = (path: string) => join(stage, path.slice(root.length + 1));
		for (const [i,e] of plan.entries.entries()) {
			if (!e.dir) files.push(i);
			else {
				check((await read(file, Number(e.offset), e.localLength)).equals(storeZipHeader(e)));
				if (i) await mkdir(target(e.path), 0o700);
			}
		}
		let index = 0;
		async function worker() {
			const buffer = Buffer.allocUnsafe(256 * 1024);
			while (index < files.length) {
				const i = files[index++]!, e = plan.entries[i]!;
				let at = Number(e.offset);
				const size = Number(e.size);
				const first = await read(file, at, e.localLength + (size <= 65536 ? size + 16 : 0));
				check(first.subarray(0,e.localLength).equals(storeZipHeader(e)));
				at += e.localLength;
				const output = await open(target(e.path), "wx", 0o600);
				try {
					let crc = 0;
					for (let n = 0; n < size;) {
						const chunk = size <= 65536 ? first.subarray(e.localLength,e.localLength + size)
							: await read(file, at + n, Math.min(size - n, buffer.length), buffer);
						crc = crc32(chunk, crc);
						for (let written = 0; written < chunk.length;) {
							const { bytesWritten } = await output.write(chunk, written, chunk.length - written, n + written);
							check(bytesWritten);
							written += bytesWritten;
						}
						n += chunk.length;
					}
					const dd = size <= 65536 ? first.subarray(-16) : await read(file, at + size, 16);
					check(crc === checksums[i] && dd.readUInt32LE() === 0x08074b50 && dd.readUInt32LE(4) === crc
						&& dd.readUInt32LE(8) === size && dd.readUInt32LE(12) === size && (await output.stat()).nlink === 1);
				} finally { await output.close(); }
			}
		}
		const results = await Promise.allSettled(Array.from({ length: Math.min(files.length,8) },
			() => worker().catch(error => { index = files.length; throw error; })));
		for (const result of results) if (result.status === "rejected") throw result.reason;
		return summary;
	} catch (error) {
		await rm(stage, { recursive: true, force: true });
		throw error;
	}
}
