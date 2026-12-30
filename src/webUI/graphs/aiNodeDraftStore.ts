export type AINodeRemoteSnapshot = Readonly<{
	snapshotId: string;
	prompt: string;
	teammate: string;
}>;

export type AINodeFieldDraft = Readonly<{
	base: string;
	value: string;
}>;

export type AINodeDraftRecord = Readonly<{
	prompt: AINodeFieldDraft;
	teammate: AINodeFieldDraft;
	baseSnapshotId: string;
	generation: number;
	/** Set when the user edited during an in-flight save, even if text returned to the submitted value. */
	editedDuringSave?: boolean;
}>;

export type MergedFieldState = Readonly<{
	value: string;
	remoteValue: string;
	dirty: boolean;
	conflict: boolean;
	needsSubmit: boolean;
}>;

export type MergedAINodeDraft = Readonly<{
	prompt: MergedFieldState;
	teammate: MergedFieldState;
	rebased: boolean;
	hasDirty: boolean;
	hasConflicts: boolean;
	hasSubmitChanges: boolean;
}>;

const AI_NODE_DRAFTS_STORAGE_KEY = "nimblings:aiNodeDrafts:v1";

const drafts = new Map<string, AINodeDraftRecord>();
const draftListeners = new Map<string, Set<() => void>>();
const inFlightSaves = new Map<string, number>();
let nextGeneration = 1;
let hydratedFromStorage = false;

function aiNodeDraftStorage(): Storage | undefined {
	try {
		return typeof sessionStorage !== "undefined" ? sessionStorage : undefined;
	} catch {
		return undefined;
	}
}

function isStoredFieldDraft(value: unknown): value is AINodeFieldDraft {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	return typeof candidate.base === "string" && typeof candidate.value === "string";
}

function isStoredDraftRecord(value: unknown): value is AINodeDraftRecord {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	return (
		isStoredFieldDraft(candidate.prompt) &&
		isStoredFieldDraft(candidate.teammate) &&
		typeof candidate.generation === "number" &&
		(candidate.baseSnapshotId === undefined || typeof candidate.baseSnapshotId === "string")
	);
}

function persistAINodeDrafts(): void {
	const storage = aiNodeDraftStorage();
	if (!storage) return;
	try {
		if (!drafts.size) {
			storage.removeItem(AI_NODE_DRAFTS_STORAGE_KEY);
			return;
		}
		const payload: Record<string, AINodeDraftRecord> = {};
		for (const [key, value] of drafts.entries()) {
			payload[key] = value;
		}
		storage.setItem(AI_NODE_DRAFTS_STORAGE_KEY, JSON.stringify(payload));
	} catch {
		/* Ignore sessionStorage quota/access errors. */
	}
}

export function hydrateAINodeDraftsFromStorage(): void {
	hydratedFromStorage = true;
	const storage = aiNodeDraftStorage();
	if (!storage) return;
	try {
		const raw = storage.getItem(AI_NODE_DRAFTS_STORAGE_KEY);
		if (!raw) return;
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object") return;
		let maxGen = nextGeneration - 1;
		for (const [key, record] of Object.entries(parsed as Record<string, unknown>)) {
			if (!isStoredDraftRecord(record)) continue;
			if (!drafts.has(key)) {
				drafts.set(key, {
					prompt: { ...record.prompt },
					teammate: { ...record.teammate },
					baseSnapshotId: record.baseSnapshotId,
					generation: record.generation,
					editedDuringSave: Boolean(record.editedDuringSave),
				});
			}
			if (record.generation > maxGen) maxGen = record.generation;
		}
		nextGeneration = maxGen + 1;
	} catch {
		/* Ignore malformed sessionStorage payload. */
	}
}

function ensureHydrated(): void {
	if (!hydratedFromStorage) hydrateAINodeDraftsFromStorage();
}

function publishDraftChange(key: string): void {
	persistAINodeDrafts();
	for (const listener of draftListeners.get(key) ?? []) listener();
}

export function aiNodeDraftKey(sessionId: string, graphId: string, graphNodeId: string): string {
	return `${sessionId}\u0000${graphId}\u0000${graphNodeId}`;
}

