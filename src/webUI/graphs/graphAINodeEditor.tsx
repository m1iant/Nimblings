import { LocateFixed } from "lucide-react";
import { useState } from "react";
import type { CommandResultDTO } from "../../core";
import { commandErrorMessage } from "../data/commandErrors";
import { useUpdateAINodeCommand } from "../data/commandHooks";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";

/**
 * Unsaved edits by Session, Graph and node. The editor is remounted when a newer revision of the Graph arrives (Captain
 * saved one, or another page did) or another node is selected; the draft outlives that until it is saved or cancelled.
 */
// Every edit creates a new immutable object: its identity distinguishes a
// submitted draft from later edits, even when the text is changed back.
type Draft = Readonly<{ prompt: string; teammate: string; baseSnapshotId: string }>;
const drafts = new Map<string, Draft>();
const draftListeners = new Map<string, Set<() => void>>();

function publishDraftChange(key: string): void {
	for (const listener of draftListeners.get(key) ?? []) listener();
}

export function subscribeAINodeDraft(key: string, listener: () => void): () => void {
	const listeners = draftListeners.get(key) ?? new Set<() => void>();
	listeners.add(listener);
	draftListeners.set(key, listeners);
	return () => {
		listeners.delete(listener);
		if (!listeners.size) draftListeners.delete(key);
	};
}

export function aiNodeDraftKey(sessionId: string, graphId: string, graphNodeId: string): string {
	return `${sessionId}\u0000${graphId}\u0000${graphNodeId}`;
}

export function hasAINodeDraft(key: string): boolean {
	return drafts.has(key);
}

/** One compile problem a rejected save reports, with the nodes it is about. */
type SaveProblem = { message: string; nodeIds: string[] };

/**
 * Edit one AINode of the latest Graph revision: its task and its Teammate, saved together as a new revision. A
 * rejected save keeps the draft and lists each compile problem with the nodes it names, which can be located on the
 * canvas without leaving the editor.
 */
