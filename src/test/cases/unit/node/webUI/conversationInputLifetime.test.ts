import { afterEach, describe, expect, it, vi } from "vitest";
import { commandResultDTOSchema } from "../../../../../core";
import type { QueueEditDTO } from "../../../../../server";
import { loadQueueEditorDraft } from "../../../../../webUI/conversations/input/conversationQueuePanel";
import {
	executeInputAction,
	type InputActionState,
} from "../../../../../webUI/conversations/input/conversationInputAction";
import { inputStateKey } from "../../../../../webUI/conversations/input/conversationInputProvider";
import { ConversationInputStore } from "../../../../../webUI/conversations/input/conversationInputStore";
import { observeInputUploads } from "../../../../../webUI/conversations/input/useInputDraft";
import { submitPreparedConversationCommand } from "../../../../../webUI/conversations/input/conversationInputTransport";
import { prepareOrderedSend } from "../../../../../webUI/conversations/input/conversationMessageCommand";
import { type InputImageUploadDTO } from "../../../../../webUI/conversations/input/conversationInputImageClient";
import {
	beginDraftImageUpload,
	createInputDraft,
	draftToConversationInput,
	inputDraftSummary,
	insertDraftImages,
	updateDraftText,
} from "../../../../../webUI/conversations/input/orderedInputDraft";

