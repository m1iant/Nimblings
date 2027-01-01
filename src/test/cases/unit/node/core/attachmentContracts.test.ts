import { describe, expect, it } from "vitest";
import {
	conversationInputText, isAttachmentInputPart, parseModelInputContent, parseQueueEditContent,
	parseStoredConversationInput, parseTransportConversationInput,
} from "../../../../../core";

const base = { artifact_id: "artifact_1", sha256: "a".repeat(64) };
const file = { ...base, type: "file", filename: "empty.txt", mime: "text/plain", size_bytes: 0 };
const image = { ...base, type: "image", mime: "image/png", size_bytes: 10, width: 1, height: 1, detail: "auto" };
const upload = { type: "file", artifact_id: base.artifact_id, upload_token: "token" };

describe("ordered attachments", () => {
	it("separates receipt, stored metadata, and model provenance", () => {
		expect(parseTransportConversationInput({ parts: [upload] }).parts).toEqual([upload]);
		expect(() => parseTransportConversationInput({ parts: [{ ...upload, filename: "spoof" }] })).toThrow();
		expect(parseStoredConversationInput({ parts: [file] }).parts).toEqual([file]);
		expect(() => parseStoredConversationInput({ parts: [{ ...file, upload_token: "leak" }] })).toThrow();
		const model = { ...file, source_item_id: "item", part_ordinal: 4 };
		expect(parseModelInputContent([model])).toEqual([model]);
		expect(() => parseModelInputContent([file])).toThrow();
	});
	it("keeps old and named images alongside large files without changing image budgets", () => {
		const parts = [image, { ...image, filename: "café-screenshot.png" }, { ...file, size_bytes: 2 ** 30 }, { type: "text", text: "ok" }];
		const stored = parseStoredConversationInput({ parts });
		expect(stored.parts).toEqual(parts);
		expect(stored.parts.filter(isAttachmentInputPart)).toHaveLength(3);
		expect(conversationInputText(stored.parts)).toBe("ok");
		expect(() => parseStoredConversationInput({ parts: Array(6).fill(image) })).toThrow();
	});
	it("validates persisted file descriptors", () => {
		for (const invalid of [{ filename: "../evil" }, { mime: "bad" }, { size_bytes: -1 }, { sha256: "bad" }, { size_bytes: 1.5 }])
			expect(() => parseStoredConversationInput({ parts: [{ ...file, ...invalid }] })).toThrow();
	});
	it("retains exact queue locators without allowing edited metadata", () => {
		const retained = { type: "retained_file", artifact_id: base.artifact_id, source_item_id: "item", part_ordinal: 3 };
		expect(parseQueueEditContent({ parts: [retained, upload] }).parts).toEqual([retained, upload]);
		expect(() => parseQueueEditContent({ parts: [{ ...retained, detail: "auto" }] })).toThrow();
	});
});
