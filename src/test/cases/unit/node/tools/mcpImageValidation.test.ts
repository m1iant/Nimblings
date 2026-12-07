import { describe, expect, it } from "vitest";
import {
	createMcpToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { decodeMcpImage } from "../../../../../tools/builtins/mcpImages";
import type { McpResultContent } from "../../../../../mcp";

const png =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==";
const image = { type: "image", data: png, mimeType: "image/png" };
const resourceLink: McpResultContent = {
	role: "mcp.tool.result.resource_link",
	mime: "image/png",
	storage_preference: "inline",
	value: {
		type: "resource_link",
		uri: "file:///images/photo.png",
		name: "photo.png",
		mimeType: "image/png",
	},
};
const embeddedResource: McpResultContent = {
	role: "mcp.tool.result.resource",
	mime: "image/png",
	storage_preference: "file",
	value: { uri: "file:///images/photo.png", blob: png, mimeType: "image/png" },
};

describe("MCP image admission", () => {
	it.each([resourceLink, embeddedResource])(
		"preserves $role with an image MIME as a resource",
		async (content) => {
			const persistence = createInMemoryToolInvocationPersistence();
			const result = await makeContentService(persistence, [content]).execute({
				tool_id: "mcp:editor.capture",
				input: {},
				surface: "test",
				provenance: {},
			});
			expect(result.result.ok).toBe(true);
			expect(result.result.images).toBeUndefined();
			expect(persistence.artifacts).toHaveLength(1);
			expect(persistence.artifacts[0]).toMatchObject({
				role: content.role,
				value: content.value,
			});
			expect(persistence.artifacts[0]?.bytes).toBeUndefined();
			expect(result.result.structured).toMatchObject({
				body_kind: "content_items",
				content_items: [{ role: content.role, artifact_id: "artifact_1" }],
			});
		},
	);
	it("decodes only the inline image in a mixed text/link/resource/image result", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const result = await makeContentService(persistence, [
			{
				role: "mcp.tool.result.text",
				mime: "text/plain",
				value: "Image search results",
			},
			resourceLink,
			embeddedResource,
			{ role: "mcp.tool.result.image", mime: "image/png", value: image },
		]).execute({
			tool_id: "mcp:editor.capture",
			input: {},
			surface: "test",
			provenance: {},
		});
		expect(result.result.ok).toBe(true);
		expect(result.result.images).toHaveLength(1);
		expect(result.result.images?.[0]).toMatchObject({
			artifact_id: "artifact_3",
			part_ordinal: 3,
		});
		expect(persistence.artifacts.map((artifact) => artifact.role)).toEqual([
			resourceLink.role,
			embeddedResource.role,
			"mcp.tool.result.image",
		]);
		expect(persistence.artifacts[2]?.bytes).toEqual(
			Uint8Array.from(Buffer.from(png, "base64")),
		);
		expect(result.result.structured).toMatchObject({
			content_items: [
				{ role: "mcp.tool.result.text", value: "Image search results" },
				{ role: resourceLink.role, artifact_id: "artifact_1" },
				{ role: embeddedResource.role, artifact_id: "artifact_2" },
				{
					role: "mcp.tool.result.image",
					artifact_id: "artifact_3",
					part_ordinal: 3,
				},
			],
		});
	});
	it.each<Record<string, string>>([
		{ type: "image", data: "AA==" },
		{ type: "image", data: `${png}\n` },
		{ type: "image", data: png.slice(0, -4) },
		{ type: "image", data: png, mimeType: "image/jpeg" },
		{ type: "image", data: "x".repeat(28_000_000) },
	])(
		"rejects invalid image bytes/encoding/MIME before persistence",
		(value) => {
			expect(() => decodeMcpImage(value, "image/png")).toThrow();
		},
	);
	it("rejects corrupt compressed PNG data even with a valid chunk checksum", () => {
		const invalid = Buffer.from(png, "base64");
		// IDAT payload begins at byte 41 in this fixture. Keep chunk size and CRC valid.
		invalid[41] = 0;
		let crc = 0xffffffff;
		for (const byte of invalid.subarray(37, 54)) {
			crc ^= byte;
			for (let bit = 0; bit < 8; bit++)
				crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
		}
		invalid.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 54);
		expect(() =>
			decodeMcpImage(
				{ type: "image", data: invalid.toString("base64") },
				"image/png",
			),
		).toThrow();
	});
	it("rejects a bad member without publishing earlier images and preserves an actionable error", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = makeService(persistence, [
			image,
			{ type: "image", data: "AA==" },
		]);
		const result = await service.execute({
			tool_id: "mcp:editor.capture",
			input: {},
			surface: "test",
			provenance: {},
		});
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "mcp_image_invalid" },
		});
		expect(result.result.summary).toContain("PNG, JPEG, or WebP");
		expect(persistence.artifacts).toHaveLength(0);
	});
	it("keeps repeated image observations in source order with distinct ordinals", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = makeService(persistence, [image, image]);
		const result = await service.execute({
			tool_id: "mcp:editor.capture",
			input: {},
			surface: "test",
			provenance: {},
		});
		expect(result.result.ok).toBe(true);
		expect(result.result.images?.map((part) => part.part_ordinal)).toEqual([
			0, 1,
		]);
		expect(persistence.artifacts).toHaveLength(2);
		for (const artifact of persistence.artifacts)
			expect(artifact.bytes).toEqual(
				Uint8Array.from(Buffer.from(png, "base64")),
			);
	});
	it("bounds image count before artifact publication", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const result = await makeService(
			persistence,
			Array(33).fill(image),
		).execute({
			tool_id: "mcp:editor.capture",
			input: {},
			surface: "test",
			provenance: {},
		});
		expect(result.result.error?.code).toBe("mcp_image_invalid");
		expect(persistence.artifacts).toHaveLength(0);
	});
});

function makeService(
	persistence: ReturnType<typeof createInMemoryToolInvocationPersistence>,
	images: { type: string; data: string; mimeType?: string }[],
) {
	return makeContentService(
		persistence,
		images.map((value) => ({
			role: "mcp.tool.result.image",
			mime: "image/png",
			value,
		})),
	);
}

function makeContentService(
	persistence: ReturnType<typeof createInMemoryToolInvocationPersistence>,
	content: McpResultContent[],
) {
	return createToolInvocationService({
		registry: createToolRegistry(
			createMcpToolHandlers({
				catalog: {
					generated_at: "2026-09-22",
					tools: [{ server_id: "editor", tool_name: "capture" }],
				},
				executeTool: () => ({
					ok: true,
					summary: "Captured.",
					content,
				}),
			}),
		),
		persistence,
	});
}
