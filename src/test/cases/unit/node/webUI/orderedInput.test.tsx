import { attachDraftReport, removeDraftReport } from "../../../../../webUI/conversations/input/orderedInputDraft";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
	ConversationItemDTO,
	ConversationPageDTO,
	ConversationTurnSummaryDTO,
} from "../../../../../server";
import type { QueueEditDTO } from "../../../../../server/conversations/queueRouteContracts";
import { uploadConversationImage, type InputImageUploadDTO } from "../../../../../webUI/conversations/input/conversationInputImageClient";
import {
	beginDraftImageUpload, cancelDraftImage,
	createInputDraft,
	draftToConversationInput,
	draftToQueueEditInput,
	inputDraftFromQueueEdit,
	inputDraftSummary,
	insertDraftImages,
	moveDraftImage,
	removeDraftImage,
	removeDraftImageWithCursor,
	settleDraftImageUpload,
	updateDraftText,
	type InputDraft,
	type DraftImagePart,
} from "../../../../../webUI/conversations/input/orderedInputDraft";
import {
	clipboardImages,
	droppedFiles,
	hasDraggedFiles,
	normalizeDroppedImageFiles,
	OrderedInputEditor,
	pageImageDropController,
} from "../../../../../webUI/conversations/input/orderedInputEditor";
import { OrderedInputContent } from "../../../../../webUI/conversations/input/orderedInputContent";
import { createOptimisticConversationInput, optimisticConversationInputAcknowledged } from "../../../../../webUI/conversations/pageConversationTranscript";
import { ConversationItemRow } from "../../../../../webUI/conversations/conversationItemRow";

function upload(id = "image"): InputImageUploadDTO {
	return {
		status: "staged",
		session_id: "session",
		artifact_id: id,
		upload_token: `token-${id}`,
		mime: "image/png",
		sha256: "a".repeat(64),
		size_bytes: 4,
		width: 2,
		height: 2,
		expires_at: "2099-01-01T00:00:00Z",
	};
}
function file(name = "image.png", type = "image/png") {
	return new File(["data"], name, { type });
}
function pending(id = "image", loader = async () => upload(id)) {
	return beginDraftImageUpload(file(), loader, id);
}
async function settle(draft: InputDraft, part: DraftImagePart) {
	if (part.source !== "upload" || part.status !== "uploading")
		throw new Error("Fixture needs pending upload");
	return settleDraftImageUpload(
		draft,
		part.id,
		part.request,
		await part.request,
	);
}
function edit(): QueueEditDTO {
	const image = {
		source_item_id: "item",
		part_ordinal: 1,
		artifact_id: "retained",
		sha256: "b".repeat(64),
		mime: "image/png" as const,
		size_bytes: 4,
		width: 2,
		height: 2,
		detail: "high" as const,
		content_url: "/sessions/s/artifacts/retained/content",
	};
	return {
		status: "ok",
		kind: "queue_edit",
		session_id: "session",
		queue_scope: "conversation:one",
		snapshot_event_seq: 9,
		command_id: "command",
		input_item_id: "item",
		queue_seq: 4,
		effective_position: 2,
		input_content: {
			parts: [
				{ type: "text", text: "before\n" },
				{
					type: "retained_image",
					source_item_id: "item",
					part_ordinal: 1,
					artifact_id: "retained",
					detail: "high",
				},
				{ type: "text", text: "after" },
			],
		},
		images: [image],
	};
}

