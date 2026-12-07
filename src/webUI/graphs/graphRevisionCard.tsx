// biome-ignore-all lint/suspicious/noArrayIndexKey: graph diagnostics are immutable and may contain duplicate content.

import { Play, RotateCcw } from "lucide-react";
import { useState } from "react";
import type { GraphPreviewReadDTO } from "../../server";
import { commandErrorMessage } from "../data/commandErrors";
import { useConfirmGraphPreviewCommand, useRestoreGraphPreviewCommand, useRunGraphVersionCommand } from "../data/commandHooks";
import type { GraphTabMode, WebTab } from "../navigation/tab";
import { commandResultRef, flowRunTabFromResult, openCommandResultTarget } from "../data/commandResultTarget";
import { statusClass } from "../components/statusClass";
import { formatDateTime } from "../components/timeFormat";
import { Detail } from "../components/detailItem";

export function GraphRevisionCard(props: {
	sessionId: string;
	preview: Extract<GraphPreviewReadDTO, { status: "ok" | "invalid" }>;
	openTab: (tab: WebTab) => void;
	hideRunAction?: boolean;
	mode?: GraphTabMode;
}) {
	const confirmGraphPreview = useConfirmGraphPreviewCommand();
	const runGraphVersion = useRunGraphVersionCommand();
	const restoreGraph = useRestoreGraphPreviewCommand();
	const [error, setError] = useState<string | null>(null);
	const [running, setRunning] = useState(false);
	const primaryAction = graphPreviewPrimaryAction(props.preview);
	const canRun = primaryAction === "run_latest";
	const canRestore = primaryAction === "restore";
	const requestedBy = flowRunRequestedBy(props.preview);
	const run = async () => {
		if (!canRun || running) return;
		setError(null);
		setRunning(true);
		try {
			const outcome = await confirmPreviewAndRun(
				{ confirm: confirmGraphPreview, run: runGraphVersion },
				props.sessionId,
				props.preview,
				requestedBy,
				{ graphId: props.preview.graph_id, title: props.preview.name, mode: props.mode ?? "latest" },
			);
			if ("tab" in outcome) props.openTab(outcome.tab);
			else setError(outcome.error);
		} catch (caught) {
			setError(commandErrorMessage(caught));
		} finally {
			setRunning(false);
		}
	};
	const restore = async () => {
		if (!canRestore || running) return;
		setError(null);
		setRunning(true);
		try {
			const restoreResult = await restoreGraph.mutateAsync({
				sessionId: props.sessionId,
				graphId: props.preview.graph_id,
				basePreviewId: props.preview.latest_preview_id,
				basePreviewHash: props.preview.latest_preview_hash,
				sourcePreviewId: props.preview.graph_preview_id,
				sourcePreviewHash: props.preview.preview_hash,
				requestedBy,
			});
			openCommandResultTarget(restoreResult, props.openTab);
		} catch (caught) {
			setError(commandErrorMessage(caught));
		} finally {
			setRunning(false);
		}
	};
	return (
		<>
			<section className="command-card graph-command-card">
				<div className="detail-grid compact">
					<Detail
						label="Revision"
						value={String(props.preview.revision_ordinal)}
					/>
					<Detail
						label="Created"
						value={formatDateTime(props.preview.created_at)}
					/>
					<Detail
						label="Confirmed"
						value={props.preview.confirmed_graph_version_id ? "yes" : "no"}
					/>
					{props.preview.restored_from_revision_ordinal !== undefined ? (
						<Detail
							label="Restored from"
							value={`Revision ${props.preview.restored_from_revision_ordinal}`}
						/>
					) : null}
				</div>
				<div className="command-card-actions">
					{props.preview.is_latest_revision && !props.hideRunAction ? (
						<button
							type="button"
							className="primary-button"
							disabled={
								!canRun ||
								running ||
								confirmGraphPreview.isPending ||
								runGraphVersion.isPending
							}
							onClick={() => void run()}
						>
							<Play size={15} /> Run latest Graph
						</button>
					) : canRestore ? (
						<button
							type="button"
							className="primary-button"
							disabled={running || restoreGraph.isPending}
							onClick={() => void restore()}
						>
							<RotateCcw size={15} /> Restore this revision
						</button>
					) : null}
				</div>
				{error ? (
					<div className="command-error inline-error">{error}</div>
				) : null}
			</section>
			{props.preview.diagnostics.length > 0 ? (
				<section className="section-block diagnostics-section">
					<h3>Diagnostics</h3>
					{props.preview.diagnostics.map((diagnostic, index) => (
						<div className="diagnostic-row" key={`${diagnostic.code}:${index}`}>
							<span className={`state-chip ${statusClass(diagnostic.code)}`}>
								{diagnostic.code}
							</span>
							<span>{diagnostic.message}</span>
						</div>
					))}
				</section>
			) : null}
		</>
	);
}

export function flowRunRequestedBy(graph: {
	graph_id?: string;
	created_by_actor_id?: string;
	created_by_conversation_id?: string;
	created_by_turn_id?: string;
}) {
	return {
		actor_id: graph.created_by_actor_id ?? "actor_captain",
		conversation_id: graph.created_by_conversation_id ?? "conversation_captain",
	};
}

/**
 * Confirms a preview as a GraphVersion and runs it: the Run button of the Graph page and of a revision card.
 * Command errors propagate to the caller, which shows them the same way as before.
 */
export async function confirmPreviewAndRun(
	commands: {
		confirm: ReturnType<typeof useConfirmGraphPreviewCommand>;
		run: ReturnType<typeof useRunGraphVersionCommand>;
	},
	sessionId: string,
	preview: { graph_id: string; graph_preview_id: string; preview_hash: string },
	requestedBy: ReturnType<typeof flowRunRequestedBy>,
	tabInput: Omit<Parameters<typeof flowRunTabFromResult>[1], "graphVersionId">,
): Promise<{ tab: WebTab } | { error: string }> {
	const confirmation = await commands.confirm.mutateAsync({
		sessionId,
		graphId: preview.graph_id,
		previewId: preview.graph_preview_id,
		previewHash: preview.preview_hash,
		requestedBy,
	});
	const confirmedRef = commandResultRef(confirmation);
	if (
		confirmedRef?.kind !== "graph_version" ||
		!confirmedRef.graph_version_id
	) {
		return {
			error: confirmation.status === "failed"
				? confirmation.error.message
				: "Graph confirmation did not return a GraphVersion.",
		};
	}
	const result = await commands.run.mutateAsync({
		sessionId,
		graphId: preview.graph_id,
		graphVersionId: confirmedRef.graph_version_id,
		requestedBy,
	});
	const tab = flowRunTabFromResult(result, { ...tabInput, graphVersionId: confirmedRef.graph_version_id });
	return tab ? { tab } : { error: "The FlowRun did not return its execution target." };
}

export function graphPreviewPrimaryAction(graph: {
	status: "ok" | "invalid";
	is_latest_revision: boolean;
	validation_summary: { eligible_for_confirmation: boolean };
}): "run_latest" | "restore" | undefined {
	if (
		graph.status !== "ok" ||
		!graph.validation_summary.eligible_for_confirmation
	) {
		return undefined;
	}
	return graph.is_latest_revision ? "run_latest" : "restore";
}
