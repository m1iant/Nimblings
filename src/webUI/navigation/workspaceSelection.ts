import { randomUuid } from "../data/randomUuid";
type WorkspaceConversationSelection =
	| { kind: "draft"; sessionId: string }
	| { kind: "session"; sessionId: string };

export type WorkspaceSelection =
	| WorkspaceConversationSelection
	| { kind: "starting" }
	| {
			kind: "history";
			returnTo?: WorkspaceConversationSelection | { kind: "starting" };
	  };

/** One unfinished draft remains reachable while history or a published Session is selected. */
export type WorkspaceNavigation = {
	selection: WorkspaceSelection;
	draftSessionId?: string;
};

export function selectWorkspaceNavigation(
	current: WorkspaceNavigation,
	selection: WorkspaceSelection,
): WorkspaceNavigation {
	if (selection === current.selection) return current;
	return {
		selection,
		draftSessionId:
			selection.kind === "draft" ? selection.sessionId : current.draftSessionId,
	};
}

export function openWorkspaceDraft(
	current: WorkspaceNavigation,
	publishedSessionIds: readonly string[],
): WorkspaceNavigation {
	const sessionId =
		current.draftSessionId &&
		!publishedSessionIds.includes(current.draftSessionId)
			? current.draftSessionId
			: reserveDraftSessionId();
	return selectWorkspaceNavigation(current, { kind: "draft", sessionId });
}

export function reconcileWorkspacePublication(
	current: WorkspaceNavigation,
	publishedSessionIds: readonly string[],
): WorkspaceNavigation {
	const selection = promoteAcceptedWorkspaceDraft(
		current.selection,
		publishedSessionIds,
	);
	const draftSessionId =
		current.draftSessionId &&
		publishedSessionIds.includes(current.draftSessionId)
			? undefined
			: current.draftSessionId;
	return selection === current.selection &&
		draftSessionId === current.draftSessionId
		? current
		: { selection, draftSessionId };
}

/** A browser coordinate only; reserving it does not create or publish a Session. */
export function reserveDraftSessionId(): string {
	return `session_${randomUuid().replaceAll("-", "")}`;
}

export function completeWorkspaceBootstrap(
	selection: WorkspaceSelection,
	initialDraftSessionId?: string,
): WorkspaceSelection {
	if (selection.kind !== "starting") return selection;
	if (initialDraftSessionId) {
		return { kind: "draft", sessionId: initialDraftSessionId };
	}
	return { kind: "history" };
}

export function promoteAcceptedWorkspaceDraft(
	selection: WorkspaceSelection,
	acceptedSessionIds: readonly string[],
): WorkspaceSelection {
	if (
		selection.kind === "draft" &&
		acceptedSessionIds.includes(selection.sessionId)
	)
		return { kind: "session", sessionId: selection.sessionId };
	// History remains in front; Back can reopen the now-published original draft.
	if (
		selection.kind === "history" &&
		selection.returnTo?.kind === "draft" &&
		acceptedSessionIds.includes(selection.returnTo.sessionId)
	)
		return {
			...selection,
			returnTo: { kind: "session", sessionId: selection.returnTo.sessionId },
		};
	return selection;
}

export function selectedPublishedSessionId(
	selection: WorkspaceSelection,
): string | null {
	return selection.kind === "session" ? selection.sessionId : null;
}
