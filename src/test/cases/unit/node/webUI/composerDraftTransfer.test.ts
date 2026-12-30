import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationInputStore } from "../../../../../webUI/conversations/input/conversationInputStore";
import {
	composerDraftStorageKey,
	readStoredComposerDraft,
	textDraftStorageKey,
	writeStoredComposerDraft,
} from "../../../../../webUI/conversations/input/draftStorage";
import {
	clearComposerDraft,
	restorePreservedDraft,
	transferComposerDraft,
} from "../../../../../webUI/conversations/input/composerDraftTransfer";
import {
	createInputDraft,
	inputDraftSummary,
} from "../../../../../webUI/conversations/input/orderedInputDraft";

function memoryStorage(): Storage {
	const data = new Map<string, string>();
	return {
		get length() {
			return data.size;
		},
		clear: () => data.clear(),
		getItem: (key: string) => data.get(key) ?? null,
		key: (index: number) => Array.from(data.keys())[index] ?? null,
		removeItem: (key: string) => {
			data.delete(key);
		},
		setItem: (key: string, value: string) => {
			data.set(key, value);
		},
	};
}

describe("composerDraftTransfer", () => {
	beforeEach(() => {
		vi.stubGlobal("sessionStorage", memoryStorage());
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("moves source draft to an empty target and clears source + legacy key", () => {
		const store = new ConversationInputStore();
		const source = {
			sessionId: "sess_1",
			scope: "sess_1:ainode:conv_1:run_1",
			legacyTextKey: "nimblings:nodeReplyText:sess_1:ainode:conv_1:run_1",
		};
		const target = {
			sessionId: "sess_1",
			scope: "sess_1:agent:conv_1",
			legacyTextKey: textDraftStorageKey("sess_1:agent:conv_1"),
		};
		sessionStorage.setItem(source.legacyTextKey, "Finish this step");

		const result = transferComposerDraft({ store, source, target });
		expect(result).toEqual({ kind: "moved" });
		expect(inputDraftSummary(store.cell(target.scope, createInputDraft).get().value).text).toBe("Finish this step");
		expect(inputDraftSummary(store.cell(source.scope, createInputDraft).get().value).empty).toBe(true);
		expect(sessionStorage.getItem(source.legacyTextKey)).toBeNull();
		expect(inputDraftSummary(readStoredComposerDraft(target.scope, { sessionId: "sess_1" })).text).toBe("Finish this step");
	});

	it("preserves both drafts when target already has content in memory or only in sessionStorage", () => {
		const store = new ConversationInputStore();
		const source = { sessionId: "sess_1", scope: "sess_1:ainode:conv_1:run_1" };
		const target = { sessionId: "sess_1", scope: "sess_1:agent:conv_1" };
		store.cell(source.scope, createInputDraft).set(createInputDraft("Graph note B"));
		// Target exists only in sessionStorage, not yet materialized in the store.
		writeStoredComposerDraft(target.scope, createInputDraft("Chat draft A"));

		const result = transferComposerDraft({ store, source, target });
		expect(result.kind).toBe("preserved");
		if (result.kind === "preserved") {
			expect(result.reason).toBe("target_nonempty");
			expect(inputDraftSummary(result.draft).text).toBe("Graph note B");
		}
		expect(inputDraftSummary(store.cell(target.scope, createInputDraft).get().value).text).toBe("Chat draft A");
		expect(inputDraftSummary(store.cell(source.scope, createInputDraft).get().value).text).toBe("Graph note B");

		// Explicit restore swaps when target is non-empty so neither draft is lost.
		expect(restorePreservedDraft({ store, source, target })).toEqual({ restored: true, swapped: true });
		expect(inputDraftSummary(store.cell(target.scope, createInputDraft).get().value).text).toBe("Graph note B");
		expect(inputDraftSummary(store.cell(source.scope, createInputDraft).get().value).text).toBe("Chat draft A");

		// Restoring onto an empty target clears source cleanly.
		store.cell(target.scope, createInputDraft).set(createInputDraft());
		expect(restorePreservedDraft({ store, source, target })).toEqual({ restored: true, swapped: false });
		expect(inputDraftSummary(store.cell(target.scope, createInputDraft).get().value).text).toBe("Chat draft A");
		expect(inputDraftSummary(store.cell(source.scope, createInputDraft).get().value).empty).toBe(true);
	});

	it("refuses same-scope restore and keeps source when storage write fails on restore", () => {
		const store = new ConversationInputStore();
		const source = { sessionId: "sess_1", scope: "sess_1:same" };
		store.cell(source.scope, createInputDraft).set(createInputDraft("Keep intact"));
		expect(restorePreservedDraft({ store, source, target: source })).toEqual({ restored: false, swapped: false });
		expect(inputDraftSummary(store.cell(source.scope, createInputDraft).get().value).text).toBe("Keep intact");

		const failing = memoryStorage();
		failing.setItem = () => {
			throw new Error("QuotaExceededError");
		};
		vi.stubGlobal("sessionStorage", failing);
		const target = { sessionId: "sess_1", scope: "sess_1:other" };
		expect(restorePreservedDraft({ store, source, target })).toEqual({ restored: false, swapped: false });
		expect(inputDraftSummary(store.cell(source.scope, createInputDraft).get().value).text).toBe("Keep intact");
	});

	it("keeps legacy key intact when sessionStorage rejects writes", () => {
		const throwingStorage = memoryStorage();
		throwingStorage.setItem("legacy_key", "Keep me");
		throwingStorage.setItem = () => {
			throw new Error("QuotaExceededError");
		};
		vi.stubGlobal("sessionStorage", throwingStorage);

		const ok = writeStoredComposerDraft("scope_1", createInputDraft("Keep me"), {
			legacyTextKey: "legacy_key",
		});
		expect(ok).toBe(false);
		expect(throwingStorage.getItem("legacy_key")).toBe("Keep me");
		expect(throwingStorage.getItem(composerDraftStorageKey("scope_1"))).toBeNull();
	});

	it("refuses cross-session transfers and clears explicitly on discard", () => {
		const store = new ConversationInputStore();
		const source = { sessionId: "sess_1", scope: "sess_1:ainode:conv_1:run_1" };
		const target = { sessionId: "sess_2", scope: "sess_2:agent:conv_1" };
		store.cell(source.scope, createInputDraft).set(createInputDraft("Private draft"));

		expect(transferComposerDraft({ store, source, target })).toEqual({ kind: "empty" });
		expect(inputDraftSummary(store.cell(source.scope, createInputDraft).get().value).text).toBe("Private draft");

		clearComposerDraft(store, source);
		expect(inputDraftSummary(store.cell(source.scope, createInputDraft).get().value).empty).toBe(true);
	});
});
