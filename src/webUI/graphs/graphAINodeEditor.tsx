import { LocateFixed } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CommandResultDTO } from "../../core";
import { commandErrorMessage } from "../data/commandErrors";
import { useUpdateAINodeCommand } from "../data/commandHooks";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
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
	subscribeAINodeDraft,
	syncAINodeDraftWithRemote,
	updateAINodeDraftField,
	type AINodeRemoteSnapshot,
	type MergedAINodeDraft,
} from "./aiNodeDraftStore";

export { aiNodeDraftKey, clearAINodeDraft, hasAINodeDraft, subscribeAINodeDraft };

/** One compile problem a rejected save reports, with the nodes it is about. */
export type SaveProblem = { message: string; nodeIds: string[] };

export type AINodeEditController = Readonly<{
	key: string;
	graphNodeId: string;
	canEdit: boolean;
	readyToEdit: boolean;
	showingEditor: boolean;
	autoFocus: boolean;
	isPending: boolean;
	canSave: boolean;
	hasTask: boolean;
	hasDirty: boolean;
	confirmingCancel: boolean;
	saveBlockedReason?: string;
	saveShortcutHint: string;
	statusText: string;
	error: string | null;
	problems: readonly SaveProblem[];
	remote: AINodeRemoteSnapshot;
	merged: MergedAINodeDraft;
	prompt: string;
	teammate: string;
	visitScope: boolean;
	teammateId?: string;
	teammateOptions: ReadonlyArray<{ teammate_id: string; name: string }>;
	teammatesLoaded: boolean;
	teammatesLoading: boolean;
	currentMissing: boolean;
	fromTemplate: boolean;
	teammateDisplayName: (teammateId: string) => string;
	openEditor: () => void;
	setPrompt: (value: string) => void;
	setTeammate: (value: string) => void;
	resolveConflict: (field: "prompt" | "teammate", choice: "keep_mine" | "use_latest") => void;
	requestCancel: () => void;
	confirmDiscard: () => void;
	keepEditing: () => void;
	save: () => Promise<void>;
}>;