export function subscribeAINodeDraft(key: string, listener: () => void): () => void {
	ensureHydrated();
	const listeners = draftListeners.get(key) ?? new Set<() => void>();
	listeners.add(listener);
	draftListeners.set(key, listeners);
	return () => {
		listeners.delete(listener);
		if (!listeners.size) draftListeners.delete(key);
	};
}

export function getAINodeDraft(key: string): AINodeDraftRecord | undefined {
	ensureHydrated();
	return drafts.get(key);
}

export function hasAINodeDraft(key: string): boolean {
	ensureHydrated();
	return drafts.has(key);
}

export function clearAINodeDraft(key: string, options?: { keepStorage?: boolean }): void {
	if (!drafts.delete(key)) return;
	if (options?.keepStorage) {
		for (const listener of draftListeners.get(key) ?? []) listener();
		return;
	}
	publishDraftChange(key);
}

export function beginAINodeDraftSave(key: string): number {
	inFlightSaves.set(key, (inFlightSaves.get(key) ?? 0) + 1);
	return drafts.get(key)?.generation ?? 0;
}

export function abortAINodeDraftSave(key: string): void {
	const remaining = (inFlightSaves.get(key) ?? 1) - 1;
	if (remaining <= 0) inFlightSaves.delete(key);
	else inFlightSaves.set(key, remaining);
}

function mergeField(
	field: AINodeFieldDraft | undefined,
	remoteValue: string,
): MergedFieldState {
	if (!field) {
		return { value: remoteValue, remoteValue, dirty: false, conflict: false, needsSubmit: false };
	}
	const localChanged = field.value !== field.base;
	if (!localChanged) {
		return { value: remoteValue, remoteValue, dirty: false, conflict: false, needsSubmit: false };
	}
	if (field.value === remoteValue) {
		return { value: remoteValue, remoteValue, dirty: false, conflict: false, needsSubmit: false };
	}
	const remoteChanged = remoteValue !== field.base;
	if (remoteChanged) {
		return { value: field.value, remoteValue, dirty: true, conflict: true, needsSubmit: false };
	}
	return { value: field.value, remoteValue, dirty: true, conflict: false, needsSubmit: true };
}

export function mergeAINodeDraft(
	draft: AINodeDraftRecord | undefined,
	remote: AINodeRemoteSnapshot,
): MergedAINodeDraft {
	const prompt = mergeField(draft?.prompt, remote.prompt);
	const teammate = mergeField(draft?.teammate, remote.teammate);
	const hasDirty = prompt.dirty || teammate.dirty;
	const hasConflicts = prompt.conflict || teammate.conflict;
	const hasSubmitChanges = !hasConflicts && (prompt.needsSubmit || teammate.needsSubmit);
	return {
		prompt,
		teammate,
		rebased: Boolean(draft && draft.baseSnapshotId !== remote.snapshotId),
		hasDirty,
		hasConflicts,
		hasSubmitChanges,
	};
}

function baseRecord(key: string, remote: AINodeRemoteSnapshot): AINodeDraftRecord {
	const existing = drafts.get(key);
	if (existing) return existing;
	return {
		prompt: { base: remote.prompt, value: remote.prompt },
		teammate: { base: remote.teammate, value: remote.teammate },
		baseSnapshotId: remote.snapshotId,
		generation: 0,
	};
}

function commitDraft(key: string, candidate: AINodeDraftRecord, remote: AINodeRemoteSnapshot): void {
	const saving = (inFlightSaves.get(key) ?? 0) > 0;
	if (!saving && !candidate.editedDuringSave && !mergeAINodeDraft(candidate, remote).hasDirty) {
		if (drafts.delete(key)) publishDraftChange(key);
		return;
	}
	drafts.set(key, candidate);
	publishDraftChange(key);
}

/**
 * Reconciles untouched or converged fields with a newer remote revision so a converged
 * field can never resurrect a stale value on a later V3 revision.
 */
