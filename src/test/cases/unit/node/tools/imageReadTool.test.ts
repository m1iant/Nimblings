import { chmodSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	createToolInvocationService,
	createToolRegistry,
	imageReadHandler,
	resolveFileToolAccessPlan,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import type { FileSystemToolHandlersInput } from "../../../../../tools";

// Actual PNG: two pixels, red followed by blue; valid CRC and compressed scanline.
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==",
	"base64",
);
// 2×1 JPEG written by macOS sips from the PNG above.
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAqADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQACAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A/IvxD/yH9S/6+Zv/AEM1j1seIf8AkP6l/wBfM3/oZrHr+qD+1D//2Q==", "base64");
// 1×1 lossless and lossy WebP.
const webpLossless = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
const webpLossy = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
/** A WebP whose only chunk is the given bitstream, with RIFF and chunk sizes that match. */
function webpWith(kind: "VP8 " | "VP8L", payload: Buffer): Buffer {
	const chunk = Buffer.concat([Buffer.from(kind, "ascii"), Buffer.alloc(4), payload, Buffer.alloc(payload.length % 2)]);
	chunk.writeUInt32LE(payload.length, 4);
	const riff = Buffer.concat([Buffer.from("RIFF", "ascii"), Buffer.alloc(4), Buffer.from("WEBP", "ascii"), chunk]);
	riff.writeUInt32LE(riff.length - 8, 4);
	return riff;
}
const scanStart = jpeg.indexOf(Buffer.from([0xff, 0xda]));
// The scan header is followed straight by a comment segment: no entropy-coded data at all.
const jpegWithoutScanData = Buffer.concat([jpeg.subarray(0, scanStart + 2 + jpeg.readUInt16BE(scanStart + 2)), Buffer.from([0xff, 0xfe, 0x00, 0x02, 0xff, 0xd9])]);
// Every Huffman table segment turned into an application segment of the same length.
const jpegWithoutHuffman = Buffer.from(jpeg);
for (let index = jpegWithoutHuffman.indexOf(Buffer.from([0xff, 0xc4])); index >= 0; index = jpegWithoutHuffman.indexOf(Buffer.from([0xff, 0xc4]), index + 2))
	jpegWithoutHuffman[index + 1] = 0xe5;
const root = mkdtempSync(join(tmpdir(), "nimblings-image-read-"));
afterAll(() => {
	chmodSync(join(root, "locked.png"), 0o644);
	rmSync(root, { recursive: true, force: true });
});
writeFileSync(join(root, "shot.png"), png);
writeFileSync(join(root, "named.jpg"), png);
writeFileSync(join(root, "broken.png"), Buffer.from("not an image at all"));
writeFileSync(join(root, "notes.gif"), png);
writeFileSync(join(root, "huge.png"), "");
truncateSync(join(root, "huge.png"), 20 * 1024 * 1024 + 1);
writeFileSync(join(root, "photo.jpg"), jpeg);
writeFileSync(join(root, "lossless.webp"), webpLossless);
writeFileSync(join(root, "lossy.webp"), webpLossy);
writeFileSync(join(root, "no-scan-data.jpg"), jpegWithoutScanData);
writeFileSync(join(root, "no-huffman.jpg"), jpegWithoutHuffman);
writeFileSync(join(root, "cut-before-end.jpg"), jpeg.subarray(0, jpeg.length - 6));
// Containers and headers intact, pixel data damaged: only decoding finds these.
const jpegZeroScan = Buffer.from(jpeg);
jpegZeroScan.fill(0, scanStart + 2 + jpeg.readUInt16BE(scanStart + 2), jpeg.length - 2);
writeFileSync(join(root, "zeroed-scan.jpg"), jpegZeroScan);
writeFileSync(join(root, "lossless-one-zero-byte.webp"), webpWith("VP8L", Buffer.concat([webpLossless.subarray(20, 25), Buffer.from([0])])));
const lossyDamaged = Buffer.from(webpLossy);
lossyDamaged.fill(0xff, 30);
writeFileSync(join(root, "lossy-damaged.webp"), lossyDamaged);
// Header only: the 5-byte VP8L header with no pixel data after it.
writeFileSync(join(root, "lossless-header-only.webp"), webpWith("VP8L", webpLossless.subarray(20, 25)));
// Lossy frame cut to its 10-byte header; the header promises a longer first partition.
writeFileSync(join(root, "lossy-cut.webp"), webpWith("VP8 ", webpLossy.subarray(20, 30)));
mkdirSync(join(root, "folder.png"));
writeFileSync(join(root, "locked.png"), png);
chmodSync(join(root, "locked.png"), 0o000);

function service(options: FileSystemToolHandlersInput = {}) {
	const persistence = createInMemoryToolInvocationPersistence();
	return {
		persistence,
		service: createToolInvocationService({
			registry: createToolRegistry([imageReadHandler({ defaultCwd: root, ...options })]),
			persistence,
		}),
	};
}

async function read(input: Record<string, string>, options?: FileSystemToolHandlersInput) {
	const { service: tools, persistence } = service(options);
	const execution = await tools.execute({ tool_id: "tool:image.read", input, surface: "test", provenance: {} });
	return { result: execution.result, persistence };
}

