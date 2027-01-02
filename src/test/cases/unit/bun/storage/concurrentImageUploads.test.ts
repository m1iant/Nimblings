import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import { discardUnpinnedImage, stageInputImageUpload } from "../../../../../storage/commands/inputUploadStaging";
import type { SessionDbRef } from "../../../../../storage/types";

function makePng(width: number, height: number): Uint8Array {
	const raw = Buffer.alloc((width * 4 + 1) * height);
	for (let y = 0; y < height; y++) {
		raw[y * (width * 4 + 1)] = 0;
		for (let i = 1; i <= width * 4; i++) raw[y * (width * 4 + 1) + i] = ((y * 31 + i * 17) & 0xff);
	}
	const idat = zlib.deflateSync(raw, { level: 1 });
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
		crcTable[n] = c >>> 0;
	}
	const crc32 = (buf: Buffer) => {
		let c = 0xffffffff;
		for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (type: string, data: Buffer) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length, 0);
		const t = Buffer.from(type, "ascii");
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
		return Buffer.concat([len, t, data, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	return new Uint8Array(
		Buffer.concat([
			Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
			chunk("IHDR", ihdr),
			chunk("IDAT", idat),
			chunk("IEND", Buffer.alloc(0)),
		]),
	);
}

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Concurrent image upload capacity", () => {
	it("cancels a POST while the request body is still arriving", async () => {
		const dir = mkdtempSync(join(tmpdir(), "nimblings-upload-"));
		dirs.push(dir);
		const db = { session_id: "draft", project_root: dir, db_path: join(dir, "draft.sqlite") };
		async function* body() {
			yield makePng(2, 2);
			expect(discardUnpinnedImage(db, "before_publish")).toBe(true);
		}
		await expect(stageInputImageUpload(db, body(), { cancelToken: "before_publish" }))
			.rejects.toMatchObject({ code: "upload_cancelled" });
	});

	it("admits 6 concurrent small PNG uploads (~2.4 MiB total) without false INPUT_UPLOAD_CAPACITY", async () => {
		const dir = mkdtempSync(join(tmpdir(), "nimblings-upload-"));
		dirs.push(dir);
		const db: SessionDbRef = {
			session_id: "sess_p2_7",
			project_root: dir,
			db_path: join(dir, "session.sqlite"),
		};
		const png = makePng(200, 200);
		const makeStream = async function* () {
			await new Promise((r) => setTimeout(r, 15));
			yield png;
		};

		const uploads = await Promise.all(
			Array.from({ length: 6 }, () =>
				stageInputImageUpload(db, makeStream(), {
					contentType: "image/png",
					contentLength: png.byteLength,
				}),
			),
		);
		expect(uploads).toHaveLength(6);
	});
});
