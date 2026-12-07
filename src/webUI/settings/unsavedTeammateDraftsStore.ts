import { useSyncExternalStore } from "react";
import type { TeammateEditorDraft } from "./teammateDraft";

/** Unsaved Teammate edits by scope and Teammate, kept for this page session (B7). */
export const unsavedTeammateDrafts = new Map<string, TeammateEditorDraft>();

/** The list re-reads its "Unsaved" marks whenever a draft starts or ends. */
let unsavedDraftsVersion = 0;

const unsavedDraftListeners = new Set<() => void>();

export function setUnsavedTeammateDraft(key: string, draft: TeammateEditorDraft | undefined) {
	const had = unsavedTeammateDrafts.has(key);
	if (draft) unsavedTeammateDrafts.set(key, draft);
	else unsavedTeammateDrafts.delete(key);
	if (had === Boolean(draft)) return;
	unsavedDraftsVersion += 1;
	for (const listener of unsavedDraftListeners) listener();
}

export function useUnsavedDraftsVersion(): number {
	return useSyncExternalStore(
		(listener) => { unsavedDraftListeners.add(listener); return () => { unsavedDraftListeners.delete(listener); }; },
		() => unsavedDraftsVersion,
		() => unsavedDraftsVersion,
	);
}

/** Whether a Teammate has unsaved edits, for the list's "unsaved" mark. */
export function hasUnsavedTeammateDraft(sessionId: string | undefined, teammateId: string): boolean {
	return unsavedTeammateDrafts.has(`${sessionId ?? "workspace"}:${teammateId}`);
}