describe("tool:image.read", () => {
	it("returns the real pixels as one snapshot image owned by the invocation", async () => {
		const { result, persistence } = await read({ path: "shot.png" });
		expect(result).toMatchObject({
			ok: true,
			structured: { kind: "image.read", path: join(root, "shot.png"), mime: "image/png", width: 2, height: 1, size_bytes: png.byteLength },
		});
		const [image] = result.images ?? [];
		expect(image).toMatchObject({ mime: "image/png", width: 2, height: 1, size_bytes: png.byteLength, detail: "auto", part_ordinal: 0 });
		expect(result.contentRefs).toEqual([image?.artifact_id]);
		const stored = await persistence.readArtifact?.(image!.artifact_id);
		expect(stored).toMatchObject({ artifact_kind: "tool.image.read.snapshot", mime: "image/png" });
		expect(Buffer.from(stored!.bytes)).toEqual(png);
		// The model sees words that say the pixels follow, not encoded bytes.
		expect(result.modelText).toContain("2x1 PNG");
		expect(JSON.stringify(result)).not.toContain(png.toString("base64"));
	});

	it.each([
		["photo.jpg", "image/jpeg", 2, 1],
		["lossless.webp", "image/webp", 1, 1],
		["lossy.webp", "image/webp", 1, 1],
	] as const)("reads a structurally complete %s", async (path, mime, width, height) => {
		const { result } = await read({ path });
		expect(result).toMatchObject({ ok: true, structured: { mime, width, height } });
	});

	// Structure checks name the broken part; a real decode catches damaged pixel data behind a valid header.
	it.each([
		["no-scan-data.jpg", /not a readable JPEG image: JPEG scan has no image data\. Regenerate or re-save/],
		["no-huffman.jpg", /not a readable JPEG image: JPEG is missing its quantization or Huffman tables/],
		["cut-before-end.jpg", /not a readable JPEG image: Incomplete JPEG image/],
		["lossless-header-only.webp", /not a readable WebP image: WebP lossless frame has no image data/],
		["lossy-cut.webp", /not a readable WebP image: WebP lossy frame data is shorter than its header says/],
		["zeroed-scan.jpg", /not a readable JPEG image: JPEG pixel data could not be decoded/],
		["lossless-one-zero-byte.webp", /not a readable WebP image: WebP pixel data could not be decoded/],
		["lossy-damaged.webp", /not a readable WebP image: WebP pixel data could not be decoded/],
	] as const)("refuses %s whose header is valid but whose image data is missing or cut", async (path, message) => {
		const { result } = await read({ path });
		expect(result).toMatchObject({ ok: false, error: { code: "image_invalid" } });
		expect(result.error?.message).toMatch(message);
		expect(result.images).toBeUndefined();
	});

	it("refuses at call time when the calling model does not read images", async () => {
		const { result } = await read({ path: "shot.png" }, { modelAcceptsImages: () => false });
		expect(result).toMatchObject({ ok: false, error: { code: "image_input_unsupported", message: "The current model does not accept images, so image.read cannot show this file to it. Describe the check you need to the user instead, or ask them to switch this conversation to a model that reads images.", retryable: false } });
		expect(result.error?.message).toMatch(/does not accept images.*model that reads images/);
		expect(result.images).toBeUndefined();
	});

	it.each([
		[{ path: "missing.png" }, "file_not_found", /Image not found: .*missing\.png.*search\.glob/],
		[{ path: "folder.png" }, "file_not_regular", /Not a regular file/],
		[{ path: "notes.gif" }, "image_format_unsupported", /not a PNG, JPEG or WebP file \(extension \.gif\)/],
		[{ path: "broken.png" }, "image_invalid", /not a readable PNG image: .*Regenerate or re-save/],
		[{ path: "named.jpg" }, "image_extension_mismatch", /named \.jpg but contains PNG data\. Rename it/],
		[{ path: "huge.png" }, "image_too_large", /accepts at most 20971520 bytes/],
		[{ path: "locked.png" }, "file_permission_denied", /No permission to read/],
		[{ path: "shot.png", cwd: join(root, "nowhere") }, "file_not_found", /Image not found/],
	] as const)("explains %j as %s", async (input, code, message) => {
		const { result } = await read(input);
		expect(result).toMatchObject({ ok: false, error: { code } });
		expect(result.error?.message).toMatch(message);
		expect(result.images).toBeUndefined();
	});

	it("rejects extra fields and reads one image per call", async () => {
		const { result } = await read({ path: "shot.png", paths: "a.png" } as Record<string, string>);
		expect(result).toMatchObject({ ok: false, error: { code: "tool_input_schema_invalid" } });
	});

	it("is a file read for path policy", async () => {
		expect(await resolveFileToolAccessPlan("tool:image.read", { path: "shot.png" }, { defaultCwd: root }))
			.toEqual({ targets: [{ path: join(root, "shot.png"), action: "read" }] });
	});
});

it("reads attachment pixels through the session gateway and creates its own snapshot", async () => {
	const { attachmentFixture, attachmentContext } = await import("../../../../support/fixtures/attachmentTool");
	const { service: tools, persistence } = service();
	Object.assign(persistence, { attachments: attachmentFixture(png) });
	const execution = await tools.execute({ tool_id: "tool:image.read", input: { artifact_id: "artifact_a" }, surface: "test", provenance: {} });
	expect(execution.result.images?.[0]).toMatchObject({ width: 2, height: 1 });
	expect(execution.result.images?.[0]?.artifact_id).not.toBe("artifact_a");
	expect(() => imageReadHandler().validate!({ path: "x", artifact_id: "a" }, attachmentContext())).toThrow();
});