describe("ordered input draft", () => {
	it("cancels by client token while the image POST response is delayed", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) =>
			init?.method === "DELETE" ? Promise.resolve(Response.json({ status: "cancelled" })) : new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))));
		try {
			const part = beginDraftImageUpload(file(), (image, signal, cancelToken) => uploadConversationImage({ sessionId: "session", image, signal, cancelToken }));
			if (part.source !== "upload" || part.status !== "uploading") throw new Error("Expected pending upload");
			await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
			cancelDraftImage(part, "session");
			expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
			expect(new Headers(fetch.mock.calls[0][1]?.headers).get("X-Input-Cancel-Token")).toBe(part.cancelToken);
			expect(fetch).toHaveBeenCalledWith("/sessions/session/input-images/" + part.cancelToken, expect.objectContaining({ method: "DELETE" }));
			expect(await part.request).toMatchObject({ ok: false });
		} finally { fetch.mockRestore(); }
	});

	it.each([false, true])("discards the receipt even if removal races completion (ready=%s)", async ready => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ status: "cancelled" }));
		try {
			const part = pending();
			if (part.source !== "upload" || part.status !== "uploading") throw new Error("Expected pending upload");
			const staged = { ...part, status: "ready" as const, uploaded: upload() };
			cancelDraftImage(staged, "session", { id: "shared", parts: [staged] });
			expect(fetch).not.toHaveBeenCalled();
			if (ready) await part.request;
			cancelDraftImage(ready ? staged : part, "session");
			await part.request;
			expect(fetch).toHaveBeenCalledWith("/sessions/session/input-images/token-image", expect.objectContaining({ method: "DELETE" }));
		} finally { fetch.mockRestore(); }
	});

	it("uses native clipboard image items once even when files exposes the same images", () => {
		const one = file("one.png"),
			two = file("two.png");
		const clipboard = {
			items: [
				{ kind: "string", type: "text/html", getAsFile: () => null },
				...[one, two].map((image) => ({
					kind: "file",
					type: image.type,
					getAsFile: () => image,
				})),
			],
			files: [one, two],
		} as unknown as DataTransfer;
		expect(clipboardImages(clipboard)).toEqual([one, two]);
		expect(
			clipboardImages({ ...clipboard, files: [] } as unknown as DataTransfer),
		).toEqual([one, two]);
	});
	it("falls back to clipboard files and leaves ordinary text paste to the textarea", () => {
		const image = file();
		expect(
			clipboardImages({ items: [], files: [image] } as unknown as DataTransfer),
		).toEqual([image]);
		expect(
			clipboardImages({
				items: [],
				files: [file("note.txt", "text/plain")],
			} as unknown as DataTransfer),
		).toEqual([]);
	});
	it("extracts dragged files from both files and items and normalizes dropped images", () => {
		const png = file("shot.png", "image/png");
		const noMimeJpg = file("photo.JPG", "");
		const pdf = file("spec.pdf", "application/pdf");
		expect(
			hasDraggedFiles({ types: ["Files"], items: [] } as unknown as DataTransfer),
		).toBe(true);
		expect(
			hasDraggedFiles({
				types: [],
				items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
			} as unknown as DataTransfer),
		).toBe(true);
		expect(
			hasDraggedFiles({ types: ["text/plain"], items: [] } as unknown as DataTransfer),
		).toBe(false);
		expect(
			droppedFiles({
				files: [],
				items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
			} as unknown as DataTransfer),
		).toEqual([png]);
		const normalized = normalizeDroppedImageFiles([png, noMimeJpg, pdf]);
		expect(normalized.rejectedCount).toBe(1);
		expect(normalized.images).toHaveLength(2);
		expect(normalized.images[0]).toBe(png);
		expect(normalized.images[1]!.name).toBe("photo.JPG");
		expect(normalized.images[1]!.type).toBe("image/jpeg");
	});
	it("routes whole-page window file drops to the active composer and resets drag state cleanly", () => {
		const listeners = new Map<string, Set<(event: unknown) => void>>();
		vi.stubGlobal("window", {
			addEventListener(type: string, fn: (event: unknown) => void) {
				let set = listeners.get(type);
				if (!set) {
					set = new Set();
					listeners.set(type, set);
				}
				set.add(fn);
			},
			removeEventListener(type: string, fn: (event: unknown) => void) {
				listeners.get(type)?.delete(fn);
			},
		});
		const received: File[][] = [];
		const unregister = pageImageDropController.register((files) =>
			received.push(files),
		);
		try {
			const png = file("page-drop.png", "image/png");
			let prevented = false;
			const dataTransfer = {
				types: ["Files"],
				files: [png],
				items: [],
				dropEffect: "",
			};
			for (const fn of listeners.get("dragenter") ?? []) {
				fn({ dataTransfer, preventDefault: () => { prevented = true; } });
			}
			expect(prevented).toBe(true);
			expect(pageImageDropController.snapshot().dragging).toBe(true);

			for (const fn of listeners.get("dragover") ?? []) {
				fn({ dataTransfer, preventDefault: () => undefined });
			}
			expect(dataTransfer.dropEffect).toBe("copy");

			// Leaving the browser window clears the overlay state.
			for (const fn of listeners.get("dragleave") ?? []) {
				fn({ relatedTarget: null });
			}
			expect(pageImageDropController.snapshot().dragging).toBe(false);

			// Dropping anywhere on the window delivers the image to the active composer.
			for (const fn of listeners.get("dragenter") ?? []) {
				fn({ dataTransfer, preventDefault: () => undefined });
			}
			let dropPrevented = false;
			for (const fn of listeners.get("drop") ?? []) {
				fn({ dataTransfer, preventDefault: () => { dropPrevented = true; } });
			}
			expect(dropPrevented).toBe(true);
			expect(pageImageDropController.snapshot().dragging).toBe(false);
			expect(received).toEqual([[png]]);
		} finally {
			unregister();
			vi.unstubAllGlobals();
		}
		expect(listeners.get("drop")?.size ?? 0).toBe(0);
	});
	it("splits active text selection and preserves T-I-T-I despite upload completion order", async () => {
		let draft = createInputDraft("A replace B");
		const first = pending("one"),
			second = pending("two");
		draft = insertDraftImages(draft, [first], {
			partId: draft.parts[0]!.id,
			start: 2,
			end: 9,
		});
		draft = insertDraftImages(draft, [second]);
		expect(inputDraftSummary(draft)).toMatchObject({
			ready: false,
			imageCount: 2,
		});
		draft = await settle(draft, second);
		draft = await settle(draft, first);
		expect(draftToConversationInput(draft).parts).toEqual([
			{ type: "text", text: "A " },
			{
				type: "image",
				artifact_id: "one",
				upload_token: "token-one",
				detail: "auto",
			},
			{ type: "text", text: " B" },
			{
				type: "image",
				artifact_id: "two",
				upload_token: "token-two",
				detail: "auto",
			},
		]);
	});
	it("supports image-only input and never serializes File or upload state", async () => {
		const part = pending();
		const draft = await settle(
			insertDraftImages(createInputDraft(), [part]),
			part,
		);
		expect(inputDraftSummary(draft)).toMatchObject({
			text: "",
			empty: false,
			ready: true,
			imageCount: 1,
		});
		expect(draftToConversationInput(draft).parts).toHaveLength(1);
		expect(JSON.stringify(draftToConversationInput(draft))).not.toMatch(
			/file|request|size_bytes|sha256|image\.png/,
		);
	});
	it("preserves whitespace, Markdown and genuine user JSON text", () => {
		const text =
			'  [Report](https://example.test)\n[1] explanation\n{placeholder}\n{"value": 1}\n';
		expect(draftToConversationInput(createInputDraft(text))).toEqual({
			parts: [{ type: "text", text }],
		});
		expect(inputDraftSummary(createInputDraft(" \n"))).toMatchObject({
			empty: true,
			ready: false,
		});
	});
	it("loads full Queue content and retains only exact original image coordinates", () => {
		const dto = edit();
		dto.input_content.parts[0] = { type: "text", text: "long ".repeat(8000) };
		const draft = inputDraftFromQueueEdit(dto);
		expect(draftToQueueEditInput(draft)).toEqual(dto.input_content);
		expect(() => draftToConversationInput(draft)).toThrow(/only.*Edit/);
		dto.images[0]!.source_item_id = "other";
		expect(() => inputDraftFromQueueEdit(dto)).toThrow(/unavailable/);
	});
	it("reorders retained and new images without changing retained source coordinates", async () => {
		let draft = inputDraftFromQueueEdit(edit());
		const part = pending("new");
		draft = await settle(insertDraftImages(draft, [part]), part);
		draft = moveDraftImage(draft, part.id, -1);
		const parts = draftToQueueEditInput(draft).parts;
		expect(parts.map((p) => p.type)).toEqual([
			"text",
			"retained_image",
			"image",
			"text",
		]);
		expect(parts[1]).toEqual(edit().input_content.parts[1]);
		draft = removeDraftImage(draft, part.id);
		expect(draftToQueueEditInput(draft)).toEqual(edit().input_content);
	});
	it("keeps one upload promise across remount state and preserves intervening edits", async () => {
		const loader = vi.fn(async () => upload());
		const part = pending("image", loader);
		let draft = insertDraftImages(createInputDraft("before"), [part]);
		const text = draft.parts.at(-1)!;
		draft = updateDraftText(draft, text.id, "typed while uploading");
		draft = await settle(draft, part);
		expect(loader).toHaveBeenCalledTimes(1);
		expect(draftToConversationInput(draft).parts.at(-1)).toEqual({
			type: "text",
			text: "typed while uploading",
		});
	});
	it("does not accumulate empty text fields when images are moved or removed repeatedly", async () => {
		const first = pending("first"),
			second = pending("second");
		let draft = insertDraftImages(createInputDraft(), [first, second]);
		draft = await settle(await settle(draft, first), second);
		for (let n = 0; n < 10; n += 1) {
			draft = moveDraftImage(draft, first.id, 1);
			draft = moveDraftImage(draft, first.id, -1);
		}
		expect(draft.parts.filter((part) => part.type === "text")).toHaveLength(3);
		draft = removeDraftImage(removeDraftImage(draft, first.id), second.id);
		expect(draft.parts).toHaveLength(1);
		expect(inputDraftSummary(draft).empty).toBe(true);
	});
	it("does not resurrect removed images or overwrite a newer explicit upload retry", async () => {
		const first = pending(),
			retry = pending("image", async () => upload("retry"));
		let draft = insertDraftImages(createInputDraft("keep"), [first]);
		const removed = await settle(removeDraftImage(draft, first.id), first);
		expect(inputDraftSummary(removed).imageCount).toBe(0);
		draft = {
			...draft,
			parts: draft.parts.map((p) => (p.id === first.id ? retry : p)),
		};
		draft = await settle(draft, first);
		expect(inputDraftSummary(draft).ready).toBe(false);
		draft = await settle(draft, retry);
		expect(draftToConversationInput(draft).parts[1]).toMatchObject({
			artifact_id: "retry",
		});
	});
	it("blocks failed and expired uploads with no automatic upload or raw failure dump", async () => {
		const failure = pending("failure", async () => {
			throw new Error('{"private":"internal"}');
		});
		const failed = await settle(
			insertDraftImages(createInputDraft(), [failure]),
			failure,
		);
		expect(inputDraftSummary(failed)).toMatchObject({
			ready: false,
			error: "Image upload failed. Retry or select the image again.",
		});
		expect(() => draftToQueueEditInput(failed)).toThrow(/upload failed/);
		const expired = pending("expired", async () => ({
			...upload(),
			expires_at: "2000-01-01T00:00:00Z",
		}));
		const draft = await settle(
			insertDraftImages(createInputDraft(), [expired]),
			expired,
		);
		expect(inputDraftSummary(draft).error).toMatch(/expired/);
		expect(() => draftToConversationInput(draft)).toThrow(/expired/);
	});
	it("checks MIME, byte, image count, UTF-8 text and part limits before submission", async () => {
		const loader = vi.fn(async () => upload());
		expect(
			beginDraftImageUpload(file("bad.gif", "image/gif"), loader),
		).toMatchObject({ status: "error" });
		const large = new File(
			[new Uint8Array(20 * 1024 * 1024 + 1)],
			"large.png",
			{ type: "image/png" },
		);
		expect(beginDraftImageUpload(large, loader)).toMatchObject({
			status: "error",
		});
		expect(loader).not.toHaveBeenCalled();
		const parts = Array.from({ length: 6 }, (_, i) => pending(String(i)));
		let draft = insertDraftImages(createInputDraft(), parts);
		for (const part of parts) draft = await settle(draft, part);
		expect(() => draftToConversationInput(draft)).toThrow(/five/);
		expect(() =>
			draftToConversationInput(createInputDraft("あ".repeat(90000))),
		).toThrow(/256 KiB/);
		draft = createInputDraft();
		draft.parts = Array.from({ length: 129 }, (_, i) => ({
			type: "text",
			id: String(i),
			text: "x",
		}));
		expect(() => draftToConversationInput(draft)).toThrow(/too many/);
	});
});

