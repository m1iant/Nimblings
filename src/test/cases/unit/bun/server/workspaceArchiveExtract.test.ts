import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { planStoreZip, streamStoreZip } from "../../../../../core/archive/storeZip";
import { extractWorkspaceArchive } from "../../../../../server/http/workspaceArchiveExtract";

let root: string, stage: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(),"archive-"));
	stage = join(root,"stage");
});
afterEach(() => rm(root,{ recursive:true, force:true }));
async function zip(...names: string[]) {
	const plan = planStoreZip(["r/", ...names.map(name => "r/" + name)].map(path => {
		const bytes = Buffer.from(path.endsWith("/") || path.endsWith("zero") ? "" : "PK\x07\x08");
		return { path, size: BigInt(bytes.length), async *open() { yield bytes; } };
	}));
	return Buffer.concat(await Array.fromAsync(streamStoreZip(plan)));
}
async function extract(data: Buffer, options?: Parameters<typeof extractWorkspaceArchive>[3]) {
	const file = await open(join(root,"archive.part"),"w+");
	try {
		await file.writeFile(data);
		return await extractWorkspaceArchive(file,"r",stage,options);
	} finally { await file.close(); }
}
it("extracts nested UTF-8, hidden files, dependencies, empty entries and 1000 files", async () => {
	const data = await zip("café😀/","café😀/zero",".git/",".git/config","empty/","node_modules/",
		...Array.from({length:1000},(_,i) => "node_modules/" + i));
	expect(await extract(data)).toMatchObject({ file_count:1002, directory_count:5, extracted_bytes:4004 });
	expect((await stat(join(stage,"empty"))).isDirectory()).toBe(true);
	expect((await stat(join(stage,"café😀/zero"))).size).toBe(0);
	expect(await readFile(join(stage,"node_modules/999"),"utf8")).toBe("PK\x07\x08");
});
it("copies large entries through repeated positioned reads", async () => {
	const payload = Buffer.alloc(700000, 42);
	payload[600000] = 9;
	const plan = planStoreZip([{path:"r/",size:0n},{path:"r/large",size:BigInt(payload.length),
		async *open() { yield payload; } }]);
	await extract(Buffer.concat(await Array.fromAsync(streamStoreZip(plan))));
	expect((await readFile(join(stage,"large"))).equals(payload)).toBe(true);
});
it.each(["r/..","r/.","/bad","r/C:","r//b","r/\\x","r/a\0","r/\x1f","r/.NiMbLiNgS","s/x","\\\\x","r/../x"])("rejects path %j", async path => {
	const original = "r/" + "x".repeat(path.length - 2);
	const data = await zip(original.slice(2));
	for (let i = data.indexOf(original); i >= 0; i = data.indexOf(original, i + original.length)) data.write(path,i);
	await expect(extract(data)).rejects.toThrow();
	await expect(stat(stage)).rejects.toMatchObject({code:"ENOENT"});
});
it("rejects duplicate names, prefix conflicts, Unicode aliases and malformed UTF-8", async () => {
	for (const names of [["a","a/"],["a","A"],["é","e\u0301"],["no/parent"],["x".repeat(256)]]) {
		await expect(extract(await zip(...names))).rejects.toThrow();
	}
	const duplicate = await zip("a","b");
	for (const i of [duplicate.indexOf("r/b"),duplicate.lastIndexOf("r/b")]) duplicate[i+2] = 97;
	await expect(extract(duplicate)).rejects.toThrow();
	const invalid = await zip("a");
	invalid[invalid.lastIndexOf("r/a") + 2] = 255;
	await expect(extract(invalid)).rejects.toThrow();
});
it("checks CRC, descriptor, local names, central offsets, encryption, compression, single disk and exact end", async () => {
	const data = await zip("a");
	const local = data.indexOf("r/a") - 30, cd = data.lastIndexOf("r/a") - 46;
	const descriptor = data.readUInt32LE(data.length - 6) - 16;
	expect(data.readUInt32LE(descriptor)).toBe(0x08074b50);
	for (const pos of [local+6,local+8,local+18,local+32,local+33,descriptor,descriptor+4,descriptor+8,descriptor+12,cd+8,cd+10,cd+16,cd+20,cd+42,data.length-18]) {
		const bad = Buffer.from(data);
		bad[pos] ^= 1;
		await expect(extract(bad)).rejects.toThrow();
		await expect(stat(stage)).rejects.toMatchObject({code:"ENOENT"});
	}
	await expect(extract(Buffer.concat([data,Buffer.of(0)]))).rejects.toThrow();
	for (const option of ["entries","depth","pathBytes","extractedBytes"]) await expect(extract(data,{[option]:1})).rejects.toThrow();
});
