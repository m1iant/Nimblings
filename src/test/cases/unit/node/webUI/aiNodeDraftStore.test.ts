import { afterEach, describe, expect, it } from "vitest";
import {
	abortAINodeDraftSave,
	aiNodeDraftKey,
	beginAINodeDraftSave,
	clearAINodeDraft,
	completeAINodeDraftSave,
	getAINodeDraft,
	hasAINodeDraft,
	mergeAINodeDraft,
	resolveAINodeDraftConflict,
	syncAINodeDraftWithRemote,
	updateAINodeDraftField,
} from "../../../../../webUI/graphs/aiNodeDraftStore";

const key = aiNodeDraftKey("sess_1", "graph_1", "node_ai_1");
const v1 = { snapshotId: "snap_1", prompt: "Draft v1", teammate: "writer" };

afterEach(() => {
	clearAINodeDraft(key);
});

describe("aiNodeDraftStore", () => {
	it("clears draft immediately when edited back to current revision value", () => {
		updateAINodeDraftField(key, v1, "prompt", "Draft v1 edited");
		expect(hasAINodeDraft(key)).toBe(true);

		updateAINodeDraftField(key, v1, "prompt", "Draft v1");
		expect(hasAINodeDraft(key)).toBe(false);
		expect(getAINodeDraft(key)).toBeUndefined();
	});

	it("preserves remote update on untouched field and lets user edit it back to V1 value without swallowing", () => {
		updateAINodeDraftField(key, v1, "teammate", "editor");
		const v2 = { snapshotId: "snap_2", prompt: "Draft v2 remote", teammate: "writer" };
		const mergedV2 = mergeAINodeDraft(getAINodeDraft(key), v2);
		expect(mergedV2.prompt).toMatchObject({ value: "Draft v2 remote", dirty: false, needsSubmit: false });
		expect(mergedV2.teammate).toMatchObject({ value: "editor", dirty: true, needsSubmit: true });

		// User deliberately changes Prompt back to V1's value while viewing V2.
		updateAINodeDraftField(key, v2, "prompt", "Draft v1");
		const mergedAfter = mergeAINodeDraft(getAINodeDraft(key), v2);
		expect(mergedAfter.prompt).toMatchObject({ value: "Draft v1", dirty: true, conflict: false, needsSubmit: true });
	});

	it("detects same-field conflict and Keep mine stays clean across V3 edits to other fields", () => {
		updateAINodeDraftField(key, v1, "prompt", "Local prompt");
		const v2 = { snapshotId: "snap_2", prompt: "Remote prompt V2", teammate: "writer" };
		expect(mergeAINodeDraft(getAINodeDraft(key), v2).prompt.conflict).toBe(true);

		resolveAINodeDraftConflict(key, v2, "prompt", "keep_mine");
		const v3OtherField = { snapshotId: "snap_3", prompt: "Remote prompt V2", teammate: "reviewer" };
		const mergedV3 = mergeAINodeDraft(getAINodeDraft(key), v3OtherField);
		expect(mergedV3.hasConflicts).toBe(false);
		expect(mergedV3.prompt).toMatchObject({ value: "Local prompt", needsSubmit: true });
		expect(mergedV3.teammate).toMatchObject({ value: "reviewer", needsSubmit: false });

		// If V3 changes Prompt back to V1's value, conflict is properly raised again.
		const v3Reverted = { snapshotId: "snap_4", prompt: "Draft v1", teammate: "reviewer" };
		expect(mergeAINodeDraft(getAINodeDraft(key), v3Reverted).prompt.conflict).toBe(true);
	});

	it("never resets generation or drops edits when user reverts and re-edits during an in-flight save", () => {
		updateAINodeDraftField(key, v1, "prompt", "Submitted B");
		const submittedGen = beginAINodeDraftSave(key);
		// User reverts to A, then edits to C while save B is still in flight.
		updateAINodeDraftField(key, v1, "prompt", "Draft v1");
		expect(hasAINodeDraft(key)).toBe(true);
		updateAINodeDraftField(key, v1, "prompt", "Newer C");

		const finished = completeAINodeDraftSave(key, submittedGen, {
			promptChanged: true,
			teammateChanged: false,
			prompt: "Submitted B",
			teammate: "writer",
			nextSnapshotId: "snap_2",
		});
		expect(finished).toBe(false);
		expect(hasAINodeDraft(key)).toBe(true);
		const v2 = { snapshotId: "snap_2", prompt: "Submitted B", teammate: "writer" };
		expect(mergeAINodeDraft(getAINodeDraft(key), v2).prompt).toMatchObject({
			value: "Newer C",
			dirty: true,
			conflict: false,
			needsSubmit: true,
		});
	});

	it("syncAINodeDraftWithRemote clears converged drafts so V3 never resurrects old values", () => {
		updateAINodeDraftField(key, v1, "prompt", "Converged B");
		const v2 = { snapshotId: "snap_2", prompt: "Converged B", teammate: "writer" };
		syncAINodeDraftWithRemote(key, v2);
		expect(hasAINodeDraft(key)).toBe(false);

		const v3 = { snapshotId: "snap_3", prompt: "Draft v1", teammate: "writer" };
		const mergedV3 = mergeAINodeDraft(getAINodeDraft(key), v3);
		expect(mergedV3.hasDirty).toBe(false);
		expect(mergedV3.prompt.value).toBe("Draft v1");
	});

	it("abortAINodeDraftSave restores normal dirty cleanup after a rejected save", () => {
		updateAINodeDraftField(key, v1, "prompt", "Will fail");
		beginAINodeDraftSave(key);
		abortAINodeDraftSave(key);
		updateAINodeDraftField(key, v1, "prompt", "Draft v1");
		expect(hasAINodeDraft(key)).toBe(false);
	});
});