export function useAINodeEditController(input: {
	enabled: boolean;
	sessionId: string;
	graphId: string;
	baseSnapshotId?: string;
	graphNodeId: string;
	prompt?: string;
	teammateId?: string;
	visitScope: boolean;
	saveBlockedReason?: string;
	onSaved?: (result: CommandResultDTO) => void;
}): AINodeEditController {
	const key = aiNodeDraftKey(input.sessionId, input.graphId, input.graphNodeId);
	const subscribe = useCallback((listener: () => void) => subscribeAINodeDraft(key, listener), [key]);
	const readDraft = useCallback(() => getAINodeDraft(key), [key]);
	const draft = useSyncExternalStore(subscribe, readDraft, readDraft);
	const [editingKey, setEditingKey] = useState<string | null>(null);
	const [savingKey, setSavingKey] = useState<string | null>(null);
	const [confirmingCancel, setConfirmingCancel] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [problems, setProblems] = useState<SaveProblem[]>([]);
	const activeKeyRef = useRef(key);
	activeKeyRef.current = key;

	const canEdit = Boolean(input.enabled && input.baseSnapshotId);
	const readyToEdit = Boolean(canEdit && input.prompt !== undefined);
	const explicitEditing = editingKey === key && canEdit;
	const showingEditor = Boolean(readyToEdit && (explicitEditing || draft !== undefined));

	useEffect(() => {
		setConfirmingCancel(false);
		setError(null);
		setProblems([]);
	}, [key, input.baseSnapshotId]);

	const remote = useMemo<AINodeRemoteSnapshot>(
		() => ({
			snapshotId: input.baseSnapshotId ?? "",
			prompt: input.prompt ?? "",
			teammate: input.teammateId ?? "",
		}),
		[input.baseSnapshotId, input.prompt, input.teammateId],
	);

	useEffect(() => {
		if (readyToEdit) syncAINodeDraftWithRemote(key, remote);
	}, [key, readyToEdit, remote]);

	const merged = useMemo(() => mergeAINodeDraft(draft, remote), [draft, remote]);
	const prompt = merged.prompt.value;
	const teammate = merged.teammate.value;

	const update = useUpdateAINodeCommand();
	const teammates = useReadQuery(
		qk.teammates(input.sessionId),
		({ readClient }) => readClient.teammates(input.sessionId),
		{ enabled: showingEditor && Boolean(input.sessionId) },
	);
	const latestPreviewId = input.baseSnapshotId?.replace(/^snapshot_/, "") ?? "";
	const latest = useReadQuery(
		qk.graphPreview(input.sessionId, latestPreviewId || "__no_preview__"),
		({ readClient }) => readClient.graphPreview(input.sessionId, latestPreviewId),
		{ enabled: showingEditor && Boolean(input.sessionId && latestPreviewId) },
	);
	const list =
		teammates.displayData?.status === "ok" && teammates.displayData.session_id === input.sessionId
			? teammates.displayData.teammates
			: undefined;
	const teammateOptions = useMemo(
		() => [...(list ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
		[list],
	);
	const currentMissing = Boolean(
		input.teammateId && list && !list.some((each) => each.teammate_id === input.teammateId),
	);
	const teammateDisplayName = useCallback(
		(teammateId: string) => {
			if (!teammateId) return "Node-specific agent";
			return list?.find((each) => each.teammate_id === teammateId)?.name ?? teammateId;
		},
		[list],
	);
	const latestData = latest.displayData;
	const fromTemplate = Boolean(
		latestData &&
			latestData.status !== "not_found" &&
			latestData.template_node_ids?.includes(input.graphNodeId),
	);
	const isPending = update.isPending && savingKey === key;
	const hasTask = Boolean(prompt.trim());
	const canSave = Boolean(
		showingEditor &&
			!isPending &&
			!input.saveBlockedReason &&
			hasTask &&
			merged.hasSubmitChanges &&
			!merged.hasConflicts,
	);
	const saveShortcutHint =
		typeof navigator !== "undefined" &&
		/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
			? "⌘↵"
			: "Ctrl+↵";
	const statusText = isPending
		? "Saving…"
		: error
			? "Save rejected"
			: merged.hasConflicts
				? "Resolve conflict"
				: input.saveBlockedReason
					? "Active FlowRun"
					: !hasTask
						? "Task cannot be empty"
						: merged.hasSubmitChanges
							? `Unsaved changes · ${saveShortcutHint}`
							: "No changes yet";

	const openEditor = () => {
		if (!canEdit) return;
		setConfirmingCancel(false);
		setEditingKey(key);
	};
	const confirmDiscard = () => {
		if (isPending) return;
		clearAINodeDraft(key);
		setConfirmingCancel(false);
		setEditingKey((current) => (current === key ? null : current));
		setError(null);
		setProblems([]);
	};
	const requestCancel = () => {
		if (isPending) return;
		if (merged.hasDirty) {
			setConfirmingCancel(true);
			return;
		}
		confirmDiscard();
	};
	const keepEditing = () => setConfirmingCancel(false);

	const save = async () => {
		if (!canSave || !draft || !input.baseSnapshotId) return;
		const submittedKey = key;
		setError(null);
		setProblems([]);
		setConfirmingCancel(false);
		setSavingKey(submittedKey);
		const submittedGeneration = beginAINodeDraftSave(submittedKey);
		const promptChanged = merged.prompt.needsSubmit;
		const teammateChanged = merged.teammate.needsSubmit;
		const submittedPrompt = prompt;
		const submittedTeammate = teammate;
		try {
			const result = await update.mutateAsync({
				sessionId: input.sessionId,
				graphId: input.graphId,
				baseSnapshotId: input.baseSnapshotId,
				graphNodeId: input.graphNodeId,
				...(promptChanged ? { initialPrompt: submittedPrompt } : {}),
				...(teammateChanged ? { teammateId: submittedTeammate || null } : {}),
			});
			const finished = completeAINodeDraftSave(submittedKey, submittedGeneration, {
				promptChanged,
				teammateChanged,
				prompt: submittedPrompt,
				teammate: submittedTeammate,
			});
			input.onSaved?.(result);
			if (finished) {
				setEditingKey((current) => (current === submittedKey ? null : current));
			}
		} catch (caught) {
			abortAINodeDraftSave(submittedKey);
			if (activeKeyRef.current === submittedKey) {
				setError(commandErrorMessage(caught));
				setProblems(saveProblems(caught));
			}
		} finally {
			setSavingKey((current) => (current === submittedKey ? null : current));
		}
	};

	return {
		key,
		graphNodeId: input.graphNodeId,
		canEdit,
		readyToEdit,
		showingEditor,
		autoFocus: explicitEditing,
		isPending,
		canSave,
		hasTask,
		hasDirty: merged.hasDirty,
		confirmingCancel,
		saveBlockedReason: input.saveBlockedReason,
		saveShortcutHint,
		statusText,
		error,
		problems,
		remote,
		merged,
		prompt,
		teammate,
		visitScope: input.visitScope,
		teammateId: input.teammateId,
		teammateOptions,
		teammatesLoaded: Boolean(list),
		teammatesLoading: teammates.isLoading,
		currentMissing,
		fromTemplate,
		teammateDisplayName,
		openEditor,
		setPrompt: (value: string) => {
			setConfirmingCancel(false);
			updateAINodeDraftField(key, remote, "prompt", value);
		},
		setTeammate: (value: string) => {
			setConfirmingCancel(false);
			updateAINodeDraftField(key, remote, "teammate", value);
		},
		resolveConflict: (field, choice) => resolveAINodeDraftConflict(key, remote, field, choice),
		requestCancel,
		confirmDiscard,
		keepEditing,
		save,
	};
}

/**
 * Scrollable form body for editing an AINode. Save / Cancel buttons live in the
 * fixed Inspector top bar so they are always reachable without bottom-sticky overlap.
 */
export function AINodeEditorBody(props: {
	controller: AINodeEditController;
	nodeLabel: (nodeId: string) => string;
	onLocateNode?: (nodeId: string) => void;
}) {
	const c = props.controller;
	const errorRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (c.error) errorRef.current?.scrollIntoView({ block: "nearest" });
	}, [c.error, c.problems]);
	const sameName = (name: string) =>
		c.teammateOptions.filter((each) => each.name === name).length > 1;
	const id = `graph-ai-node-${c.graphNodeId}`;

	return (
		<section
			className="graph-inspector-code graph-prompt-editor"
			aria-label="Edit AINode"
			onKeyDown={(event) => {
				if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
					event.preventDefault();
					void c.save();
				} else if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					c.requestCancel();
				}
			}}
		>
			{c.error ? (
				<div ref={errorRef} className="command-error inline-error" role="alert">
					<p>{c.error}</p>
					{c.problems.length > 1 || c.problems.some((problem) => problem.nodeIds.length) ? (
						<ul className="graph-ai-node-problems">
							{c.problems.map((problem, index) => (
								<li key={index}>
									{c.problems.length > 1 ? <span>{problem.message}</span> : null}
									{problem.nodeIds.length ? (
										<span className="graph-ai-node-problem-nodes">
											<span>Nodes:</span>
											{problem.nodeIds.map((nodeId) =>
												props.onLocateNode ? (
													<button
														key={nodeId}
														type="button"
														className="text-button"
														title={`Locate ${nodeId} on the canvas`}
														onClick={() => props.onLocateNode?.(nodeId)}
													>
														<LocateFixed size={12} /> {props.nodeLabel(nodeId)}
													</button>
												) : (
													<span key={nodeId}>{props.nodeLabel(nodeId)}</span>
												),
											)}
										</span>
									) : null}
								</li>
							))}
						</ul>
					) : null}
				</div>
			) : null}
			{c.merged.rebased && !c.merged.hasConflicts ? (
				<p className="graph-ai-node-rebased" role="status">
					This Graph changed while you were editing. Your draft is kept; check it against the current revision, since saving applies it there.
				</p>
			) : null}
			{c.saveBlockedReason ? (
				<p className="graph-ai-node-rebased" role="status">{c.saveBlockedReason}</p>
			) : null}
			<label htmlFor={`${id}-teammate`}>Teammate</label>
			<select
				id={`${id}-teammate`}
				value={c.teammate}
				disabled={!c.teammatesLoaded || (c.visitScope && !c.teammateId)}
				onChange={(event) => c.setTeammate(event.target.value)}
			>
				<option value="">No Teammate</option>
				{c.currentMissing ? (
					<option value={c.teammateId}>{c.teammateId} (definition missing)</option>
				) : null}
				{c.teammateOptions.map((each) => (
					<option key={each.teammate_id} value={each.teammate_id}>
						{sameName(each.name) ? `${each.name} (${each.teammate_id})` : each.name}
					</option>
				))}
			</select>
			{!c.teammate && !c.visitScope ? (
				<p className="muted">Runs with a node-specific agent and its own conversation (not a sidebar Nimbling).</p>
			) : null}
			{c.merged.teammate.conflict ? (
				<div className="graph-ai-node-conflict" role="alert">
					<p>
						Teammate changed in the latest revision: <strong>{c.teammateDisplayName(c.merged.teammate.remoteValue)}</strong>{" "}
						(your draft: <strong>{c.teammateDisplayName(c.merged.teammate.value)}</strong>).
					</p>
					<div className="graph-ai-node-conflict-actions">
						<button type="button" className="text-button" onClick={() => c.resolveConflict("teammate", "keep_mine")}>Keep mine</button>
						<button type="button" className="text-button" onClick={() => c.resolveConflict("teammate", "use_latest")}>Use latest</button>
					</div>
				</div>
			) : null}
			{!c.teammatesLoaded ? (
				<p className="muted">
					{c.teammatesLoading ? "Loading Teammates…" : "Teammates could not be read; the Teammate stays as it is."}
				</p>
			) : null}
			{c.visitScope ? (
				<p className="muted">This AINode starts a new Conversation at each visit, so it cannot use a Teammate.</p>
			) : null}
			<label htmlFor={`${id}-task`}>Task</label>
			<textarea
				id={`${id}-task`}
				value={c.prompt}
				maxLength={65_536}
				rows={8}
				autoFocus={c.autoFocus}
				onChange={(event) => c.setPrompt(event.target.value)}
			/>
			{c.merged.prompt.conflict ? (
				<div className="graph-ai-node-conflict" role="alert">
					<p>Task changed in the latest revision while you were editing.</p>
					<details data-section-id="conflict-latest-task">
						<summary>Latest revision task</summary>
						<pre>{c.merged.prompt.remoteValue}</pre>
					</details>
					<div className="graph-ai-node-conflict-actions">
						<button type="button" className="text-button" onClick={() => c.resolveConflict("prompt", "keep_mine")}>Keep mine</button>
						<button type="button" className="text-button" onClick={() => c.resolveConflict("prompt", "use_latest")}>Use latest</button>
					</div>
				</div>
			) : null}
			<p className="graph-prompt-note">
				Saving creates a new Graph revision when no FlowRun of this Graph is active.
				{c.fromTemplate ? " This AINode is written once in a template with other nodes; saving it writes the templates out as separate nodes in the new revision." : ""}
			</p>
		</section>
	);
}

/** The compile problems a rejected save carries in error.details.diagnostics, in the compiler's order. */
function saveProblems(caught: unknown): SaveProblem[] {
	const result = caught && typeof caught === "object" && "result" in caught ? (caught as { result?: CommandResultDTO }).result : undefined;
	const details = result?.status === "failed" ? result.error.details : undefined;
	const diagnostics = Array.isArray(details?.diagnostics) ? details.diagnostics : [];
	return diagnostics.flatMap((item): SaveProblem[] => {
		if (!item || typeof item !== "object") return [];
		const diagnostic = item as { message?: unknown; ref?: { graph_node_id?: unknown }; details?: { nodes?: unknown } };
		if (typeof diagnostic.message !== "string") return [];
		const listed = Array.isArray(diagnostic.details?.nodes) ? diagnostic.details.nodes.filter((id): id is string => typeof id === "string") : [];
		const own = typeof diagnostic.ref?.graph_node_id === "string" ? [diagnostic.ref.graph_node_id] : [];
		return [{
			message: diagnostic.message,
			nodeIds: [...new Set([...own, ...listed])],
		}];
	});
}
