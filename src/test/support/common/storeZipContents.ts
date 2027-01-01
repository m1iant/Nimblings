import { crc32 } from "../../../core/archive/crc32";

export function storeZipContents(data: Buffer) {
	const end = data.length - 22;
	if (data.readUInt32LE(end) !== 0x06054b50) throw new Error("Missing ZIP trailer");
	let at = data.readUInt32LE(end + 16);
	const files = new Map<string, Buffer>();
	for (let i = 0; i < data.readUInt16LE(end + 10); i++) {
		if (data.readUInt32LE(at) !== 0x02014b50 || data.readUInt16LE(at + 10)) throw new Error("Invalid STORE entry");
		const length = data.readUInt16LE(at + 28);
		const name = data.toString("utf8", at + 46, at + 46 + length);
		const start = data.readUInt32LE(at + 42) + 30 + length;
		const bytes = data.subarray(start, start + data.readUInt32LE(at + 24));
		if (files.has(name) || crc32(bytes) !== data.readUInt32LE(at + 16))
			throw new Error("Duplicate or corrupt entry " + name);
		files.set(name, bytes);
		at += 46 + length;
	}
	if (at !== end) throw new Error("Invalid central directory");
	return files;
}
