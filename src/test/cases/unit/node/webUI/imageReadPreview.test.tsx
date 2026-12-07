import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	ImageDetail,
	imageSizeText,
	ImageDropdown,
} from "../../../../../webUI/operations/pageOperationImage";

const read = {
	image_detail_kind: "read" as const,
	path: "qa/d06-desktop.png",
	artifact_id: "artifact_snapshot_1",
	content_url: "/sessions/s1/artifacts/artifact_snapshot_1/content",
	mime: "image/png",
	size_bytes: 250_880,
	width: 1280,
	height: 720,
};

describe("tool:image.read previews", () => {
	it("shows the whole snapshot with size, format and bytes in the expanded row", () => {
		const html = renderToStaticMarkup(<ImageDropdown image={read} />);
		expect(html).toContain('class="read-image-snapshot inline"');
		expect(html).toContain(`src="${read.content_url}"`);
		expect(html).toContain("1280 × 720 · PNG · 245 KB");
		// The row already shows the path; no generation fields, ids or hashes.
		expect(html).not.toContain("qa/d06-desktop.png\"><");
		expect(html).not.toMatch(/Mode|Model|References|artifact_snapshot_1<|sha256/);
	});

	it("makes the image the main content of Open detail, path once and no internal ids", () => {
		const html = renderToStaticMarkup(<ImageDetail image={read} />);
		expect(html).toContain('class="read-image-snapshot detail"');
		expect(html.match(/qa\/d06-desktop\.png/g)?.length).toBe(2); // shown path + image alt text
		expect(html).toContain("1280 × 720 · PNG · 245 KB");
		expect(html).not.toMatch(/Generated image|Input<|Result<|artifact_snapshot_1<|sha256|base64/);
	});

	it("shows the failure reason without an empty image area", () => {
		const html = renderToStaticMarkup(
			<ImageDetail image={{ image_detail_kind: "read", path: "missing.png" }} error="Image not found: /w/missing.png." />,
		);
		expect(html).toContain("Image not found");
		expect(html).not.toContain("read-image-snapshot");
	});

	it("formats facts compactly", () => {
		expect(imageSizeText({ width: 2, height: 1, mime: "image/webp", size_bytes: 70 })).toBe("2 × 1 · WebP · 70 B");
		expect(imageSizeText({ width: 4000, height: 3000, mime: "image/jpeg", size_bytes: 3_250_000 })).toBe("4000 × 3000 · JPEG · 3.1 MB");
	});
});