export function syncAINodeDraftWithRemote(key: string, remote: AINodeRemoteSnapshot): void {
	const current = drafts.get(key);
	if (!current || (inFlightSaves.get(key) ?? 0) > 0 || current.editedDuringSave) return;
	const syncField = (field: AINodeFieldDraft, remoteValue: string): AINodeFieldDraft =>
		field.value === field.base || field.value === remoteValue
			? { base: remoteValue, value: remoteValue }
			: field;
	const nextPrompt = syncField(current.prompt, remote.prompt);
	const nextTeammate = syncField(current.teammate, remote.teammate);
	if (
		nextPrompt.base === current.prompt.base &&
		nextPrompt.value === current.prompt.value &&
		nextTeammate.base === current.teammate.base &&
		nextTeammate.value === current.teammate.value
	) {
		if (!mergeAINodeDraft(current, remote).hasDirty) {
			drafts.delete(key);
			publishDraftChange(key);
		}
		return;
	}
	commitDraft(
		key,
		{ ...current, prompt: nextPrompt, teammate: nextTeammate },
		remote,
	);
}

export function updateAINodeDraftField(
	key: string,
	remote: AINodeRemoteSnapshot,
	field: "prompt" | "teammate",
	nextValue: string,
): void {
	const current = baseRecord(key, remote);
	const remoteValue = remote[field];
	const currentField = current[field];
	// Untouched or converged fields rebase to the current remote value before recording a new edit.
	const effectiveBase =
		currentField.value === currentField.base || currentField.value === remoteValue
			? remoteValue
			: currentField.base;
	const updatedField: AINodeFieldDraft =
		nextValue === remoteValue
			? { base: remoteValue, value: remoteValue }
			: remoteValue !== effectiveBase
				? { base: remoteValue, value: nextValue }
				: { base: effectiveBase, value: nextValue };
	const otherField = field === "prompt" ? "teammate" : "prompt";
	const currentOther = current[otherField];
	const syncedOther: AINodeFieldDraft =
		currentOther.value === currentOther.base || currentOther.value === remote[otherField]
			? { base: remote[otherField], value: remote[otherField] }
			: currentOther;
	const saving = (inFlightSaves.get(key) ?? 0) > 0;
	const nextRecord: AINodeDraftRecord = {
		...current,
		[field]: updatedField,
		[otherField]: syncedOther,
		generation: nextGeneration++,
		...(saving ? { editedDuringSave: true } : {}),
	};
	commitDraft(key, nextRecord, remote);
}

export function resolveAINodeDraftConflict(
	key: string,
	remote: AINodeRemoteSnapshot,
	field: "prompt" | "teammate",
	choice: "keep_mine" | "use_latest",
): void {
	const current = drafts.get(key);
	if (!current) return;
	const updatedField: AINodeFieldDraft =
		choice === "use_latest"
			? { base: remote[field], value: remote[field] }
			: { base: remote[field], value: current[field].value };
	commitDraft(
		key,
		{ ...current, [field]: updatedField, generation: nextGeneration++ },
		remote,
	);
}

/**
 * Reconciles a draft after a save succeeds.
 * Returns true when no newer edits happened during the save and the editor can close cleanly.
 */
export function completeAINodeDraftSave(
	key: string,
	submittedGeneration: number,
	submitted: {
		promptChanged: boolean;
		teammateChanged: boolean;
		prompt: string;
		teammate: string;
		nextSnapshotId?: string;
	},
): boolean {
	abortAINodeDraftSave(key);
	const current = drafts.get(key);
	if (!current || current.generation === submittedGeneration) {
		if (drafts.delete(key)) publishDraftChange(key);
		return true;
	}
	const nextPrompt: AINodeFieldDraft = submitted.promptChanged
		? { base: submitted.prompt, value: current.prompt.value }
		: current.prompt;
	const nextTeammate: AINodeFieldDraft = submitted.teammateChanged
		? { base: submitted.teammate, value: current.teammate.value }
		: current.teammate;
	drafts.set(key, {
		prompt: nextPrompt,
		teammate: nextTeammate,
		baseSnapshotId: submitted.nextSnapshotId ?? current.baseSnapshotId,
		generation: nextGeneration++,
		editedDuringSave: true,
	});
	publishDraftChange(key);
	return false;
}
