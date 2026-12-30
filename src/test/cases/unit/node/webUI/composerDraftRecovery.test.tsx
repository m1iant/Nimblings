import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeStoredComposerDraft } from "../../../../../webUI/conversations/input/draftStorage";
import { createInputDraft, createInputDraftFromParts } from "../../../../../webUI/conversations/input/orderedInputDraft";
import { inputStateKey } from "../../../../../webUI/conversations/input/conversationInputProvider";
import {
	findOrphanNodeDraftSources,
} from "../../../../../webUI/conversations/input/composerDraftTransfer";
import {
	isPageDropTargetVisible,
} from "../../../../../webUI/conversations/input/orderedInputEditor";
import {
	canAttachReportInTeammateComposer,
} from "../../../../../webUI/conversations/conversationView";
import {
	isUploadTokenConsumed,
	markUploadTokensConsumed,
	deserializeComposerDraft,
	serializeComposerDraft,
} from "../../../../../webUI/conversations/input/draftStorage";
import {
	aiNodeDraftKey,
	clearAINodeDraft,
	getAINodeDraft,
	hydrateAINodeDraftsFromStorage,
	updateAINodeDraftField,
} from "../../../../../webUI/graphs/aiNodeDraftStore";
import type { InputImageUploadDTO } from "../../../../../webUI/conversations/input/conversationInputImageClient";

function createMemoryStorage(): Storage {
	const map = new Map<string, string>();
	return {
		get length() {
			return map.size;
		},
		clear: () => map.clear(),
		getItem: (key: string) => map.get(key) ?? null,
		key: (index: number) => [...map.keys()][index] ?? null,
		removeItem: (key: string) => {
			map.delete(key);
		},
		setItem: (key: string, value: string) => {
			map.set(key, value);
		},
	};
}

beforeEach(() => {
	vi.stubGlobal("sessionStorage", createMemoryStorage());
	vi.stubGlobal("localStorage", createMemoryStorage());
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("Composer draft recovery and attachment ownership", () => {
	it("recovers orphan AINode draft when room ended while conversation was unmounted", () => {
		const scope = inputStateKey("sess_1", "composer", "ainode", "conv_tm", "nr_1");
		writeStoredComposerDraft(scope, createInputDraft("UNSENT NODE REPLY"), {
			legacyTextKey: `nimblings:nodeReplyText:${scope}`,
		});

		const orphans = findOrphanNodeDraftSources("sess_1", "conv_tm", undefined);
		expect(orphans).toHaveLength(1);
		expect(orphans[0]?.scope).toBe(scope);
	});

	it("disallows report attachment while Teammate composer is targeting an active delegated turn", () => {
		expect(canAttachReportInTeammateComposer({ actorKind: "teammate", hasActiveDelegatedTurn: false })).toBe(true);
		expect(canAttachReportInTeammateComposer({ actorKind: "teammate", hasActiveDelegatedTurn: true })).toBe(false);
		expect(canAttachReportInTeammateComposer({ actorKind: "nimbling", hasActiveDelegatedTurn: false })).toBe(false);
	});

	it("hidden workspace editor is treated as not visible for global window.drop", () => {
		const hiddenEl = {
			isConnected: true,
			closest: (sel: string) => (sel === "[hidden]" ? ({} as Element) : null),
		} as unknown as HTMLElement;
		const visibleEl = {
			isConnected: true,
			closest: () => null,
		} as unknown as HTMLElement;

		expect(isPageDropTargetVisible(hiddenEl)).toBe(false);
		expect(isPageDropTargetVisible(visibleEl)).toBe(true);
		expect(isPageDropTargetVisible(null)).toBe(false);
	});

	it("duplicate tab detects upload_token already consumed in another tab", () => {
		const uploaded: InputImageUploadDTO = {
			status: "staged",
			session_id: "sess_1",
			artifact_id: "art_1",
			upload_token: "upload_tok_shared",
			mime: "image/png",
			width: 100,
			height: 100,
			sha256: "b".repeat(64),
			size_bytes: 128,
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		};
		const draft = createInputDraftFromParts([
			{ type: "text", id: "t1", text: "caption" },
			{ type: "image", id: "i1", source: "staged", status: "ready", filename: "a.png", detail: "auto", uploaded },
		]);
		const serialized = JSON.stringify(serializeComposerDraft(draft));

		// Tab A submits and consumes upload_tok_shared
		markUploadTokensConsumed(["upload_tok_shared"]);
		expect(isUploadTokenConsumed("upload_tok_shared")).toBe(true);

		// Tab B deserializing the duplicated draft must NOT restore the consumed token as ready
		const restored = deserializeComposerDraft(serialized, { sessionId: "sess_1" });
		const hasConsumedImage = restored?.parts.some(
			(p) =>
				p.type === "image" &&
				p.source !== "retained" &&
				p.status === "ready" &&
				p.uploaded.upload_token === "upload_tok_shared",
		);
		expect(hasConsumedImage).toBe(false);
	});

	it("persists AINode drafts to sessionStorage across page reload", () => {
		const key = aiNodeDraftKey("sess_1", "graph_1", "node_1");
		const remote = { snapshotId: "snap_1", prompt: "orig", teammate: "writer" };
		updateAINodeDraftField(key, remote, "prompt", "edited prompt");
		expect(getAINodeDraft(key)?.prompt.value).toBe("edited prompt");

		// Simulate reload: clear in-memory map via clearMemoryOnly or re-hydrate from sessionStorage
		const storedRaw = sessionStorage.getItem("nimblings:aiNodeDrafts:v1");
		expect(storedRaw).toBeTruthy();
		clearAINodeDraft(key, { keepStorage: true });
		expect(getAINodeDraft(key)).toBeUndefined();

		hydrateAINodeDraftsFromStorage();
		expect(getAINodeDraft(key)?.prompt.value).toBe("edited prompt");
		clearAINodeDraft(key);
	});
});
