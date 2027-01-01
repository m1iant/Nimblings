import { expect, it } from "vitest";
import { anthropicInputPayloads, openAiInputPayloads } from "../../../../../model/providers/http/inputItemPayloads";
import { prepareModelInputImages, wireEncoder } from "../../../../../model/modelInputImages";
import { AttachmentContentMissingError, type ModelInputImagePart } from "../../../../../core";
import type { ModelInputItem, ModelRequest } from "../../../../../modelContext";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";

const image: ModelInputImagePart = {
	type: "image", artifact_id: "artifact_photo", filename: "a].png", mime: "image/png", size_bytes: 10,
	width: 2, height: 3, detail: "auto", sha256: "a".repeat(64), source_item_id: "item_photo", part_ordinal: 0,
};
const user: ModelInputItem = { kind: "history", layer: "owning_actor_history", priority: 1, role_hint: "user", text: "",
	content: [image, { type: "file", artifact_id: "artifact_pdf", filename: "doc.pdf", mime: "application/pdf",
		size_bytes: 12345678, sha256: "b".repeat(64), source_item_id: "item_photo", part_ordinal: 1 }] };
const { source_item_id, filename, ...pixels } = image;
const tool: ModelInputItem = { kind: "tool_result", layer: "owning_actor_history", priority: 1, role_hint: "tool", text: "",
	tool_result: { toolId: "mcp:screenshot", toolCallId: "call", toolInvocationId: "invocation", ok: true,
		providerMetadata: { provider_tool_name: "screenshot" }, modelText: "captured", contentRefs: ["artifact_mcp"],
		images: [{ ...pixels, artifact_id: "artifact_mcp", source_tool_invocation_id: "invocation" }] } };
const photo = '[Attachment id=artifact_photo name="a\\u005d.png" mime=image/png size=10 dimensions=2x3]';
const pdf = '[Attachment id=artifact_pdf name="doc.pdf" mime=application/pdf size=12345678]';
const screenshot = "[Attachment id=artifact_mcp mime=image/png size=10 dimensions=2x3]";

it("keeps labels adjacent to native pixels and merges adjacent Anthropic blocks in order", () => {
	const encodeImage = () => "pixels";
	expect(openAiInputPayloads([user, tool], { encodeImage })).toMatchObject([
		{ content: [{ text: photo }, { type: "input_image" }, { text: pdf }] },
		{ type: "function_call" }, { output: [{ text: "captured" }, { text: screenshot }, { type: "input_image" }] },
	]);
	const text = { ...user, content: undefined, text: "next" };
	expect(anthropicInputPayloads([text, text, user, text, tool, user], encodeImage).messages).toMatchObject([
		{ role: "user", content: [{ text: "next\n\nnext" }, { text: photo }, { type: "image" }, { text: pdf }, { text: "next" }] },
		{ role: "assistant", content: [{ type: "tool_use" }] },
		{ role: "user", content: [{ type: "tool_result", content: [{ text: "captured" }, { text: screenshot }, { type: "image" }] },
			{ text: photo }, { type: "image" }, { text: pdf }] },
	]);
});

it("degrades a probe/read race without encoding missing tool or user images", async () => {
	const request: ModelRequest = { model: { provider_id: "fake", model_id: "test" }, input: [user, tool], provenance: {} };
	const resolvedImages = await prepareModelInputImages(request, new FakeProviderAdapter({ imageInput: true }),
		Object.assign(async () => { throw new AttachmentContentMissingError(); }, { probeAttachment: () => "available" as const }));
	const encodeImage = wireEncoder({ request, resolvedImages });
	for (const payload of [openAiInputPayloads(request.input, { encodeImage }), anthropicInputPayloads(request.input, encodeImage)]) {
		expect(JSON.stringify(payload).match(/status=missing/g)).toHaveLength(2);
		expect(JSON.stringify(payload)).not.toContain("base64");
	}
});
