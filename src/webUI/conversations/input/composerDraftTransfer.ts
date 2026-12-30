import type { ConversationInputStore } from "./conversationInputStore";
import {
	readStoredComposerDraft,
	writeStoredComposerDraft,
} from "./draftStorage";
import {
	createInputDraft,
	inputDraftSummary,
	type InputDraft,
} from "./orderedInputDraft";

export type ComposerDraftAddress = {
	sessionId: string;
	scope: string;
	legacyTextKey?: string;
};

export type DraftTransferResult =
	| { kind: "empty" }
	| { kind: "same_scope" }
	| { kind: "moved" }
	| { kind: "preserved"; reason: "target_nonempty" | "changed" | "storage_failed"; draft: InputDraft };

function readCell(store: ConversationInputStore, address: ComposerDraftAddress) {
	return store.cell(address.scope, () =>
		readStoredComposerDraft(address.scope, {
			sessionId: address.sessionId,
			legacyTextKey: address.legacyTextKey,
		}),
	);
}

/**
 * Moves an unsent draft from `source` to `target` without losing either side.
 * Only clears `source` after `target` receives the draft and `source` has not changed.
 */
export function transferComposerDraft(input: {
	store: ConversationInputStore;
	source: ComposerDraftAddress;
	target: ComposerDraftAddress;
}): DraftTransferResult {
	const { store, source, target } = input;
	if (source.sessionId !== target.sessionId) return { kind: "empty" };
	if (source.scope === target.scope) return { kind: "same_scope" };

	const sourceCell = readCell(store, source);
	const sourceSnap = sourceCell.get();
	if (inputDraftSummary(sourceSnap.value).empty) return { kind: "empty" };

	const targetCell = readCell(store, target);
	const targetSnap = targetCell.get();
	if (!inputDraftSummary(targetSnap.value).empty) {
		return { kind: "preserved", reason: "target_nonempty", draft: sourceSnap.value };
	}

	const stored = writeStoredComposerDraft(target.scope, sourceSnap.value, {
		legacyTextKey: target.legacyTextKey,
	});
	targetCell.set(sourceSnap.value);
	if (!stored) {
		return { kind: "preserved", reason: "storage_failed", draft: sourceSnap.value };
	}

	const latestSource = sourceCell.get();
	if (latestSource.revision !== sourceSnap.revision || latestSource.value !== sourceSnap.value) {
		return { kind: "preserved", reason: "changed", draft: latestSource.value };
	}

	clearComposerDraft(store, source);
	return { kind: "moved" };
}

export function clearComposerDraft(
	store: ConversationInputStore,
	address: ComposerDraftAddress,
): void {
	const cleared = createInputDraft();
	readCell(store, address).set(cleared);
	writeStoredComposerDraft(address.scope, cleared, {
		legacyTextKey: address.legacyTextKey,
	});
}

export function findOrphanNodeDraftSources(
	sessionId: string,
	conversationId: string,
	activeNodeRunId?: string,
): ComposerDraftAddress[] {
	let storage: Storage | undefined;
	try {
		storage = typeof sessionStorage !== "undefined" ? sessionStorage : undefined;
	} catch {
		return [];
	}
	if (!storage) return [];
	const prefix = "nimblings:composerDraft:";
	const legacyPrefix = "nimblings:nodeReplyText:";
	const scopes = new Set<string>();
	for (let i = 0; i < storage.length; i++) {
		const key = storage.key(i);
		if (!key) continue;
		const scope = key.startsWith(prefix)
			? key.slice(prefix.length)
			: key.startsWith(legacyPrefix)
				? key.slice(legacyPrefix.length)
				: undefined;
		if (!scope) continue;
		try {
			const parsed = JSON.parse(scope) as unknown;
			if (
				Array.isArray(parsed) &&
				parsed.length === 5 &&
				parsed[0] === sessionId &&
				parsed[1] === "composer" &&
				parsed[2] === "ainode" &&
				parsed[3] === conversationId &&
				typeof parsed[4] === "string" &&
				parsed[4].length > 0 &&
				parsed[4] !== activeNodeRunId
			) {
				scopes.add(scope);
			}
		} catch {
			/* Ignore unrelated keys. */
		}
	}
	const results: ComposerDraftAddress[] = [];
	for (const scope of scopes) {
		const legacyTextKey = `${legacyPrefix}${scope}`;
		const draft = readStoredComposerDraft(scope, { sessionId, legacyTextKey });
		if (!inputDraftSummary(draft).empty) {
			results.push({ sessionId, scope, legacyTextKey });
		}
	}
	return results;
}

export function restorePreservedDraft(input: {
	store: ConversationInputStore;
	source: ComposerDraftAddress;
	target: ComposerDraftAddress;
}): { restored: boolean; swapped: boolean } {
	const { store, source, target } = input;
	if (source.sessionId !== target.sessionId || source.scope === target.scope) {
		return { restored: false, swapped: false };
	}
	const sourceCell = readCell(store, source);
	const sourceSnap = sourceCell.get();
	if (inputDraftSummary(sourceSnap.value).empty) return { restored: false, swapped: false };

	const targetCell = readCell(store, target);
	const previousTarget = targetCell.get().value;
	const targetHasContent = !inputDraftSummary(previousTarget).empty;

	if (!writeStoredComposerDraft(target.scope, sourceSnap.value, { legacyTextKey: target.legacyTextKey })) {
		return { restored: false, swapped: false };
	}
	if (targetHasContent) {
		if (!writeStoredComposerDraft(source.scope, previousTarget, { legacyTextKey: source.legacyTextKey })) {
			writeStoredComposerDraft(target.scope, previousTarget, { legacyTextKey: target.legacyTextKey });
			return { restored: false, swapped: false };
		}
		targetCell.set(sourceSnap.value);
		sourceCell.set(previousTarget);
		return { restored: true, swapped: true };
	}
	targetCell.set(sourceSnap.value);
	clearComposerDraft(store, source);
	return { restored: true, swapped: false };
}
