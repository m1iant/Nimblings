import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { crc32 } from "../../../../../core/archive/crc32";
import { planStoreZip, streamStoreZip, zipEnd, type StoreZipEntry } from "../../../../../core/archive/storeZip";

async function collect(entries: StoreZipEntry[]) {
	const plan = planStoreZip(entries);
	const chunks = [];
	for await (const bytes of streamStoreZip(plan)) chunks.push(bytes);
	const result = Buffer.concat(chunks);
	expect(BigInt(result.length)).toBe(plan.totalBytes);
	return result;
}

it("streams deterministic UTF-8 STORE records readable by Python zipfile", async () => {
	expect(crc32(Buffer.from("56789"), crc32(Buffer.from("1234")))).toBe(0xcbf43926);
	const entries = [
		{ path: "café/😀", size: 9n, async *open() { yield Buffer.from("1234"); yield Buffer.from("56789"); } },
		{ path: "café/", size: 0n }, { path: "empty/", size: 0n }, { path: "zero", size: 0n },
	];
	const bytes = await collect(entries);
	expect(bytes).toEqual(await collect(entries.reverse()));
	expect((await collect([])).length).toBe(22);
	execFileSync("python3", ["-c", `import io,sys,zipfile
z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
assert z.testzip() is None
assert z.namelist()==['café/','café/😀','empty/','zero']
assert z.read('café/😀')==b'123456789' and z.read('zero')==b''
assert all(x.compress_type==0 for x in z.infolist())`], { input: bytes });
});

it.each([65534,65535,65536])("handles %i entries at the exact ZIP64 sentinel", count => {
	const plan = planStoreZip(Array.from({length: count}, (_, i) => ({ path: String(i), size: 0n })));
	expect(plan.zip64).toBe(count >= 65535);
	const end = Buffer.from(zipEnd(plan));
	expect(end.readUInt16LE(end.length - 12)).toBe(Math.min(count,65535));
	if (plan.zip64) expect(end.readBigUInt64LE(32)).toBe(BigInt(count));
});

it("sizes ZIP64 file, offset, and descriptor fields independently", async () => {
	const plan = planStoreZip([{ path: "a", size: 0xffffffffn }, { path: "b", size: 0x100000000n }, { path: "c", size: 1n }]);
	expect(plan.entries.map(e => [e.localExtra,e.centralExtra,e.descriptorLength])).toEqual([[20,20,24],[20,28,24],[0,12,16]]);
	expect(plan.cdOffset).toBeGreaterThan(0x200000000n);
	expect(Buffer.from(zipEnd(plan)).readBigUInt64LE(48)).toBe(plan.cdOffset);
	await expect(collect([{ path:"short", size:1n }])).rejects.toThrow("Incomplete");
});