describe("ordered input presentation and precise read acknowledgment", () => {
	const parts = [
		{ type: "text" as const, text: "before {placeholder}" },
		{
			type: "image" as const,
			artifact_id: "image",
			content_url: "/sessions/s/artifacts/image/content",
			mime: "image/png" as const,
			width: 2048,
			height: 1024,
			detail: "auto" as const,
		},
		{ type: "text" as const, text: "after" },
	];
	function item(
		overrides: Partial<ConversationItemDTO> = {},
	): ConversationItemDTO {
		return {
			item_id: "input",
			conversation_id: "conversation",
			item_ordinal: 1,
			item_kind: "user_input",
			body: {
				kind: "text",
				parts,
				text: "DO NOT DUPLICATE PROJECTION",
				truncated: false,
				omitted_chars: 0,
				max_chars: 9999,
			},
			artifact_refs: [{ role: "input", ordinal: 1, artifact_id: "image" }],
			created_at: "2026-09-12T00:00:00Z",
			...overrides,
		};
	}
	it("renders authoritative ordered parts with lazy images and a Files link", () => {
		const html = renderToStaticMarkup(
			createElement(OrderedInputContent, { parts, compact: true }),
		);
		expect(html.indexOf("before")).toBeLessThan(html.indexOf("<img"));
		expect(html.indexOf("<img")).toBeLessThan(html.indexOf(">after<"));
		expect(html).toContain('loading="lazy"');
		expect(html).toContain('src="/sessions/s/artifacts/image/content"');
		expect(html).toContain('href="/ui?files=1&amp;session=s&amp;attachment=image"');
		expect(html).toContain("{placeholder}");
	});
	it.each(["input", "attachment"])(
		"never duplicates projected text, envelope or an inline image with role %s",
		(role) => {
			const html = renderToStaticMarkup(
				createElement(ConversationItemRow, {
					item: item({
						artifact_refs: [{ role, ordinal: 1, artifact_id: "image" }],
					}),
					turn: {} as ConversationTurnSummaryDTO,
				}),
			);
			expect(html).toContain("before {placeholder}");
			expect(html).not.toContain("DO NOT DUPLICATE");
			expect(html).not.toContain('aria-label="Attachments"');
			expect(html).not.toContain("artifact_id");
		},
	);
	it("keeps other attachments alongside an inline image", () => {
		const html = renderToStaticMarkup(
			createElement(ConversationItemRow, {
				item: item({
					artifact_refs: [
						{ role: "attachment", ordinal: 1, artifact_id: "image" },
						{ role: "attachment", ordinal: 2, artifact_id: "document" },
						{ role: "input", ordinal: 3, artifact_id: "other-input" },
					],
				}),
				turn: {} as ConversationTurnSummaryDTO,
			}),
		);
		expect(html).toContain('aria-label="Attachments"');
		expect(html).not.toContain("attachment: image");
		expect(html).toContain("attachment: document");
		expect(html).toContain("input: other-input");
	});
	it("keeps an image attachment when it has no inline part", () => {
		const html = renderToStaticMarkup(
			createElement(ConversationItemRow, {
				item: item({
					body: {
						kind: "text",
						text: "Text only",
						truncated: false,
						omitted_chars: 0,
						max_chars: 20,
					},
					artifact_refs: [
						{ role: "attachment", ordinal: 1, artifact_id: "image" },
					],
				}),
				turn: {} as ConversationTurnSummaryDTO,
			}),
		);
		expect(html).toContain("attachment: image");
		expect(html).not.toContain("<img");
	});
	it("acknowledges only exact client/Command/Item in applied_inputs, never identical text", () => {
		const first = createOptimisticConversationInput("identical"),
			second = createOptimisticConversationInput("identical");
		const applied = item({ accepted_client_command_id: first.clientCommandId });
		const page = {
			recent_turns: [{ items: [], applied_inputs: [applied] }],
			queued_inputs: [],
		} as unknown as ConversationPageDTO;
		expect(optimisticConversationInputAcknowledged(first, page)).toBe(true);
		expect(optimisticConversationInputAcknowledged(second, page)).toBe(false);
		expect(
			optimisticConversationInputAcknowledged(
				{ ...second, acceptedItemId: "input" },
				page,
			),
		).toBe(true);
		applied.accepted_client_command_id = undefined;
		applied.accepted_command_id = "command";
		expect(
			optimisticConversationInputAcknowledged(
				{ ...second, acceptedCommandId: "command" },
				page,
			),
		).toBe(true);
	});
	it("is a leaf without a form/submit control and keeps full retained text editable", () => {
		const html = renderToStaticMarkup(
			createElement(OrderedInputEditor, {
				value: inputDraftFromQueueEdit(edit()),
				placeholder: "Message",
				onChange: () => {},
				onSubmit: () => {},
				uploadImage: async () => upload(),
			}),
		);
		expect(html).not.toContain("<form");
		expect(html).not.toContain('type="submit"');
		expect(html).toContain("before\n");
		expect(html).toContain("Queued image");
		expect(html).toContain("Remove image");
		expect(html).not.toContain("Move image earlier");
		expect(html).not.toContain("Move image later");
		expect(html).not.toContain("source_item_id");
	});
	it("merges surrounding text slots and places the cursor at the join when removing an image", async () => {
		let draft = createInputDraft("See the button");
		const img = pending("one");
		draft = insertDraftImages(draft, [img], {
			partId: draft.parts[0]!.id,
			start: 4,
			end: 4,
		});
		expect(draft.parts.map((p) => p.type)).toEqual(["text", "image", "text"]);
		const removed = removeDraftImageWithCursor(draft, img.id);
		expect(removed.draft.parts).toHaveLength(1);
		expect(removed.draft.parts[0]).toMatchObject({
			type: "text",
			text: "See the button",
		});
		expect(removed.focus).toEqual({
			partId: removed.draft.parts[0]!.id,
			offset: 4,
		});
		await settle(draft, img);
	});
	it("shows upload progress and useful failure without exposing credentials", async () => {
		const part = pending();
		const draft = insertDraftImages(createInputDraft(), [part]);
		const props = {
			value: draft,
			placeholder: "Message",
			onChange: () => {},
			onSubmit: () => {},
			uploadImage: async () => upload(),
			disabled: true,
		};
		let html = renderToStaticMarkup(createElement(OrderedInputEditor, props));
		expect(html).toContain('aria-label="Uploading image"');
		expect(html).toContain('disabled=""');
		expect(html).not.toContain("upload_token");
		const failed = beginDraftImageUpload(
			file("bad.gif", "image/gif"),
			props.uploadImage,
		);
		html = renderToStaticMarkup(
			createElement(OrderedInputEditor, {
				...props,
				value: insertDraftImages(createInputDraft(), [failed]),
			}),
		);
		expect(html).toContain("Choose a PNG, JPEG or WebP");
		expect(html).toContain("Retry upload");
		await settle(draft, part);
	});
});

 describe("reopen report attachments", () => {
 it("keeps ordinary note text before and after one structured report and replaces rather than duplicates it", () => {
  let draft = attachDraftReport(createInputDraft("  Before🙂\n"), { report_ids: [42], title: "Reopen report", openCount: 2, preview: "Server preview" });
  const tail = draft.parts.at(-1)!;
  draft = updateDraftText(draft, tail.id, "\nAfter  ");
  expect(draftToConversationInput(draft)).toEqual({ parts: [{ type: "text", text: "  Before🙂\n" }, { type: "restart_report", report_ids: [42], analysis_only: false }, { type: "text", text: "\nAfter  " }] });
  draft = attachDraftReport(draft, { report_ids: [43], title: "Reopen report", openCount: 1, preview: "Latest preview", analysis_only: true });
  expect(draft.parts.filter(part => part.type === "restart_report")).toHaveLength(1);
  expect(draftToConversationInput(draft).parts.find(part => part.type === "restart_report")).toEqual({ type: "restart_report", report_ids: [43], analysis_only: true });
  expect(inputDraftSummary(removeDraftReport(draft)).text).toContain("After");
  expect(() => draftToQueueEditInput(draft)).toThrow("A sent report cannot be edited");
 });
 it("permits a report without a note and renders the frozen accepted snapshot as a collapsed card", () => {
  const draft = attachDraftReport(createInputDraft(), { report_ids: [42], title: "Reopen report", openCount: 1, preview: "Preview only" });
  expect(inputDraftSummary(draft)).toMatchObject({ empty: false, ready: true });
  const html = renderToStaticMarkup(<OrderedInputContent parts={[{ type: "text", text: "Before" }, { type: "restart_report", report_ids: [42], analysis_only: true, text: "Frozen server report", snapshot_event_seq: 44, execution_epoch_id: "epoch", omitted_count: 0, members: [] }, { type: "text", text: "After" }]} />);
  expect(html).toContain("Analyze only"); expect(html).toContain("Report frozen when this message was accepted.");
  expect(html.indexOf("Before")).toBeLessThan(html.indexOf("Frozen server report")); expect(html.indexOf("Frozen server report")).toBeLessThan(html.indexOf("After"));
  expect(html).not.toContain("Preview only"); expect(html).not.toContain("<details open");
 });
});
