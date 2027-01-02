import { readQueryFn } from "../../data/readQueryAttempt";
import { queueActionUnavailableText } from "./queueActionPresentation";
import { inputStateKey } from "./conversationInputProvider";
import { useInputCell, usePendingSends, useAcceptedConversationInputs } from "./useConversationInputStore";
import { observeInputUploads } from "./useInputDraft";
import { acceptedInputMatches, acceptedInputMatchesItem } from "./acceptedConversationInput";
import { useQuery } from "@tanstack/react-query";
import {
	ArrowDown,
	ArrowUp,
	CornerDownRight,
	Pencil,
	Play,
	X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { pendingConversationSteers, steerStatusText, useConversationSteers } from "../conversationSteerPanel";
import { ConversationQueueRow } from "./conversationQueueRow";
import { RuntimeNoticeSummary } from "../conversationRuntimeNoticeRow";
import { DraftInputPreview, PendingSendQueue } from "./pendingSendQueue";
import { type PendingSend } from "./pendingSendController";
import {
	type ConversationItemDTO,
	type ConversationQueuedInputDTO,
	type QueuePageDTO,
	type QueueRowDTO,
	type QueueEditDTO,
} from "../../../server";
import { readClient } from "../../data/readClient";
import { createClientCommandId, type CommandRequestedBy } from "../../data/commandClient";
import { InputActionFeedback, useConversationInputAction } from "./conversationInputAction";
import {
	prepareQueueManagement,
	queueReadRetryDelay,
	shouldRetryQueueRead,
	type ConversationCommandContext,
	conversationTransportFailure,
} from "./conversationInputTransport";
import { uploadConversationImage } from "./conversationInputImageClient";
import { prepareSteerAction, prepareQueueGuide, prepareQueueRunNow } from "./conversationQueueCommands";
import { REPORT_GUIDE_REFUSAL } from "../../sessions/restartReportAttachment";
import { OrderedInputContent } from "./orderedInputContent";
import { OrderedInputEditor } from "./orderedInputEditor";
import {
	draftToQueueEditInput,
	inputDraftSummary,
	inputDraftFromQueueEdit,
	type InputDraft,
} from "./orderedInputDraft";
import { qk } from "../../data/queryKeys";
import { useSessionExecutionState } from "../../sessions/sessionExecutionControl";
import "../../conversation-input-controls.css";
import { type ConversationInputCell } from "./conversationInputStore";



export function useConversationQueue(sessionId: string, queueScope: string, enabled = true) {
	const params = { sessionId, queueScope };
	return useQuery({
		queryKey: qk.queuePage(params),
		queryFn: readQueryFn(({ signal, readClient }) => readClient.queuePage(params, { signal })),
		retry: shouldRetryQueueRead,
		retryDelay: queueReadRetryDelay,
		enabled,
	});
}

export function shouldRenderQueuePanel(input: {
	hasQueue: boolean;
	held: boolean;
	hasEditor: boolean;
	canManage: boolean;
	hasInitialData: boolean;
	hasInitialSteerData?: boolean;
	queueReadError: unknown;
	pageReadError: string | undefined;
	steerError: unknown;
	isFetchingMoreSteers: boolean;
	readOnly: boolean;
}): boolean {
	const initialSteerFailed =
		Boolean(input.steerError) && !(input.hasInitialSteerData ?? false);
	if (input.readOnly) {
		return (
			input.hasQueue ||
			input.isFetchingMoreSteers ||
			initialSteerFailed
		);
	}
	if (
		input.hasQueue ||
		input.held ||
		(input.hasEditor && input.canManage) ||
		input.pageReadError ||
		input.isFetchingMoreSteers ||
		initialSteerFailed
	) {
		return true;
	}
	// Never pop open an already-cached empty queue card on a transient background refetch failure.
	return !input.hasInitialData && Boolean(input.queueReadError);
}

export function resolveQueuePageReadErrorAfterRefresh(input: {
	currentError: string | undefined;
	errorCapturedAt: number;
	queryDataUpdatedAt: number;
	queryIsError: boolean;
}): string | undefined {
	if (!input.currentError) return undefined;
	if (!input.queryIsError && input.queryDataUpdatedAt > input.errorCapturedAt) {
		return undefined;
	}
	return input.currentError;
}

export function computeQueueDisplayCounts(input: {
	normalizedCount: number;
	pendingOrdinaryCount?: number;
	hiddenNormalized: number;
	localJobCount: number;
	pendingSteerCount: number;
	retainedInputCount: number;
	held: boolean;
	hasReadOnlyMore: boolean;
}): { visibleTotal: number; hasQueue: boolean } {
	const visibleTotal =
		Math.max(0, input.normalizedCount - input.hiddenNormalized) +
		input.localJobCount +
		input.pendingSteerCount +
		input.retainedInputCount;
	const ordinaryTotal =
		Math.max(0, (input.pendingOrdinaryCount ?? input.normalizedCount) - input.hiddenNormalized) +
		input.localJobCount +
		input.pendingSteerCount +
		input.retainedInputCount;
	const hasQueue =
		(input.held ? visibleTotal > 0 : ordinaryTotal > 0) || input.hasReadOnlyMore;
	return { visibleTotal, hasQueue };
}



export function filterVisibleLocalPendingJobs(input: {
	pendingJobs: readonly PendingSend[];
	suppressed: ReadonlySet<string>;
	normalizedRows: readonly { client_command_id?: string | null }[];
	representedInputs?: readonly { conversation_id: string; accepted_client_command_id?: string | null }[];
}): PendingSend[] {
	return input.pendingJobs.filter(
		(job) =>
			!input.suppressed.has(job.id) &&
			(job.cancelRequested ||
				job.runNowRequested ||
				job.alreadyDelivered ||
				(!input.normalizedRows.some((row) => row.client_command_id === job.id) &&
					!input.representedInputs?.some(
						(item) =>
							item.conversation_id === job.target.conversationId &&
							item.accepted_client_command_id === job.id,
					))),
	);
}

export type QueueEditorState = { source: QueueEditDTO; draft: InputDraft };

/** Latest requested read wins, but a read can never overwrite a user edit made while waiting. */
export async function loadQueueEditorDraft(
	editor: ConversationInputCell<QueueEditorState | undefined>, loadGeneration: ConversationInputCell<number>,
	read: () => Promise<QueueEditDTO>,
) {
	const revision = editor.get().revision;
	loadGeneration.set((value) => value + 1);
	const generation = loadGeneration.get().value;
	const source = await read();
	if (loadGeneration.get().value === generation && editor.get().revision === revision)
		editor.set({ source, draft: inputDraftFromQueueEdit(source) });
}








 // keeps module and stylesheet load order (file split)


















 // keeps module and stylesheet load order (file split)


export function conversationCommandContext(
	sessionId: string,
	requestedBy: CommandRequestedBy,
): ConversationCommandContext {
	return { sessionId, requestedBy, clientCommandId: createClientCommandId() };
}
type QueueDisplayRow = QueueRowDTO | (Omit<Extract<QueueRowDTO, { kind: "input" }>, "can_edit"> & { can_edit: false });


export function ConversationQueuePanel(props: {
	allowAttachments?: boolean;
	sessionId: string;
	queueScope: string;
	/** Source facts already loaded by the owning Conversation, keyed below by the exact carrier Item. */
	queuedInputs?: readonly ConversationQueuedInputDTO[];
	requestedBy: CommandRequestedBy;
	label?: string;
	/** Actual work currently occupying this Teammate, supplied by the live Conversation. */
	waitingFor?: string;
	collapsed?: boolean;
	canManage?: boolean;
	capabilities?: NonNullable<QueuePageDTO["capabilities"]>["actions"];
	/** A newly submitted idle input is shown in the transcript during its brief admission window. */
	suppressClientCommandIds?: readonly string[];
	/** Terminal owners have no management queue route. Their Conversation read owns retained input. */
	readOnlyQueue?: { inputs: readonly ConversationQueuedInputDTO[]; hasMore: boolean; refresh: () => void };
} & ({
	/** Latest server facts: deduplicate and confirm delivery without waiting for paint. */
	representedInputs: readonly ConversationItemDTO[];
	/** Drawn history may adopt these inputs; pass [] when another panel owns that handoff. */
	adoptableInputs: readonly ConversationItemDTO[];
} | { representedInputs?: never; adoptableInputs?: never })) {
	const query = useConversationQueue(props.sessionId, props.queueScope, !props.readOnlyQueue);
	const conversationId = props.queueScope.startsWith("conversation:") ? props.queueScope.slice("conversation:".length) : undefined;
	const steers = useConversationSteers(props.sessionId, conversationId);
	const session = useSessionExecutionState(props.sessionId);
	const delivery = usePendingSends();
	const accepted = useAcceptedConversationInputs();
	const localHold = useInputCell(inputStateKey(props.sessionId, "pending-send-hold", props.queueScope), () => false);
	const pendingJobs = delivery.jobs.filter(job => job.sessionId === props.sessionId && job.queueScope === props.queueScope);
	const action = useConversationInputAction(
		inputStateKey(props.sessionId, "queue-actions", props.queueScope),
	);
	const [tail, setTail] = useState<{
		snapshot: number;
		pages: QueuePageDTO[];
	}>();
	const [loading, setLoading] = useState(false);
	const loadingRef = useRef(false);
	const [readError, setReadErrorState] = useState<string>();
	const readErrorCapturedAtRef = useRef(0);
	const setReadError = (next: string | undefined) => {
		readErrorCapturedAtRef.current = next ? Date.now() : 0;
		setReadErrorState(next);
	};
	const editorState = useInputCell<QueueEditorState | undefined>(
		inputStateKey(props.sessionId, "queue-editor", props.queueScope),
		() => undefined,
	);
	const { value: editor, set: setEditor } = editorState;
	const editorLoad = useInputCell(inputStateKey(props.sessionId, "queue-editor-load", props.queueScope), () => 0);
	observeInputUploads(
		editorState.cell,
		(value) => value?.draft,
		(value, draft) => (value ? { ...value, draft } : value),
	);
	const data = props.readOnlyQueue ? undefined : query.data;
	const queueReadError = props.readOnlyQueue ? undefined : query.error;
	const pageReadError = props.readOnlyQueue
		? undefined
		: resolveQueuePageReadErrorAfterRefresh({
				currentError: readError,
				errorCapturedAt: readErrorCapturedAtRef.current,
				queryDataUpdatedAt: query.dataUpdatedAt,
				queryIsError: query.isError,
			});
	useEffect(() => {
		if (readError && !pageReadError) setReadErrorState(undefined);
	}, [readError, pageReadError]);
	const pages = data
		? [data, ...(tail?.snapshot === data.snapshot_event_seq ? tail.pages : [])]
		: [];
	const normalizedRows: QueueDisplayRow[] = props.readOnlyQueue ? props.readOnlyQueue.inputs
		.filter(row => row.queue_scope === props.queueScope && row.item.conversation_id === conversationId)
		.map(row => ({ kind: "input", command_id: row.command_id, command_type: row.command_type,
			queue_seq: row.queue_seq, effective_position: row.queue_position, created_at: row.created_at,
			updated_at: row.updated_at, conversation_id: row.item.conversation_id, input_item_id: row.item.item_id,
			client_command_id: row.item.accepted_client_command_id, can_edit: false,
			preview_parts: row.item.body.kind === "text" ? row.item.body.parts ?? [{ type: "text", text: row.item.body.text }]
				: [{ type: "text", text: row.item.body.kind === "json" ? row.item.body.preview : "Input content unavailable." }],
			preview_truncated: row.item.body.kind !== "none" && row.item.body.truncated,
		})) : pages.flatMap((page) => page.items).map(row =>
			row.kind === "input" && row.preview_parts.some(part => part.type === "restart_report")
				? { ...row, can_edit: false } : row);
	const normalizedCount = props.readOnlyQueue ? normalizedRows.length : data?.pending_count ?? 0;
	const noticeItems = new Map((props.readOnlyQueue?.inputs ?? props.queuedInputs ?? []).map(input => [input.item.item_id, input.item.runtime_notice]));
 const pendingInputs = pendingConversationSteers(steers.data).filter(steer =>
  !normalizedRows.some(row => row.kind === "input" && row.input_item_id === steer.input_item_id && row.command_id !== steer.source_queue_command_id && (data?.snapshot_event_seq ?? 0) > (steers.data?.snapshot_event_seq ?? 0)),
 );
 const consumedCommands = new Set(steers.data?.items.flatMap(steer => steer.source_queue_command_id ? [steer.source_queue_command_id] : []) ?? []);
	const suppressed = new Set(props.suppressClientCommandIds ?? []);
	const localJobs = filterVisibleLocalPendingJobs({
		pendingJobs,
		suppressed,
		normalizedRows,
		representedInputs: props.representedInputs,
	});
	const rows = normalizedRows.filter(row => !consumedCommands.has(row.command_id) && !suppressed.has(row.client_command_id ?? "") && !pendingJobs.some(job => (job.cancelRequested || job.runNowRequested) && row.client_command_id === job.id));
	const acceptedHere = accepted.inputs.filter(input => input.job.sessionId === props.sessionId && input.job.queueScope === props.queueScope);
	const representedIds = acceptedHere.filter(input =>
		props.representedInputs?.some(item => acceptedInputMatchesItem(input, item)),
	).map(input => input.job.id);
	const adoptedIds = acceptedHere.filter(input => {
		if (props.adoptableInputs?.some(item => acceptedInputMatchesItem(input, item))) return true;
		// An older queue or steer read cannot retire an input still waiting for history to draw it.
		if (representedIds.includes(input.job.id)) return false;
		return normalizedRows.some(row => acceptedInputMatches(input, { clientCommandId: row.client_command_id, commandId: row.command_id, itemId: row.kind === "input" ? row.input_item_id : undefined })) ||
			steers.data?.items.some(steer => acceptedInputMatches(input, { clientCommandId: steer.client_command_id, commandId: steer.source_queue_command_id ?? steer.steer_command_id, itemId: steer.input_item_id }));
	}).map(input => input.job.id);
	const adoptionKey = JSON.stringify(adoptedIds);
	useEffect(() => { accepted.adopt(JSON.parse(adoptionKey) as string[]); }, [accepted.adopt, adoptionKey]);
	// An input the server already applied is in the transcript, not waiting in this queue.
	const retainedInputs = acceptedHere.filter(input => input.commandStatus !== "applied" && !suppressed.has(input.job.id) && !representedIds.includes(input.job.id) && !adoptedIds.includes(input.job.id) && !pendingJobs.some(job => job.id === input.job.id));
	useEffect(() => {
		for (const row of normalizedRows) if (row.client_command_id) delivery.controller.confirmQueued(row.client_command_id, row.command_id);
		for (const item of props.representedInputs ?? []) if (item.conversation_id === conversationId && item.accepted_client_command_id && item.accepted_command_id)
			delivery.controller.confirmDelivered(item.accepted_client_command_id, item.accepted_command_id);
	}, [delivery.controller, normalizedRows, props.representedInputs, conversationId]);
	const capabilities = data?.capabilities?.actions ?? props.capabilities;
	const hydratedHeld = !data && delivery.controller.isHeld(props.sessionId, props.queueScope);
	const held = localHold.value || (data ? Boolean(data.held) : hydratedHeld);
	const allowReportAdmission = !localHold.value && data?.hold?.reason?.kind === "reopen";
	useEffect(() => {
		if (!data && !localHold.value) return;
		delivery.controller.setHeld(props.sessionId, props.queueScope, held, allowReportAdmission);
	}, [delivery.controller, props.sessionId, props.queueScope, data, localHold.value, held, allowReportAdmission]);
	useEffect(() => { if (session) delivery.controller.setPaused(props.sessionId, session.status !== "running"); }, [delivery.controller, props.sessionId, session]);
	const lastPage = pages.at(-1);
	const context = () =>
		conversationCommandContext(props.sessionId, props.requestedBy);
	const disabled = props.canManage === false || action.locked || query.isFetching || loading;
 const pendingDisabled = disabled || steers.isFetching || Boolean(steers.error);
 const managePending = (steerCommandId: string, intent: "cancel" | "retarget", onAccepted?: () => void, onFailed?: (error: unknown) => void) => {
  if (!conversationId) return;
  action.run(() => prepareSteerAction(context(), { conversationId, steerCommandId, action: intent }), onAccepted, onFailed);
 };
 const clear = () => {
  delivery.controller.clear(props.sessionId, props.queueScope);
  const remaining = pendingInputs.map(item => item.steer_command_id);
  const cancelNext = () => {
   const commandId = remaining[0];
   if (!commandId) return;
   managePending(
    commandId,
    "cancel",
    () => {
     remaining.shift();
     cancelNext();
    },
    (error) => {
     // If the failure is retryable (same_command), keep commandId at the head so Retry resumes cleanly.
     if (conversationTransportFailure(error)?.disposition === "same_command") return;
     remaining.shift();
     cancelNext();
    },
   );
  };
  if (data?.pending_count) {
   action.run(
    () => prepareQueueManagement(context(), "clear", queueBase()),
    cancelNext,
    (error) => {
     if (conversationTransportFailure(error)?.disposition === "same_command") return;
     cancelNext();
    },
   );
  } else cancelNext();
 };
	const failureText = (error: unknown) =>
		conversationTransportFailure(error)?.message ??
		"The queue changed or could not be read. Refresh and review it before acting.";
	const loadMore = async () => {
		if (!data || !lastPage?.page.next_cursor || loadingRef.current) return;
		loadingRef.current = true;
		setLoading(true);
		setReadError(undefined);
		const snapshot = data.snapshot_event_seq;
		try {
			const next = await readClient.queuePage({
				sessionId: props.sessionId,
				queueScope: props.queueScope,
				cursor: lastPage.page.next_cursor,
			});
			if (next.snapshot_event_seq !== snapshot)
				throw new Error("queue_changed");
			setTail((current) => ({
				snapshot,
				pages: [...(current?.snapshot === snapshot ? current.pages : []), next],
			}));
		} catch (error) {
			setTail(undefined);
			setReadError(failureText(error));
			void query.refetch();
		} finally {
			loadingRef.current = false;
			setLoading(false);
		}
	};
	const edit = async (row: QueueDisplayRow) => {
		if (!data || !row.can_edit || disabled || loadingRef.current) return;
		loadingRef.current = true;
		setLoading(true);
		setReadError(undefined);
		try {
			await loadQueueEditorDraft(editorState.cell, editorLoad.cell, () => readClient.queueEdit({
				sessionId: props.sessionId,
				commandId: row.command_id,
				queueScope: props.queueScope,
				expectedSnapshotEventSeq: data.snapshot_event_seq,
			}));
		} catch (error) {
			setReadError(failureText(error));
			void query.refetch();
		} finally {
			loadingRef.current = false;
			setLoading(false);
		}
	};
	const queueBase = () => ({
		queue_scope: props.queueScope,
		expected_snapshot_event_seq: data?.snapshot_event_seq ?? -1,
	});
	const runNow = (row: QueueDisplayRow) => {
		const target = data?.execution_target;
		if (
			!data ||
			row.kind !== "input" ||
			!target?.available ||
			((row.capabilities?.actions ?? capabilities) ? !(row.capabilities?.actions ?? capabilities)!.run_now.available : session?.status !== "running")
		)
			return;
		action.run(() =>
			prepareQueueRunNow(context(), {
				...queueBase(),
				target_command_id: row.command_id,
				expected_turn_id: target.expected_turn_id,
				...(target.expected_node_run_id
					? { expected_node_run_id: target.expected_node_run_id }
					: {}),
			}),
		);
	};
	const guide = (row: QueueDisplayRow) => {
		const target = data?.guide_target;
		if (
			disabled ||
			!data ||
			row.kind !== "input" ||
			!target?.available ||
			row.conversation_id !== target.conversation_id ||
			((row.capabilities?.actions ?? capabilities) ? !(row.capabilities?.actions ?? capabilities)!.guide.available : session?.status !== "running")
		)
			return;
		action.run(() =>
			prepareQueueGuide(context(), {
				...queueBase(),
				target_command_id: row.command_id,
				expected_input_item_id: row.input_item_id,
				expected_turn_id: target.expected_turn_id,
			}),
		);
	};
	const move = (
		row: QueueDisplayRow,
		neighbor: Pick<QueueDisplayRow, "command_id"> | undefined,
		direction: "up" | "down",
	) => {
		if (!neighbor) return;
		action.run(() =>
			prepareQueueManagement(context(), "move", {
				...queueBase(),
				target_command_id: row.command_id,
				...(direction === "up"
					? { before_command_id: neighbor.command_id }
					: { after_command_id: neighbor.command_id }),
			}),
		);
	};
	const save = () => {
		if (
			!editor ||
			!canReviewEdit ||
			disabled ||
			editor.source.snapshot_event_seq !== data?.snapshot_event_seq ||
			!inputDraftSummary(editor.draft, undefined, props.allowAttachments).ready
		)
			return;
		const revision = editorState.cell.get().revision;
		const submitted = editor;
		action.run(
			() =>
				prepareQueueManagement(context(), "edit", {
					queue_scope: props.queueScope,
					expected_snapshot_event_seq: submitted.source.snapshot_event_seq,
					target_command_id: submitted.source.command_id,
					input_content: draftToQueueEditInput(submitted.draft, props.allowAttachments),
				}),
			() => editorState.cell.clearIfRevision(revision, undefined),
		);
	};
	const canReviewEdit =
		editor &&
		data &&
		rows.some(
			(row) =>
				row.kind === "input" &&
				row.command_id === editor.source.command_id &&
				row.input_item_id === editor.source.input_item_id,
		);
	const hiddenNormalized = normalizedRows.length - rows.length;
	const { visibleTotal: total, hasQueue } = computeQueueDisplayCounts({
		normalizedCount,
		pendingOrdinaryCount: data?.pending_ordinary_count,
		hiddenNormalized,
		localJobCount: localJobs.length,
		pendingSteerCount: pendingInputs.length,
		retainedInputCount: retainedInputs.length,
		held,
		hasReadOnlyMore: Boolean(props.readOnlyQueue?.hasMore),
	});
	const panelVisible = shouldRenderQueuePanel({
		hasQueue,
		held,
		hasEditor: Boolean(editor),
		canManage: props.canManage !== false,
		hasInitialData: props.readOnlyQueue ? Boolean(steers.data) : Boolean(data),
		hasInitialSteerData: Boolean(steers.data),
		queueReadError,
		pageReadError,
		steerError: steers.error,
		isFetchingMoreSteers: Boolean(steers.isFetching && steers.data?.page.has_more),
		readOnly: Boolean(props.readOnlyQueue),
	});
	if (!panelVisible) {
		if (props.readOnlyQueue) return null;
		return action.feedback?.error ? (
			<InputActionFeedback action={props.canManage === false && action.feedback ? { ...action, feedback: { ...action.feedback, retry: false } } : action} />
		) : null;
	}
	const panel = (
		<section
			className="conversation-queue-panel"
			data-queue-scope={props.queueScope}
			aria-label={props.label ?? "Queued inputs"}
		>
			{hasQueue || held || queueReadError || pageReadError || steers.error ? (
				<header className="input-control-row">
					<strong>{props.label ?? "Queued inputs"}</strong>
					<span className="state-chip">{total}{props.readOnlyQueue?.hasMore ? "+" : ""}</span>
					{held && !props.readOnlyQueue ? (
						<span className="state-chip">{({ reopen: "Queue on hold · reopened", stop: "Queue on hold · Stop", kill: "Queue on hold · Kill", user: "Queue on hold" }[data?.hold?.reason?.kind ?? "user"])}</span>
					) : null}
					<div className="input-control-actions">
						{props.canManage !== false && (data || localJobs.length || pendingInputs.length) ? (
								<button
									type="button"
									className="text-button"
									disabled={(disabled && !localJobs.length) || (capabilities ? !capabilities[held ? "release" : "hold"].available : held && data?.can_release === false)}
									title={capabilities && !capabilities[held ? "release" : "hold"].available ? queueActionUnavailableText((capabilities[held ? "release" : "hold"] as { reason: string }).reason) : undefined}
									onClick={() => {
										if (!data) localHold.set(!held);
										else action.run(() => prepareQueueManagement(context(), held ? "release" : "hold", queueBase()),
											() => { localHold.set(false); void query.refetch(); }, () => { void query.refetch(); });
									}}
								>
									{held ? "Release queue" : "Hold queue"}
								</button>
						) : null}
						<details className="queue-management-menu">
							<summary className="text-button">More</summary>
							<div className="queue-management-actions">
								<button
									type="button"
									className="text-button"
									onClick={() => {
										setReadError(undefined);
										setTail(undefined);
										if (props.readOnlyQueue) props.readOnlyQueue.refresh();
										else void query.refetch();
										if (conversationId) void steers.refetch();
									}}
									disabled={query.isFetching || action.locked}
								>
									Refresh
								</button>
								{props.canManage !== false && (data || localJobs.length || pendingInputs.length) ? (
									<button type="button" className="text-button danger" disabled={!hasQueue || pendingDisabled || capabilities?.clear.available === false} title={capabilities?.clear.available === false ? queueActionUnavailableText(capabilities.clear.reason) : undefined} onClick={clear}>Clear queue</button>
								) : null}
							</div>
						</details>
					</div>
				</header>
			) : null}
			{hasQueue && props.waitingFor ? <p className="muted conversation-queue-waiting-on">Waiting for {props.waitingFor}</p> : null}
			{(queueReadError || pageReadError || steers.error) && !localJobs.some(job => job.firstFailureAt) ? (
				<p className="command-error" role="alert">
					{pageReadError ?? failureText(steers.error ?? queueReadError)}
				</p>
			) : null}
			{(!props.readOnlyQueue && !data && query.isPending) || (steers.isFetching && steers.data?.page.has_more) ? (
				<p className="muted">Loading queue…</p>
			) : null}
				{props.queueScope === "session:flow" && data?.held && data.hold?.reason?.kind === "reopen" ? <p className="muted" role="status">FlowRun queue on hold after reopen. Release it to start the queued FlowRuns.</p> : null}
				<ol className="managed-queue-list">
    {pendingInputs.map((input, index) => (
     <ConversationQueueRow key={input.steer_command_id} commandId={input.steer_command_id} position={index + 1} actions={props.canManage === false ? null : <>
      {input.status === "needs_retarget" ? <button type="button" className="text-button" disabled={pendingDisabled || input.capabilities?.actions.retarget_as_queue.available === false} title={input.capabilities?.actions.retarget_as_queue.available === false ? queueActionUnavailableText(input.capabilities.actions.retarget_as_queue.reason) : undefined} onClick={() => managePending(input.steer_command_id, "retarget")}><Play size={14} /> Send</button> : null}
      <button type="button" className="text-button danger" disabled={pendingDisabled} onClick={() => managePending(input.steer_command_id, "cancel")}><X size={14} /> Cancel</button>
     </>}>
      <OrderedInputContent parts={input.parts} compact />
      <p className="muted">{steerStatusText(input)}</p>
     </ConversationQueueRow>
    ))}
				{rows.map((row, index) => {
					const runNowAction = (row.capabilities?.actions ?? capabilities)?.run_now;
					const notice = row.kind === "input" ? noticeItems.get(row.input_item_id) : undefined;
					return (
					<ConversationQueueRow key={row.command_id} commandId={row.command_id} position={pendingInputs.length + row.effective_position} actions={props.canManage === false ? null : <>
							<button
								type="button"
								className="text-button"
								aria-label={`Move input ${row.effective_position} up`}
								disabled={disabled || (row.move_up ? !row.move_up.available : index === 0)}
							title={row.move_up?.available === false ? queueActionUnavailableText(row.move_up.reason) : undefined}
								onClick={() => move(row, row.move_up_before ? { command_id: row.move_up_before } : rows[index - 1], "up")}
							>
								<ArrowUp size={14} />
							</button>
							<button
								type="button"
								className="text-button"
								aria-label={`Move input ${row.effective_position} down`}
								disabled={disabled || (row.move_down ? !row.move_down.available : index === rows.length - 1)}
							title={row.move_down?.available === false ? queueActionUnavailableText(row.move_down.reason) : undefined}
								onClick={() => move(row, row.move_down_after ? { command_id: row.move_down_after } : rows[index + 1], "down")}
							>
								<ArrowDown size={14} />
							</button>
							{row.can_edit ? (
								<button
									type="button"
									className="text-button"
									disabled={disabled || Boolean(editor) || row.capabilities?.actions.edit.available === false}
								title={row.capabilities?.actions.edit.available === false ? queueActionUnavailableText(row.capabilities.actions.edit.reason) : undefined}
									onClick={() => void edit(row)}
								>
									<Pencil size={14} /> Edit
								</button>
							) : null}
							{row.kind === "input" && !row.preview_parts.some(part => part.type === "restart_report") ? (
								<button
									type="button"
									className="text-button"
									disabled={
										disabled ||
										((row.capabilities?.actions ?? capabilities) ? !(row.capabilities?.actions ?? capabilities)!.guide.available : session?.status !== "running" || !data?.guide_target?.available || data.guide_target.conversation_id !== row.conversation_id)
									}
									title={(row.capabilities?.actions ?? capabilities)?.guide.available === false ? queueActionUnavailableText(((row.capabilities?.actions ?? capabilities)!.guide as { reason: string }).reason) : "Use this queued message to guide the current task at its next model request."}
									onClick={() => guide(row)}
								>
									<CornerDownRight size={14} /> Guide
								</button>
							) : null}
							{row.kind === "input" ? (
								<button
									type="button"
									className="text-button"
									disabled={
										disabled ||
										(runNowAction ? !runNowAction.available : session?.status !== "running" || !data?.execution_target?.available)
									}
									title={runNowAction?.available === false ? queueActionUnavailableText(runNowAction.reason) : "Stop current work and execute this queued input. Other queued inputs keep their order."}
									onClick={() => runNow(row)}
								>
									<Play size={14} /> Run now
								</button>
							) : null}
							<button
								type="button"
								className="text-button danger"
								disabled={disabled}
								onClick={() =>
									action.run(() =>
										prepareQueueManagement(context(), "cancel", {
											...queueBase(),
											target_command_id: row.command_id,
										}),
									)
								}
							>
								<X size={14} /> Cancel
							</button>
					</>}>
								{row.kind === "input" ? (
									<>
										{notice?.kind === "runtime_notice" || notice?.kind === "agent_spawn_result" ? <span className="muted" data-testid="queue-notice-sources"><RuntimeNoticeSummary notice={notice} includeSourceCount /></span> : null}
										<OrderedInputContent parts={row.preview_parts} compact />
 {row.preview_parts.some(part => part.type === "restart_report") ? <p className="muted" data-guide-refusal="restart_report_requires_new_turn">{REPORT_GUIDE_REFUSAL}</p> : null}
										{row.preview_truncated ? (
											<span className="muted">
												{props.readOnlyQueue || !row.can_edit ? "Preview shortened." : "Preview shortened. Edit opens the full input."}
											</span>
										) : null}
										{!props.readOnlyQueue && !row.can_edit && "edit_unavailable_reason" in row && row.edit_unavailable_reason ? (
											<span className="muted" data-testid="queue-edit-unavailable">{row.edit_unavailable_reason}</span>
										) : null}
									</>
								) : (
									<>
										<strong>FlowRun</strong>
										<p>{row.graph_id}</p>
										{row.graph_snapshot_id ? (
											<span className="muted">
												Confirmed version: {row.graph_snapshot_id}
											</span>
										) : null}
									</>
								)}
					</ConversationQueueRow>
					);
				})}
				{retainedInputs.map((input, index) => (
					<ConversationQueueRow key={input.job.id} commandId={input.commandId} position={pendingInputs.length + Math.max(0, normalizedCount - hiddenNormalized) + index + 1} actions={null}>
						<DraftInputPreview draft={input.job.draft} />
						<span className="muted" role="status">Sent · Updating…</span>
					</ConversationQueueRow>
				))}
				<PendingSendQueue allowAttachments={props.allowAttachments} canManage={props.canManage} sessionId={props.sessionId} queueScope={props.queueScope} jobs={localJobs} controller={delivery.controller} offset={pendingInputs.length + Math.max(0, normalizedCount - hiddenNormalized) + retainedInputs.length} paused={session?.status !== "running"} />
			</ol>
			{props.readOnlyQueue?.hasMore ? <p className="muted">More retained inputs are outside this conversation page.</p> : null}
			{lastPage?.page.has_more ? (
				<button
					type="button"
					className="text-button"
					disabled={loading || query.isFetching}
					onClick={() => void loadMore()}
				>
					Load more queued inputs
				</button>
			) : null}
			{props.canManage !== false && editor ? (
				<form
					className="queue-full-editor"
					onSubmit={(event) => {
						event.preventDefault();
						save();
					}}
				>
					<strong>Edit queued input</strong>
					<OrderedInputEditor draftScope={props.queueScope} allowAttachments={props.allowAttachments} sessionId={props.sessionId}
						value={editor.draft}
						externalUploads
						onChange={(draft) => {
							const current = editorState.cell.get().value;
							if (current) editorState.cell.set({ ...current, draft },
								current.draft.id !== draft.id || current.draft.parts !== draft.parts);
						}}
						onSubmit={save}
						uploadImage={(image, signal, cancelToken) =>
							uploadConversationImage({ sessionId: props.sessionId, image, signal, cancelToken })
						}
						placeholder="Edit this queued input"
						disabled={action.locked}
					/>
					{data &&
					editor.source.snapshot_event_seq !== data.snapshot_event_seq ? (
						<p className="muted">
							The queue has changed. Your draft is preserved. Review the current
							list before saving.
							{canReviewEdit ? (
								<button
									type="button"
									className="text-button"
									disabled={disabled}
									onClick={() =>
										setEditor((current) =>
											current
												? {
														...current,
														source: {
															...current.source,
															snapshot_event_seq: data.snapshot_event_seq,
														},
													}
												: current,
										)
									}
								>
									Use reviewed queue state
								</button>
							) : (
								" This input is no longer on the loaded queue page."
							)}
						</p>
					) : null}
					<div className="input-control-actions">
						<button
							type="submit"
							className="primary-button"
							disabled={
								disabled ||
								!canReviewEdit ||
								!inputDraftSummary(editor.draft, undefined, props.allowAttachments).ready ||
								editor.source.snapshot_event_seq !== data?.snapshot_event_seq
							}
						>
							Save queued input
						</button>
						<button
							type="button"
							className="text-button"
							disabled={action.locked}
							onClick={() => setEditor(undefined)}
						>
							Discard edit
						</button>
					</div>
				</form>
			) : null}
			<InputActionFeedback action={props.canManage === false && action.feedback ? { ...action, feedback: { ...action.feedback, retry: false } } : action} />
		</section>
	);
	return props.collapsed ? (
		<details className="session-graph-queue" open={held || undefined}>
			<summary>{props.label ?? "Queued inputs"}</summary>
			{panel}
		</details>
	) : panel;
}