const ctx = {
	sessionId: "session",
	clientCommandId: "client_stable",
	requestedBy: { actor_id: "captain", conversation_id: "captain_conversation" },
};
const ack = commandResultDTOSchema.parse({
	status: "accepted",
	command_id: "accepted_command",
	command_type: "captain.send_message",
});
const image: InputImageUploadDTO = {
	status: "staged",
	session_id: "session",
	artifact_id: "image",
	upload_token: "same_token",
	mime: "image/png",
	sha256: "a".repeat(64),
	size_bytes: 4,
	width: 2,
	height: 2,
	expires_at: "2099-01-01T00:00:00Z",
};
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
function required<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("Expected fixture value");
	return value;
}
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("page-owned conversation input lifetime", () => {
	it("an old queue read cannot replace the later selected input or newer edits", async () => {
		const source = (id: string): QueueEditDTO => ({ status: "ok", kind: "queue_edit", session_id: "session", queue_scope: "conversation:root", snapshot_event_seq: 2, command_id: id, input_item_id: `item_${id}`, queue_seq: 1, effective_position: 1, input_content: { parts: [{ type: "text", text: id }] }, images: [] });
		const store = new ConversationInputStore();
		const cell = store.cell<{ source: QueueEditDTO; draft: ReturnType<typeof createInputDraft> } | undefined>("editor", () => undefined);
		const generation = store.cell("read", () => 0);
		const old = deferred<QueueEditDTO>(), recent = deferred<QueueEditDTO>();
		const first = loadQueueEditorDraft(cell, generation, () => old.promise);
		const second = loadQueueEditorDraft(cell, generation, () => recent.promise);
		old.resolve(source("old"));
		await first;
		expect(cell.get().value).toBeUndefined();
		recent.resolve(source("recent"));
		await second;
		expect(cell.get().value?.source.command_id).toBe("recent");
		const late = deferred<QueueEditDTO>();
		const third = loadQueueEditorDraft(cell, generation, () => late.promise);
		const edited = { ...required(cell.get().value), draft: createInputDraft("new user edit") };
		cell.set(edited);
		late.resolve(source("replacement"));
		await third;
		expect(cell.get().value).toBe(edited);
	});

	it("retains ordered text, original File and one upload while the editor is absent", async () => {
		const store = new ConversationInputStore();
		const key = inputStateKey(
			"session",
			"composer",
			"captain",
			"captain_conversation",
		);
		const cell = store.cell(key, () => createInputDraft("before after"));
		observeInputUploads(
			cell,
			(value) => value,
			(ignoredValue, draft) => draft,
		);
		const uploaded = deferred<InputImageUploadDTO>();
		const upload = vi.fn(() => uploaded.promise);
		const file = new File(["data"], "image.png", { type: "image/png" });
		const part = beginDraftImageUpload(file, upload, "picture");
		cell.set(
			insertDraftImages(cell.get().value, [part], {
				partId: required(cell.get().value.parts[0]).id,
				start: 7,
				end: 7,
			}),
		);
		const revision = cell.get().revision;
		const other = store.cell(
			inputStateKey("other", "composer", "captain", "captain_conversation"),
			createInputDraft,
		);
		expect(inputDraftSummary(other.get().value).empty).toBe(true);
		uploaded.resolve(image);
		if (part.source === "upload" && part.status === "uploading")
			await part.request;
		await Promise.resolve();
		const returned = store.cell(key, createInputDraft);
		expect(returned).toBe(cell);
		expect(returned.get().revision).toBe(revision);
		expect(returned.get().value.parts[1]).toMatchObject({
			source: "upload",
			status: "ready",
			file,
		});
		expect(draftToConversationInput(returned.get().value).parts).toEqual([
			{ type: "text", text: "before " },
			{
				type: "image",
				artifact_id: "image",
				upload_token: "same_token",
				detail: "auto",
			},
			{ type: "text", text: "after" },
		]);
		expect(upload).toHaveBeenCalledTimes(1);
	});

	it("late upload completion cannot restore a discarded draft", async () => {
		const store = new ConversationInputStore();
		const cell = store.cell("draft", createInputDraft);
		observeInputUploads(
			cell,
			(value) => value,
			(ignoredValue, draft) => draft,
		);
		const uploaded = deferred<InputImageUploadDTO>();
		const part = beginDraftImageUpload(
			new File(["data"], "image.png", { type: "image/png" }),
			() => uploaded.promise,
			"picture",
		);
		cell.set(insertDraftImages(cell.get().value, [part]));
		const replacement = createInputDraft("new text");
		cell.set(replacement);
		uploaded.resolve(image);
		if (part.source === "upload" && part.status === "uploading")
			await part.request;
		await Promise.resolve();
		expect(cell.get().value).toBe(replacement);
	});

	it("an old accepted submission cannot clear newer text even when draft ID is unchanged", async () => {
		vi.useFakeTimers();
		const store = new ConversationInputStore();
		const draft = store.cell("draft", () => createInputDraft("submitted"));
		const state = store.cell<InputActionState>("action", () => ({
			busy: false,
		}));
		const submitted = draft.get();
		const command = prepareOrderedSend(ctx, {
			target: { kind: "captain", conversationId: "captain_conversation" },
			inputContent: draftToConversationInput(submitted.value),
		});
		const receipt = deferred<typeof ack>();
		const submit = vi.fn(() => receipt.promise);
		const job = {
			command,
			onAccepted: () => {
				draft.clearIfRevision(submitted.revision, createInputDraft());
			},
		};
		const active = executeInputAction(state, job, submit);
		await executeInputAction(
			store.cell<InputActionState>("action", () => ({ busy: false })),
			job,
			submit,
		);
		expect(submit).toHaveBeenCalledTimes(1);
		draft.set(
			updateDraftText(
				draft.get().value,
				required(draft.get().value.parts[0]).id,
				"newer text",
			),
		);
		expect(draft.get().value.id).toBe(submitted.value.id);
		receipt.resolve(ack);
		await active;
		expect(inputDraftSummary(draft.get().value).text).toBe("newer text");
		expect(state.get().value.pending).toBeUndefined();
		vi.runAllTimers();
		expect(state.get().value.feedback).toBeUndefined();
	});

	it("unknown receipt keeps the identical prepared command and wire across returning to the editor", async () => {
		vi.useFakeTimers();
		const store = new ConversationInputStore();
		const state = store.cell<InputActionState>("send", () => ({ busy: false }));
		const command = prepareOrderedSend(ctx, {
			target: { kind: "captain", conversationId: "captain_conversation" },
			inputContent: {
				parts: [
					{ type: "text", text: "keep me" },
					{
						type: "image",
						artifact_id: image.artifact_id,
						upload_token: image.upload_token,
					},
				],
			},
		});
		const fetch = vi
			.fn()
			.mockRejectedValueOnce(new TypeError("network down"))
			.mockResolvedValueOnce(new Response(JSON.stringify(ack)));
		vi.stubGlobal("fetch", fetch);
		const accepted = vi.fn();
		await executeInputAction(
			state,
			{ command, onAccepted: accepted },
			submitPreparedConversationCommand,
		);
		expect(accepted).not.toHaveBeenCalled();
		const returned = store.cell<InputActionState>("send", () => ({
			busy: false,
		}));
		expect(returned.get().value.pending?.command).toBe(command);
		expect(returned.get().value.feedback?.retry).toBe(true);
		await executeInputAction(
			returned,
			required(returned.get().value.pending),
			submitPreparedConversationCommand,
		);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(required(fetch.mock.calls[1])[0]).toBe(required(fetch.mock.calls[0])[0]);
		expect(required(fetch.mock.calls[1])[1].body).toBe(required(fetch.mock.calls[0])[1].body);
		expect(accepted).toHaveBeenCalledTimes(1);
		vi.runAllTimers();
	});
});