export function AINodeEditor(props: {
	sessionId: string;
	graphId: string;
	baseSnapshotId: string;
	graphNodeId: string;
	prompt: string;
	teammateId?: string;
	/** The node starts a new Conversation at each visit, which a Teammate cannot. */
	visitScope: boolean;
	nodeLabel: (nodeId: string) => string;
	onLocateNode?: (nodeId: string) => void;
	onCancel: () => void;
	onSaved: (result: CommandResultDTO) => void;
}) {
	const key = aiNodeDraftKey(props.sessionId, props.graphId, props.graphNodeId);
	const [kept] = useState(() => drafts.get(key));
	// A draft begun on an older revision: saving applies it to the revision shown now.
	const rebased = kept !== undefined && kept.baseSnapshotId !== props.baseSnapshotId;
	const [prompt, setPromptState] = useState(kept?.prompt ?? props.prompt);
	const [teammate, setTeammateState] = useState(kept?.teammate ?? props.teammateId ?? "");
	const remember = (next: Partial<Draft>) => {
		drafts.set(key, { prompt, teammate, baseSnapshotId: kept?.baseSnapshotId ?? props.baseSnapshotId, ...next });
		publishDraftChange(key);
	};
	const setPrompt = (value: string) => { setPromptState(value); remember({ prompt: value }); };
	const setTeammate = (value: string) => { setTeammateState(value); remember({ teammate: value }); };
	const [error, setError] = useState<string | null>(null);
	const [problems, setProblems] = useState<SaveProblem[]>([]);
	const update = useUpdateAINodeCommand();
	const teammates = useReadQuery(qk.teammates(props.sessionId), ({ readClient }) => readClient.teammates(props.sessionId));
	const latest = useReadQuery(
		qk.graphPreview(props.sessionId, props.baseSnapshotId.replace(/^snapshot_/, "")),
		({ readClient }) => readClient.graphPreview(props.sessionId, props.baseSnapshotId.replace(/^snapshot_/, "")),
	);
	const list = teammates.displayData?.status === "ok" && teammates.displayData.session_id === props.sessionId ? teammates.displayData.teammates : undefined;
	const options = [...(list ?? [])].sort((a, b) => a.name.localeCompare(b.name));
	// The bound Teammate stays a choice even when its definition is gone, so opening the editor never unbinds it.
	const currentMissing = props.teammateId && list && !list.some((each) => each.teammate_id === props.teammateId);
	const sameName = (name: string) => options.filter((each) => each.name === name).length > 1;
	const latestData = latest.displayData;
	const fromTemplate = latestData && latestData.status !== "not_found" && latestData.template_node_ids?.includes(props.graphNodeId);
	const promptChanged = prompt !== props.prompt;
	const teammateChanged = teammate !== (props.teammateId ?? "");
	const id = `graph-ai-node-${props.graphNodeId}`;

	const save = async () => {
		if (update.isPending || !prompt.trim() || (!promptChanged && !teammateChanged)) return;
		setError(null);
		setProblems([]);
		const submittedDraft = drafts.get(key);
		try {
			const result = await update.mutateAsync({
				sessionId: props.sessionId,
				graphId: props.graphId,
				baseSnapshotId: props.baseSnapshotId,
				graphNodeId: props.graphNodeId,
				...(promptChanged ? { initialPrompt: prompt } : {}),
				...(teammateChanged ? { teammateId: teammate || null } : {}),
			});
			// Refreshing can remount the editor before this continuation runs.
			// Complete only this submission and notify the currently mounted panel;
			// an edit made while saving belongs to a different draft object.
			if (drafts.get(key) === submittedDraft) {
				drafts.delete(key);
				publishDraftChange(key);
				props.onSaved(result);
			}
		} catch (caught) {
			setError(commandErrorMessage(caught));
			setProblems(saveProblems(caught));
		}
	};

	return (
		<section className="graph-inspector-code graph-prompt-editor" aria-label="Edit AINode">
			{rebased ? <p className="graph-ai-node-rebased" role="status">This Graph changed while you were editing. Your draft is kept; check it against the current revision, since saving applies it there.</p> : null}
			<label htmlFor={`${id}-teammate`}>Teammate</label>
			<select
				id={`${id}-teammate`}
				value={teammate}
				disabled={!list || (props.visitScope && !props.teammateId)}
				onChange={(event) => setTeammate(event.target.value)}
			>
				<option value="">No Teammate</option>
				{currentMissing ? <option value={props.teammateId}>{props.teammateId} (definition missing)</option> : null}
				{options.map((each) => (
					<option key={each.teammate_id} value={each.teammate_id}>
						{sameName(each.name) ? `${each.name} (${each.teammate_id})` : each.name}
					</option>
				))}
			</select>
			{!list ? <p className="muted">{teammates.isLoading ? "Loading Teammates…" : "Teammates could not be read; the Teammate stays as it is."}</p> : null}
			{props.visitScope ? <p className="muted">This AINode starts a new Conversation at each visit, so it cannot use a Teammate.</p> : null}
			<label htmlFor={`${id}-task`}>Task</label>
			<textarea
				id={`${id}-task`}
				value={prompt}
				maxLength={65_536}
				rows={12}
				onChange={(event) => setPrompt(event.target.value)}
			/>
			<p>Saving creates a new Graph revision. A FlowRun already started keeps its revision.{fromTemplate ? " This AINode is written once in a template with other nodes; saving it writes the templates out as separate nodes in the new revision." : ""}</p>
			{error ? (
				<div className="command-error inline-error" role="alert">
					<p>{error}</p>
					{problems.length > 1 || problems.some((problem) => problem.nodeIds.length) ? (
						<ul className="graph-ai-node-problems">
							{problems.map((problem, index) => (
								<li key={index}>
									{problems.length > 1 ? <span>{problem.message}</span> : null}
									{problem.nodeIds.length ? (
										<span className="graph-ai-node-problem-nodes">
											<span>Nodes:</span>
											{problem.nodeIds.map((nodeId) => props.onLocateNode ? (
												<button key={nodeId} type="button" className="text-button" title={`Locate ${nodeId} on the canvas`} onClick={() => props.onLocateNode?.(nodeId)}>
													<LocateFixed size={12} /> {props.nodeLabel(nodeId)}
												</button>
											) : <span key={nodeId}>{props.nodeLabel(nodeId)}</span>)}
										</span>
									) : null}
								</li>
							))}
						</ul>
					) : null}
				</div>
			) : null}
			<div className="graph-prompt-actions">
				<button type="button" className="text-button" disabled={update.isPending} onClick={() => { drafts.delete(key); publishDraftChange(key); props.onCancel(); }}>
					Cancel
				</button>
				<button
					type="button"
					className="primary-button"
					disabled={update.isPending || !prompt.trim() || (!promptChanged && !teammateChanged)}
					onClick={() => void save()}
				>
					{update.isPending ? "Saving…" : "Save new revision"}
				</button>
			</div>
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
