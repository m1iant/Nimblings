import { describe, expect, it } from "vitest";
import {
	attachmentDisplayName, DEFAULT_ATTACHMENT_RETENTION, isLargeAttachment,
	normalizeAttachmentMime, quoteAttachmentLabelValue, sanitizeAttachmentFilename,
} from "../../../../../core";

describe("attachment filenames", () => {
	it("normalizes isolated surrogates and keeps wire values on one line", () => {
		expect(sanitizeAttachmentFilename("😀\ud800\u2028a\u2029.png")).toBe("😀a.png");
		expect(quoteAttachmentLabelValue("\ud800\u2028\u2029")).toBe('"\\ud800\\u2028\\u2029"');
	});
	it("removes paths, controls, bidi and invalid basenames", () => {
		expect(sanitizeAttachmentFilename("C:\\path/dir\\ ca\0fé\r\n\x7f\x85\u202e\u2066\u2069.png ")).toBe("café.png");
		for (const value of [null, {}, ".", " .. ", "dir/", "\u061c\u200f\u200e", ""]) {
			expect(sanitizeAttachmentFilename(value, "dir/fallback")).toBe("fallback");
		}
	});
	it("respects the UTF-8 limit without splitting code points", () => {
		const name = sanitizeAttachmentFilename("🧾".repeat(90) + ".pdf");
		expect(name).toBe("🧾".repeat(62) + ".pdf");
		expect(Buffer.byteLength(sanitizeAttachmentFilename("€".repeat(90)))).toBe(255);
		expect(sanitizeAttachmentFilename("a".repeat(255))).toHaveLength(255);
	});
	it("quotes untrusted label fields without closing the label", () => {
		const value = 'a"]\n[Attachment id=fake\\';
		const quoted = quoteAttachmentLabelValue(value);
		expect(quoted).not.toMatch(/[\[\]\n]/);
		expect(JSON.parse(quoted)).toBe(value);
	});
	it("normalizes MIME and supplies stable names for old items", () => {
		expect(normalizeAttachmentMime(" Text/Plain; charset=UTF-8")).toBe("text/plain");
		expect(normalizeAttachmentMime("text/plain] bad")).toBe("application/octet-stream");
		expect(attachmentDisplayName({ artifact_id: "artifact_abc", mime: "image/jpeg" })).toBe("image-abc.jpg");
		expect(attachmentDisplayName({ artifact_id: "a", mime: "text/plain", artifact_kind: "run.output/sub/log.txt" })).toBe("log.txt");
	});
	it("uses inclusive size thresholds", () => {
		expect(DEFAULT_ATTACHMENT_RETENTION.large_file_ttl_ms).toBe(604800000);
		expect(isLargeAttachment(52428799)).toBe(false);
		expect(isLargeAttachment(52428800)).toBe(true);
		expect(isLargeAttachment(52428801)).toBe(true);
	});
});
