import { crc32 } from "./crc32";
import { classic, MAX16, MAX32, MAX64, ZipRecord } from "./zipFormat";

export type StoreZipEntry = {
	path: string;
	size: bigint;
	open?: (signal?: AbortSignal) => AsyncIterable<Uint8Array>;
};

function compare(a: Uint8Array, b: Uint8Array) {
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		if (a[i] !== b[i]) return a[i]! - b[i]!;
	}
	return a.length - b.length;
}

export function planStoreZip(input: readonly StoreZipEntry[]) {
	const encoder = new TextEncoder();
	let offset = 0n, cdSize = 0n;
	const sorted = input.map(entry => ({ ...entry, name: encoder.encode(entry.path) }))
		.sort((a,b) => compare(a.name,b.name));
	const entries = sorted.map((entry, i) => {
		const { path, size, name } = entry;
		const dir = path.endsWith("/");
		if (!name.length || name.length > 65535 || size < 0n || size > MAX64 || (dir && size !== 0n)
			|| /[\\\p{Cc}\p{Cs}]/u.test(path) || /^[a-z]:/i.test(path)
			|| (dir ? path.slice(0,-1) : path).split("/").some(p => !p || p === "." || p === "..")
			|| (i && !compare(sorted[i-1]!.name,name))) throw new Error("Invalid ZIP entry");
		const large = size >= MAX32, far = offset >= MAX32;
		const localExtra = large ? 20 : 0;
		const centralExtra = localExtra + (far ? large ? 8 : 12 : 0);
		const localLength = 30 + name.length + localExtra;
		const centralLength = 46 + name.length + centralExtra;
		const descriptorLength = dir ? 0 : large ? 24 : 16;
		const start = offset;
		offset += BigInt(localLength + descriptorLength) + size;
		cdSize += BigInt(centralLength);
		return { ...entry, dir, large, far, localExtra, centralExtra, localLength, centralLength, descriptorLength, offset: start };
	});
	const count = BigInt(entries.length);
	const zip64 = count >= MAX16 || offset >= MAX32 || cdSize >= MAX32;
	const totalBytes = offset + cdSize + (zip64 ? 98n : 22n);
	if (totalBytes > MAX64) throw new RangeError("Archive exceeds ZIP64");
	return { entries, count, zip64, cdOffset: offset, cdSize, totalBytes };
}

export type StoreZipPlan = ReturnType<typeof planStoreZip>;

export function storeZipHeader(e: StoreZipPlan["entries"][number], crc?: number) {
	const central = crc !== undefined;
	const extra = central ? e.centralExtra : e.localExtra;
	const h = new ZipRecord(central ? e.centralLength : e.localLength);
	if (central) h.u32(0x02014b50).u16(45);
	else h.u32(0x04034b50);
	const size = central || e.large ? classic(e.size) : 0;
	// DOS date 1980-01-01, midnight. Directories have no data descriptor.
	h.u16(e.large || e.far ? 45 : 20).u16(e.dir ? 0x800 : 0x808).u16(0).u16(0).u16(33)
		.u32(crc ?? 0).u32(size).u32(size).u16(e.name.length).u16(extra);
	if (central) h.u16(0).u16(0).u16(0).u32(e.dir ? 16 : 0).u32(classic(e.offset));
	h.put(e.name);
	if (extra) {
		h.u16(1).u16(extra - 4);
		if (e.large) h.u64(e.size).u64(e.size);
		if (central && e.far) h.u64(e.offset);
	}
	return h.finish();
}

export function zipEnd(plan: StoreZipPlan) {
	const { zip64, cdOffset, cdSize, count } = plan;
	const end = new ZipRecord(zip64 ? 98 : 22);
	if (zip64) end.u32(0x06064b50).u64(44n).u16(45).u16(45).u32(0).u32(0)
		.u64(count).u64(count).u64(cdSize).u64(cdOffset)
		.u32(0x07064b50).u32(0).u64(cdOffset + cdSize).u32(1);
	const n = classic(count, MAX16);
	return end.u32(0x06054b50).u16(0).u16(0).u16(n).u16(n).u32(classic(cdSize)).u32(classic(cdOffset)).u16(0).finish();
}

export async function* streamStoreZip(plan: StoreZipPlan, signal?: AbortSignal) {
	const checksums: number[] = [];
	for (const e of plan.entries) {
		signal?.throwIfAborted();
		yield storeZipHeader(e);
		let crc = 0, bytes = 0n;
		if (!e.dir && e.open) for await (const chunk of e.open(signal)) {
			signal?.throwIfAborted();
			bytes += BigInt(chunk.length);
			if (bytes > e.size) throw new Error("File grew during ZIP creation");
			crc = crc32(chunk, crc);
			yield chunk;
		}
		if (bytes !== e.size) throw new Error("Incomplete ZIP entry");
		checksums.push(crc);
		if (!e.dir) {
			const descriptor = new ZipRecord(e.descriptorLength).u32(0x08074b50).u32(crc);
			if (e.large) descriptor.u64(bytes).u64(bytes);
			else descriptor.u32(Number(bytes)).u32(Number(bytes));
			yield descriptor.finish();
		}
	}
	for (const [i,e] of plan.entries.entries()) {
		signal?.throwIfAborted();
		yield storeZipHeader(e, checksums[i]!);
	}
	yield zipEnd(plan);
}
