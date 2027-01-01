export const archiveLimits = {
	entries: 100_000, depth: 128, pathBytes: 32 * 1024 ** 2, extractedBytes: 2 * 1024 ** 3,
};

export const MAX32 = 0xffffffffn;
export const MAX16 = 0xffffn;
export const MAX64 = 0xffffffffffffffffn;

export class ZipRecord {
	readonly bytes: Uint8Array<ArrayBuffer>;
	private view: DataView;
	private at = 0;
	constructor(length: number) {
		this.bytes = new Uint8Array(length);
		this.view = new DataView(this.bytes.buffer);
	}
	u16(n: number) { this.view.setUint16(this.at, n, true); this.at += 2; return this; }
	u32(n: number) { this.view.setUint32(this.at, n, true); this.at += 4; return this; }
	u64(n: bigint) { this.view.setBigUint64(this.at, n, true); this.at += 8; return this; }
	put(bytes: Uint8Array) { this.bytes.set(bytes, this.at); this.at += bytes.length; return this; }
	finish() {
		if (this.at !== this.bytes.length) throw new Error("Invalid ZIP record length");
		return this.bytes;
	}
}

export function classic(n: bigint, limit = MAX32) {
	return Number(n >= limit ? limit : n);
}
