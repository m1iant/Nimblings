import { ConversationHeader } from "./conversationHeader";
import { currentConversationWork, delegationSourceName } from "./conversationTurnSource";
import { RelativeTime } from "../components/relativeTime";
import { type ConversationInputEntry, ConversationInputsNavigator } from "./input/conversationInputsNavigator";
import { useConversationVisitFacts } from "./conversationVisitFacts";
import { IdentityAvatar } from "../identityAvatar";
import { AgentAvatarPicker } from "../settings/agentAvatarPicker";
import {
	memo,
	useCallback,
	useDeferredValue,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
	useContext,
} from "react";
import { type ConversationPageDTO, type ConversationTurnSummaryDTO, type OperationDTO } from "../../server";
import { type ConversationReadScope } from "../data/readClient";
import { type WebTab } from "../navigation/tab";
import { InterruptCleanupControl } from "../sessions/interruptCleanupControl";
import { ConversationInterruptButton } from "./conversationInterruptButton";
import { CaptainTurnControls } from "./captainTurnControls";
import { ConversationInputComposer } from "./input/conversationInputComposer";
import { IMMEDIATE_SEND_GRACE_MS, useImmediateConversationInputs } from "./input/conversationSendPresentation";
import { useAcceptedConversationInputs } from "./input/useConversationInputStore";
import { inputDraftSummary } from "./input/orderedInputDraft";
import { acceptedInputMatchesItem } from "./input/acceptedConversationInput";
import { ConversationQueuePanel, useConversationQueue } from "./input/conversationQueuePanel";
import { SessionExecutionNotice, useSessionExecutionState } from "../sessions/sessionExecutionControl";
import { ConversationNoticesAwaiting } from "../sessions/sessionStopControls";
import { useConversationItemFocus } from "./conversationItemFocus";
import { openAgentExecutionTab, openOperationTab } from "../navigation/openTab";
import {
	OptimisticConversationInputRow,
	ConversationToolInvocationRow,
	createOptimisticConversationInput,
	mergeOptimisticConversationInputs,
	type OptimisticConversationInput,
	optimisticConversationInputAcknowledged,
	readStoredOptimisticConversationInputs,
	writeStoredOptimisticConversationInputs,
} from "./pageConversationTranscript";
import {
	buildConversationTranscript,
	groupConversationSegments,
	type ConversationTranscriptFilter,
	guardRejectionsRepaired,
} from "./conversationTranscriptEntries";
import { ConversationItemRow } from "./conversationItemRow";
import { PageListedQuestionsContext } from "./conversationPageListedQuestionsContext";
import { ConversationTurnLifecycleRow } from "./conversationTurnLifecycleRow";
import { ConversationStreamingMessageRow } from "./conversationStreamingMessageRow";
import { InputRequestAnswerForm } from "../flowRuns/flowRunInput";
import {
	BlockedAINodeList,
	ConversationRoomNotice,
	roomComposerPlaceholder,
	showNodeInGraphTab,
} from "../graphs/blockedAINodes";
import { displayActorKind, displayNimblingName } from "./conversationLabels";
import { displayStatusText } from "../components/statusText";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { queryClient } from "../data/queryClient";
import { isTerminalConversationTurn, isActiveTurn, mergedConversationInputRequests } from "./conversationStatus";
import { AgentModelBadge } from "../settings/agentModelBadge";
import { ConversationHostedSearchRow } from "./conversationHostedSearch";
import { ConversationNetworkFailureLine } from "./input/conversationNetworkFailure";
import { conversationWindowMemory, rememberConversationWindow } from "./conversationHistory";
import { SessionGraphQueue, CaptainComposer } from "./input/conversationInputArea";
import {
	AgentMessageComposer,
	agentMessageDraftScope,
	teammateFirstMessageDraftScope,
	shouldPresentAgentSendImmediately,
} from "./input/agentMessageComposer";
import { InputStoreContext, inputStateKey } from "./input/conversationInputProvider";
import { readStoredComposerDraft, textDraftStorageKey } from "./input/draftStorage";
import {
	clearComposerDraft,
	findOrphanNodeDraftSources,
	restorePreservedDraft,
	transferComposerDraft,
	type ComposerDraftAddress,
} from "./input/composerDraftTransfer";

export function canAttachReportInTeammateComposer(input: {
	actorKind?: string;
	hasActiveDelegatedTurn: boolean;
}): boolean {
	return input.actorKind === "teammate" && !input.hasActiveDelegatedTurn;
}
import { SessionBackgroundContext } from "../sessions/sessionBackgroundContext";
import { backgroundRowsForOwner, type BackgroundWorkRowVM } from "../sessions/sessionBackground";
import { formatLocalTime } from "../components/timeFormat";
import "../session-background.css";




/**
 * Rows that can anchor the reader's position: the direct rows of the viewport,
 * and for an AINode visit the content row inside its wrapper, since the visit
 * label moves to an older row when history pages in.
 */
export function transcriptAnchorCandidates(list: HTMLElement): HTMLElement[] {
	return (Array.from(list.children) as HTMLElement[]).map((row) =>
		row.classList.contains("conversation-segment-row") ? ((row.lastElementChild as HTMLElement | null) ?? row) : row);
}

/** A reading position: the row element, which stays mounted while history pages in. */
export type TranscriptAnchor = { element: HTMLElement; top: number };


export function SessionBackgroundSummary(props: { conversationId: string; teammateId?: string }) {
	const context = useContext(SessionBackgroundContext);
	const [choiceIds, setChoiceIds] = useState<string[]>([]);
	if (!context) return null;
	const choices = context.model.rows.filter(row => !row.history && choiceIds.includes(row.id));
	const own = backgroundRowsForOwner(context.model, props.conversationId);
	const delegated = props.teammateId ? context.model.rows.filter(row => !row.history && row.kind === "spawn" && row.fromCaptain && row.executorTeammateId === props.teammateId && row.recipient?.conversation_id !== props.conversationId) : [];
	const sections: Array<{ text: string; rows: BackgroundWorkRowVM[] }> = [];
	const unknownCommands = own.filter(row => row.kind === "shell" && row.process!.state === "unknown" && row.process!.end_reason === "host_restart");
	const commands = own.filter(row => row.kind === "shell" && (row.process!.state !== "unknown" || row.process!.end_reason !== "host_restart"));
	const reminders = own.filter(row => row.kind === "reminder").sort((a, b) => a.reminder!.due_at.localeCompare(b.reminder!.due_at));
	const tasks = own.filter(row => row.kind === "spawn"), flowRuns = own.filter(row => row.kind === "flow"), notices = own.filter(row => row.kind === "notice");
	if (commands.length) sections.push({ text: `${commands.length} command${commands.length === 1 ? "" : "s"} ${commands.every(row => ["running", "starting"].includes(row.process!.state)) ? "running" : commands.length === 1 ? "needs attention" : "need attention"}`, rows: commands });
	if (unknownCommands.length) sections.push({ text: `${unknownCommands.length} command outcome${unknownCommands.length === 1 ? "" : "s"} unknown`, rows: unknownCommands });
	if (reminders.length) sections.push({ text: `${reminders.length} reminder${reminders.length === 1 ? "" : "s"} · next ${formatLocalTime(reminders[0].reminder!.due_at)}`, rows: reminders });
	if (tasks.length) sections.push({ text: `${tasks.length} background task${tasks.length === 1 ? "" : "s"}`, rows: tasks });
	if (flowRuns.length) sections.push({ text: `${flowRuns.length} background FlowRun${flowRuns.length === 1 ? "" : "s"}`, rows: flowRuns });
	if (notices.length) {
		// The composer already explains when reopened results will be delivered.
		const detail = notices[0].notice?.reasons[0]?.kind === "reopen" ? "" : ` · ${notices[0].status}`;
		sections.push({ text: `${notices.length} result${notices.length === 1 ? "" : "s"} ${notices.some(row => row.notice?.state === "exhausted") ? notices.length === 1 ? "needs attention" : "need attention" : "waiting"}${detail}`, rows: notices });
	}
	if (delegated.length) sections.push({ text: `${delegated.length} task${delegated.length === 1 ? "" : "s"} from Captain`, rows: delegated });
	if (!sections.length) return null;
	const reveal = (row: BackgroundWorkRowVM) => { setChoiceIds([]); context.revealBackgroundItem(row.id); };
	return <section className="session-background-summary" data-testid="session-background-summary" aria-label="This conversation's background work">
		<div className="background-summary-parts">{sections.map(section => <button key={section.rows[0].kind + section.text} type="button" className="text-button" onClick={() => section.rows.length === 1 ? reveal(section.rows[0]) : setChoiceIds(section.rows.map(row => row.id))}>{section.text}</button>)}</div>
		{choices.length ? <div className="background-summary-choices"><span>Show in Background:</span><ul>{choices.map(row => <li key={row.id}><button type="button" className="text-button" onClick={() => reveal(row)}>{row.label}</button></li>)}</ul><button type="button" className="text-button" onClick={() => setChoiceIds([])}>Close</button></div> : null}
	</section>;
}



export function ConversationView(props: {
	currentConversation?: ConversationPageDTO;
	onReturnLatest?: () => void;
	historyMemoryKey?: string;
	onLoadOlder?: () => void;
	historyLoading?: boolean;
	historyError?: string;
	beforePrependRef?: { current: () => void };
	sessionId: string;
	conversation: ConversationPageDTO;
	openTab: (tab: WebTab) => void;
	runtimeOperations?: OperationDTO[];
	transcriptFilter?: ConversationTranscriptFilter;
	showComposer?: boolean;
	metadataInParent?: boolean;
	showHeader?: boolean;
	headerActions?: ReactNode;
	header?: { title: string; details: ReactNode };
	readStateUncertain?: boolean;
	ownerActorName?: string;
	/** Offers the top bar's Messages list; its reads use this scope. */
	inputNavigation?: { scope?: ConversationReadScope };
}) {
	return (
		<ConversationViewIdentityOwner
			key={props.historyMemoryKey ?? conversationViewIdentityKey(
				props.sessionId,
				props.conversation.conversation_id,
			)}
			{...props}
		/>
	);
}

export function conversationViewIdentityKey(
	sessionId: string,
	conversationId: string,
): string {
	return JSON.stringify([sessionId, conversationId]);
}

const ConversationViewIdentityOwner = memo(function ConversationViewIdentityOwner(props: {
	currentConversation?: ConversationPageDTO;
	onReturnLatest?: () => void;
	historyMemoryKey?: string;
	onLoadOlder?: () => void;
	historyLoading?: boolean;
	historyError?: string;
	beforePrependRef?: { current: () => void };
	sessionId: string;
	conversation: ConversationPageDTO;
	openTab: (tab: WebTab) => void;
	runtimeOperations?: OperationDTO[];
	transcriptFilter?: ConversationTranscriptFilter;
	showComposer?: boolean;
	metadataInParent?: boolean;
	showHeader?: boolean;
	headerActions?: ReactNode;
	header?: { title: string; details: ReactNode };
	readStateUncertain?: boolean;
	ownerActorName?: string;
	/** Offers the top bar's Messages list; its reads use this scope. */
	inputNavigation?: { scope?: ConversationReadScope };
}) {
	const runtimeOperationsById = useMemo(
		() => new Map(props.runtimeOperations?.map(operation => [operation.operation_id, operation])),
		[props.runtimeOperations],
	);
	const currentConversation = props.currentConversation ?? props.conversation;
	const sessionPageQuery = useReadQuery(qk.session(props.sessionId), ({ readClient }) =>
		readClient.sessionPage(props.sessionId),
	);
	const sessionExecution = useSessionExecutionState(props.sessionId);
	const conversationOwner = props.conversation.conversation.owner;
	const conversationQueueScope = `conversation:${props.conversation.conversation_id}`;
	const isUnifiedNamedAgent =
		conversationOwner.kind === "actor" &&
		(conversationOwner.actor_kind === "teammate" || conversationOwner.actor_kind === "nimbling");
	const showConversationQueuePanel =
		conversationOwner.kind === "actor" &&
		props.conversation.conversation.status === "open" &&
		props.conversation.conversation.accepts_messages !== false &&
		(conversationOwner.actor_kind === "captain" ||
			isUnifiedNamedAgent ||
			Boolean(currentConversation.room) ||
			Boolean(currentConversation.input_capabilities));
	const conversationQueueQuery = useConversationQueue(
		props.sessionId,
		conversationQueueScope,
		showConversationQueuePanel,
	);
	const sessionQueueHeld =
		sessionPageQuery.displayData?.status === "ok" &&
		Boolean(
			sessionPageQuery.displayData.held_queues?.some(
				(held) => held.queue_scope === conversationQueueScope,
			),
		);
	const conversationQueueHeld = Boolean(conversationQueueQuery.data?.held || sessionQueueHeld);
	const activeDelegatedTurn =
		!currentConversation.room && isUnifiedNamedAgent
			? currentConversation.recent_turns.find(
					(turn) =>
						Boolean(turn.delegation) &&
						isActiveTurn(turn.status) &&
						turn.status !== "paused" &&
						turn.status !== "queued",
				)
			: undefined;
	const agentImmediatePresentation =
		!activeDelegatedTurn &&
		shouldPresentAgentSendImmediately({
			conversation: currentConversation,
			sessionStatus: sessionExecution?.status,
			queueHeld: conversationQueueHeld,
		});
	const aiNodeImmediatePresentation =
		Boolean(
			currentConversation.room &&
				currentConversation.room.state !== "working" &&
				currentConversation.room.state !== "interrupting",
		) &&
		(!sessionExecution?.status || sessionExecution.status === "running") &&
		!conversationQueueHeld &&
		!currentConversation.retryable_interrupted_turn_id &&
		!currentConversation.pending_resume &&
		currentConversation.queued_inputs.length === 0 &&
		!currentConversation.has_more_queued_inputs;
	const modelReadOnly = Boolean(props.transcriptFilter) && !currentConversation.recent_turns.some((turn) =>
		(!props.transcriptFilter?.turnId || turn.turn_id === props.transcriptFilter.turnId) && isActiveTurn(turn.status));
	const [localOptimisticInputs, setLocalOptimisticInputs] = useState<
		OptimisticConversationInput[]
	>(() =>
		props.transcriptFilter?.turnId ? [] : readStoredOptimisticConversationInputs(
			props.sessionId,
			props.conversation.conversation_id,
		),
	);
	// Messages sent from this page's agent box that the server applied or routed into the node:
	// shown in the transcript until the read confirms them, never in a queue.
	const [agentSentInputs, setAgentSentInputs] = useState<OptimisticConversationInput[]>([]);
	const accepted = useAcceptedConversationInputs();
	// A send the server applied at once belongs in the transcript, even when the page expected a queue.
	const acceptedInline = accepted.inputs.filter(input => (input.job.immediatePresentation || input.commandStatus === "applied") &&
		input.job.sessionId === props.sessionId && input.job.target.conversationId === props.conversation.conversation_id &&
		input.commandStatus !== "queued" && !currentConversation.queued_inputs.some(queued => acceptedInputMatchesItem(input, queued.item)));
	const acceptedInlineIds = new Set(acceptedInline.map(input => input.job.id));
	const immediate = useImmediateConversationInputs(props.sessionId, props.conversation.conversation_id);
	const optimisticInputs = props.transcriptFilter?.turnId ? [] : mergeOptimisticConversationInputs([
		...acceptedInline.map(input => ({ kind: "conversation_input" as const, inputId: `optimistic-input-${input.job.id}`,
			clientCommandId: input.job.id, text: inputDraftSummary(input.job.draft).optimisticText, submittedAt: input.job.createdAt,
			acceptedCommandId: input.commandId, acceptedItemId: input.itemId })),
		...immediate.visible,
		...agentSentInputs,
		...localOptimisticInputs,
	]);
	const [optimisticClock, setOptimisticClock] = useState(Date.now());
	useEffect(() => {
		const nextExpiry = optimisticInputs.map(input => (input.submittedAt ?? 0) + IMMEDIATE_SEND_GRACE_MS).filter(expiry => expiry > Date.now()).sort((a, b) => a - b)[0];
		if (nextExpiry === undefined) return;
		const timer = setTimeout(() => {
			const now = Date.now();
			setOptimisticClock(now);
			setLocalOptimisticInputs(current => current.filter(input => (input.submittedAt ?? 0) + IMMEDIATE_SEND_GRACE_MS > now));
		}, Math.max(1, nextExpiry - Date.now() + 1));
		return () => clearTimeout(timer);
	}, [optimisticInputs]);
	// A refreshed history renders at lower priority than typing: the input box never waits for it.
	const deferredConversation = useDeferredValue(props.conversation);
	// The pending row gives way only to what is drawn: while the history drawn is a step behind,
	// the row stays, so the message never disappears for a frame. A view filtered to other Turns
	// never draws it, so there the latest read is enough.
	const filteredView = Boolean(props.transcriptFilter?.turnId);
	const acknowledgedInputIds = optimisticInputs
		.filter((input) =>
			optimisticConversationInputAcknowledged(input, deferredConversation, false) ||
			(filteredView && optimisticConversationInputAcknowledged(input, currentConversation, false)),
		)
		.map((input) => input.inputId);
	const acknowledgementKey = acknowledgedInputIds.join("\0");
	useEffect(() => {
		if (!acknowledgementKey) return;
		const ids = acknowledgementKey.split("\0");
		const acknowledged = new Set(ids);
		setLocalOptimisticInputs((current) =>
			current.filter((input) => !acknowledged.has(input.inputId)),
		);
		immediate.set(inputs => inputs.filter(input => !acknowledged.has(input.inputId)));
		setAgentSentInputs((current) => current.filter((input) => !acknowledged.has(input.inputId)));
	}, [acknowledgementKey, immediate.set]);
	const inputStore = useContext(InputStoreContext);
	const [preservedDraft, setPreservedDraft] = useState<{ source: ComposerDraftAddress; label: string } | null>(null);
	const previousRoomRef = useRef<{
		sessionId: string;
		conversationId: string;
		nodeRunId?: string;
		nodeLabel?: string;
	}>({
		sessionId: props.sessionId,
		conversationId: props.conversation.conversation_id,
		nodeRunId: currentConversation.room?.node_run_id,
		nodeLabel: currentConversation.room?.node_label,
	});
	useEffect(() => {
		const prev = previousRoomRef.current;
		const nextNodeRunId = currentConversation.room?.node_run_id;
		const nextNodeLabel = currentConversation.room?.node_label;
		previousRoomRef.current = {
			sessionId: props.sessionId,
			conversationId: props.conversation.conversation_id,
			nodeRunId: nextNodeRunId,
			nodeLabel: nextNodeLabel,
		};
		if (prev.sessionId !== props.sessionId || prev.conversationId !== props.conversation.conversation_id) {
			setPreservedDraft(null);
		}
		if (!inputStore) return;
		const sources: Array<{ source: ComposerDraftAddress; label: string }> = [];
		if (
			prev.sessionId === props.sessionId &&
			prev.conversationId === props.conversation.conversation_id &&
			prev.nodeRunId &&
			prev.nodeRunId !== nextNodeRunId
		) {
			const aiNodeScope = inputStateKey(
				props.sessionId,
				"composer",
				"ainode",
				props.conversation.conversation_id,
				prev.nodeRunId,
			);
			sources.push({
				source: {
					sessionId: props.sessionId,
					scope: aiNodeScope,
					legacyTextKey: `nimblings:nodeReplyText:${aiNodeScope}`,
				},
				label: prev.nodeLabel ?? "previous graph step",
			});
		}
		for (const orphan of findOrphanNodeDraftSources(
			props.sessionId,
			props.conversation.conversation_id,
			nextNodeRunId,
		)) {
			if (!sources.some((entry) => entry.source.scope === orphan.scope)) {
				sources.push({ source: orphan, label: "previous graph step" });
			}
		}
		if (!sources.length) return;
		const primary = sources[0];
		if (!primary) return;
		const { source, label } = primary;
		if (nextNodeRunId) {
			const cell = inputStore.cell(source.scope, () =>
				readStoredComposerDraft(source.scope, {
					sessionId: source.sessionId,
					legacyTextKey: source.legacyTextKey,
				}),
			);
			if (!inputDraftSummary(cell.get().value).empty) {
				setPreservedDraft({ source, label });
			}
			return;
		}
		const targetScope = agentMessageDraftScope(props.sessionId, props.conversation.conversation_id);
		const result = transferComposerDraft({
			store: inputStore,
			source,
			target: {
				sessionId: props.sessionId,
				scope: targetScope,
				legacyTextKey: textDraftStorageKey(targetScope),
			},
		});
		if (result.kind === "preserved") {
			setPreservedDraft({ source, label });
		}
	}, [currentConversation.room?.node_run_id, currentConversation.room?.node_label, inputStore, props.sessionId, props.conversation.conversation_id]);
	const ownerTeammateId =
		currentConversation.conversation.owner.kind === "actor"
			? currentConversation.conversation.owner.teammate_id
			: undefined;
	useEffect(() => {
		if (!inputStore || !ownerTeammateId) return;
		const firstScope = teammateFirstMessageDraftScope(props.sessionId, ownerTeammateId);
		const source: ComposerDraftAddress = {
			sessionId: props.sessionId,
			scope: firstScope,
			legacyTextKey: textDraftStorageKey(firstScope),
		};
		const cell = inputStore.cell(firstScope, () =>
			readStoredComposerDraft(firstScope, { sessionId: props.sessionId, legacyTextKey: source.legacyTextKey }),
		);
		const check = () => {
			if (!inputDraftSummary(cell.get().value).empty) {
				setPreservedDraft({ source, label: "unsent first message" });
			}
		};
		check();
		return cell.subscribe(check);
	}, [inputStore, ownerTeammateId, props.sessionId]);
	const latestNodeTurn = [...currentConversation.recent_turns].reverse().find((turn) => turn.node_ref && turn.node_run_id);
	// An anonymous AINode's conversation is named after its node, not after its Actor kind.
	const graphNodeLabel = props.conversation.conversation.graph_ai_node_target
		? currentConversation.room?.node_label ?? latestNodeTurn?.node_ref?.node_label : undefined;
	const agentSentIds = new Set(agentSentInputs.map((input) => input.clientCommandId));
	const visibleOptimisticInputs = optimisticInputs.filter(
		(input) => !acknowledgedInputIds.includes(input.inputId) && (acceptedInlineIds.has(input.clientCommandId) || agentSentIds.has(input.clientCommandId) || (input.submittedAt ?? 0) + IMMEDIATE_SEND_GRACE_MS > optimisticClock),
	);
	useEffect(() => {
		if (props.transcriptFilter?.turnId) return;
		writeStoredOptimisticConversationInputs(
			props.sessionId,
			props.conversation.conversation_id,
			visibleOptimisticInputs,
		);
	}, [
		props.transcriptFilter?.turnId,
		props.sessionId,
		props.conversation.conversation_id,
		visibleOptimisticInputs,
	]);
	const pendingInputRequests = useMemo(
		() => mergedConversationInputRequests(currentConversation),
		[currentConversation],
	);
	const transcript = useMemo(() => buildConversationTranscript(
		{ ...deferredConversation, pending_input_requests: pendingInputRequests },
		props.transcriptFilter,
	), [deferredConversation, pendingInputRequests, props.transcriptFilter]);
	const visitFacts = useConversationVisitFacts(props.sessionId, transcript);
	// A Guard rejection followed by a repair attempt of the same node reads as a step, not a failure.
	const repairedTurnIds = useMemo(() => guardRejectionsRepaired(deferredConversation.recent_turns), [deferredConversation.recent_turns]);
	// Display ownership follows the history actually drawn, not the newest read.
	const renderedInputs = useMemo(() => transcript.flatMap(entry => entry.kind === "item" ? [entry.item] : []), [transcript]);
	const representedInputs = useMemo(() => {
		const byId = new Map(renderedInputs.map(item => [item.item_id, item]));
		// A held transcript can omit the latest Turn that adopted an input.
		// Queue and accepted-input state must still see that current fact.
		for (const turn of currentConversation.recent_turns) {
			for (const item of [turn.input_item, ...turn.items, ...(turn.applied_inputs ?? [])]) {
				if (item) byId.set(item.item_id, item);
			}
		}
		return [...byId.values()];
	}, [renderedInputs, currentConversation.recent_turns]);
	const pageRef = useRef<HTMLDivElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const savedScroll = props.historyMemoryKey ? conversationWindowMemory.get(props.historyMemoryKey) : undefined;
	const initialScrollRef = useRef(savedScroll);
	const followRef = useRef(savedScroll?.follow ?? true);
	const outerFollowRef = useRef(!savedScroll?.viewed);
	const scrollPositionRef = useRef<{ top: number; height: number; viewport: number } | undefined>(undefined);
	const recordScrollPosition = useCallback(() => {
		const list = listRef.current;
		if (list) scrollPositionRef.current = { top: list.scrollTop, height: list.scrollHeight, viewport: list.clientHeight };
	}, []);
	const followTail = useCallback(() => {
		const list = listRef.current;
		if (!list) return;
		list.scrollTop = list.scrollHeight;
		if (!list.querySelector(".questionnaire-form")) { recordScrollPosition(); return; }
		// At a questionnaire, keep the first visible line whole instead of cutting
		// through the preceding reply. This stays within the 48px tail-follow zone.
		const top = list.getBoundingClientRect().top;
		for (const paragraph of Array.from(list.querySelectorAll(".message-content p"))) {
			const box = paragraph.getBoundingClientRect();
			if (box.top >= top || box.bottom <= top) continue;
			const text = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
			let clippedTop = top;
			for (let node = text.nextNode(); node; node = text.nextNode()) {
				const range = document.createRange(); range.selectNodeContents(node);
				for (const line of Array.from(range.getClientRects())) {
					if (line.top < top && line.bottom > top) clippedTop = Math.min(clippedTop, line.top);
				}
			}
			const shift = top - clippedTop + 2;
			if (clippedTop < top && shift < 48) list.scrollTop -= shift;
			break;
		}
		recordScrollPosition();
	}, [recordScrollPosition]);
	const revealLatestRef = useRef<() => void>(() => {});
	const pendingAnchorRef = useRef<TranscriptAnchor | undefined>(undefined);
	const visibleAnchorRef = useRef<TranscriptAnchor | undefined>(undefined);
	const [readingHistory, setReadingHistory] = useState(savedScroll?.follow === false);
	// A Messages entry being located: earlier history is read, one step at a time, until its row is on the page.
	// `cursor` is where the last read for it continued from: a read that does not move it means the history ends.
	const [jumpTarget, setJumpTarget] = useState<{ entry: ConversationInputEntry; cursor?: string }>();
	const [jumpNotice, setJumpNotice] = useState<string>();
	// Parent-page scrolling must not be treated as transcript content growth.
	// Keep anchors relative to this scroll viewport, not the browser viewport.
	const captureVisibleAnchor = useCallback(() => {
		const list = listRef.current;
		if (!list) return;
		const top = list.getBoundingClientRect().top;
		const child = transcriptAnchorCandidates(list).find((candidate) =>
			candidate.getBoundingClientRect().bottom > top + 1);
		visibleAnchorRef.current = child ? {element: child, top: child.getBoundingClientRect().top - top} : undefined;
	}, []);
	const restoreVisibleAnchor = useCallback(() => {
		const list = listRef.current;
		const anchor = visibleAnchorRef.current;
		const element = list && anchor && list.contains(anchor.element) ? anchor.element : undefined;
		if (list && anchor && element)
			list.scrollTop += element.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.top;
	}, []);
	const jumpHighlight = useRef<{ element: HTMLElement; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
	useEffect(() => () => { if (jumpHighlight.current) { clearTimeout(jumpHighlight.current.timer); jumpHighlight.current.element.classList.remove("conversation-jump-target"); } }, []);
	const revealHistoryElement = useCallback((element: HTMLElement) => {
		const list = listRef.current;
		if (!list) return;
		followRef.current = false;
		outerFollowRef.current = false;
		setReadingHistory(true);
		list.scrollTop += element.getBoundingClientRect().top - list.getBoundingClientRect().top - 12;
		captureVisibleAnchor();
		if (!element.hasAttribute("tabindex")) element.setAttribute("tabindex", "-1");
		element.focus({ preventScroll: true });
		if (jumpHighlight.current) { clearTimeout(jumpHighlight.current.timer); jumpHighlight.current.element.classList.remove("conversation-jump-target"); }
		element.classList.add("conversation-jump-target");
		jumpHighlight.current = { element, timer: setTimeout(() => element.classList.remove("conversation-jump-target"), 1500) };
	}, [captureVisibleAnchor]);
	const toolFocus = useConversationItemFocus({ sessionId: props.sessionId, conversation: props.conversation, transcript, listRef, historyLoading: props.historyLoading, historyError: props.historyError, onLoadOlder: props.onLoadOlder, reveal: revealHistoryElement });
	// biome-ignore lint/correctness/useExhaustiveDependencies: Each transcript commit may have brought the target's row.
	useEffect(() => {
		if (!jumpTarget) return;
		const list = listRef.current;
		if (!list) return;
		const element = list.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(jumpTarget.entry.itemId)}"]`);
		if (element) {
			setJumpTarget(undefined);
			revealHistoryElement(element);
			return;
		}
		// The target is in the data read but its row lags a render behind (the transcript is deferred): wait for it.
		const heldTurn = props.conversation.recent_turns.find((turn) => turn.turn_id === jumpTarget.entry.turnId);
		const itemId = jumpTarget.entry.itemId;
		if (heldTurn && [heldTurn.input_item, ...(heldTurn.applied_inputs ?? [])].some((item) => item?.item_id === itemId)) {
			if (!transcript.some((entry) => entry.id === itemId)) return;
			setJumpTarget(undefined);
			setJumpNotice("That message is not shown in this view.");
			return;
		}
		if (props.historyLoading) return;
		const oldest = props.conversation.recent_turns[0];
		const cursor = `${oldest?.turn_ordinal}:${oldest?.earlier_items?.before_item_ordinal ?? ""}:${props.conversation.next_before_turn_ordinal ?? ""}`;
		if (props.historyError || !props.conversation.has_older_turns || cursor === jumpTarget.cursor) {
			setJumpTarget(undefined);
			setJumpNotice(props.historyError ? "Could not read earlier history to find that message." : "That message is not in this conversation's history.");
			return;
		}
		props.onLoadOlder?.();
		setJumpTarget((current) => current && { ...current, cursor });
	}, [jumpTarget, transcript, props.historyLoading, props.historyError, props.conversation.has_older_turns, props.conversation.recent_turns]);
	const jumpToInput = useCallback((entry: ConversationInputEntry) => {
		setJumpNotice(undefined);
		setJumpTarget({ entry });
	}, []);
	if (props.beforePrependRef) props.beforePrependRef.current = () => {
		const list = listRef.current;
		if (!list) return;
		const top = list.getBoundingClientRect().top;
		const child = transcriptAnchorCandidates(list).find((candidate) =>
			candidate.getBoundingClientRect().bottom > top + 1);
		// This one-commit anchor also covers the loading notice disappearing
		// above the viewport. Persistent resize anchors remain viewport-relative.
		if (child) pendingAnchorRef.current = {element: child, top: child.getBoundingClientRect().top};
	};
	useLayoutEffect(() => {
		const list = listRef.current;
		const anchor = pendingAnchorRef.current;
		if (!list || !anchor) return;
		pendingAnchorRef.current = undefined;
		if (list.contains(anchor.element)) list.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top;
		captureVisibleAnchor();
	});
	const optimisticLayoutKey = visibleOptimisticInputs.map(input => input.inputId).join("\0");
	// biome-ignore lint/correctness/useExhaustiveDependencies: A transcript commit changes the DOM height even though the anchor callbacks are stable.
	useLayoutEffect(() => {
		const list = listRef.current;
		if (!list) return;
		if (followRef.current && !pendingAnchorRef.current) followTail();
		else restoreVisibleAnchor();
		captureVisibleAnchor();
	}, [transcript, optimisticLayoutKey, captureVisibleAnchor, restoreVisibleAnchor, followTail]);
	useLayoutEffect(() => {
		const list = listRef.current;
		const initialScroll = initialScrollRef.current;
		if (list && initialScroll && !initialScroll.follow) list.scrollTop = initialScroll.scrollTop;
		captureVisibleAnchor();
	}, [captureVisibleAnchor]);
	useEffect(() => {
		const page = pageRef.current;
		const surface = page?.closest<HTMLElement>(".content-surface");
		if (!page || !surface) return;
		let previousTop = surface.scrollTop;
		const reveal = () => {
			if (!outerFollowRef.current || !followRef.current) return;
			const composer = page.querySelector<HTMLElement>(":scope > .ordered-conversation-composer");
			const target = composer ?? listRef.current;
			if (!target) return;
			const box = target.getBoundingClientRect();
			const bounds = surface.getBoundingClientRect();
			const bottom = bounds.bottom - (Number.parseFloat(getComputedStyle(surface).paddingBottom) || 0);
			if (box.bottom > bottom || box.bottom < bounds.top || (composer && box.top < bounds.top)) {
				surface.scrollTop += box.bottom - bottom;
			}
			previousTop = surface.scrollTop;
		};
		revealLatestRef.current = () => { outerFollowRef.current = true; reveal(); };
		// The shell restores outer tab scroll itself. Only a first visit or the
		// explicit latest action opts into revealing the tail after late layout.
		if (props.historyMemoryKey) rememberConversationWindow(props.historyMemoryKey, {viewed: true});
		reveal();
		const onOuterScroll = () => {
			if (surface.scrollTop < previousTop - 1) outerFollowRef.current = false;
			previousTop = surface.scrollTop;
		};
		surface.addEventListener("scroll", onOuterScroll, {passive: true});
		const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reveal);
		// Include surrounding AINode headers and Captain queue layout.
		for (let element: HTMLElement | null = page; element && element !== surface; element = element.parentElement) observer?.observe(element);
		return () => {
			observer?.disconnect();
			surface.removeEventListener("scroll", onOuterScroll);
			revealLatestRef.current = () => {};
		};
	}, [props.historyMemoryKey]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Reobserve the new direct DOM children after every transcript commit.
	useEffect(() => {
		const list = listRef.current;
		if (!list || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => {
			if (followRef.current) followTail();
			else restoreVisibleAnchor();
			captureVisibleAnchor();
		});
		// Surrounding cards can resize the transcript viewport without changing
		// its messages. Keep the latest tail or the reader's anchor in either case.
		observer.observe(list);
		for (const child of transcriptAnchorCandidates(list)) {
			observer.observe(child);
		}
		return () => observer.disconnect();
	}, [transcript, captureVisibleAnchor, restoreVisibleAnchor, followTail]);
	useEffect(() => {
		const list = listRef.current;
		if (!list) return;
		const onScroll = () => {
			const distance = list.scrollHeight - list.scrollTop - list.clientHeight;
			const atBottom = distance < 48;
			const previous = scrollPositionRef.current;
			const layoutChanged = !previous || previous.height !== list.scrollHeight || previous.viewport !== list.clientHeight;
			const movedUp = previous && list.scrollTop < previous.top - 1;
			// A resize/content commit can emit scroll before ResizeObserver restores the tail.
			// Only an upward move in the same geometry leaves an existing follow intent.
			const following = atBottom || (followRef.current && (!movedUp || layoutChanged));
			followRef.current = following;
			recordScrollPosition();
			if (!following) outerFollowRef.current = false;
			setReadingHistory(!following);
			captureVisibleAnchor();
			if (pendingAnchorRef.current) {
				const visible = visibleAnchorRef.current;
				pendingAnchorRef.current = visible ? {...visible, top: visible.element.getBoundingClientRect().top} : undefined;
			}
			if (props.historyMemoryKey) {
				const current = conversationWindowMemory.get(props.historyMemoryKey);
				rememberConversationWindow(props.historyMemoryKey, {
					window: current?.window, scrollTop: list.scrollTop, follow: following,
				});
			}
			if (list.scrollTop < 180 && props.conversation.has_older_turns && !props.historyLoading && !props.historyError) props.onLoadOlder?.();
		};
		list.addEventListener("scroll", onScroll, {passive: true});
		// One Turn per read: keep reading further back until the history fills the viewport,
		// and check again when the viewport grows.
		const fillViewport = () => { if (list.scrollHeight <= list.clientHeight && props.conversation.has_older_turns) onScroll(); };
		fillViewport();
		const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(fillViewport);
		resize?.observe(list);
		return () => { list.removeEventListener("scroll", onScroll); resize?.disconnect(); };
	}, [props.conversation.has_older_turns, props.historyLoading, props.historyError, props.onLoadOlder, props.historyMemoryKey, captureVisibleAnchor, recordScrollPosition]);
	// Other-Turn filters do not draw this input; preserve their current-read handoff.
	const adoptableInputs = filteredView ? representedInputs : renderedInputs;
	const adoptedKey = JSON.stringify(accepted.inputs.filter(input => input.job.sessionId === props.sessionId &&
		adoptableInputs.some(item => acceptedInputMatchesItem(input, item)),
	).map(input => input.job.id));
	useEffect(() => { accepted.adopt(JSON.parse(adoptedKey) as string[]); }, [accepted.adopt, adoptedKey]);
	const transcriptInputIds = new Set(
		transcript.flatMap((entry) =>
			entry.kind === "input_request" ? [entry.input.input_request_id] : [],
		),
	);
	const unmatchedPendingInputs = pendingInputRequests.filter(
		(input) => !transcriptInputIds.has(input.input_request_id),
	);
	const pageListedQuestions = new Set(unmatchedPendingInputs.map((input) => input.input_request_id));
	const interrupts = [
		...new Map(
			currentConversation.recent_turns
				.flatMap((turn) => [
					turn.input_item,
					...turn.items,
					...(turn.applied_inputs ?? []),
				])
				.flatMap((item) =>
					item?.interrupt &&
					["pending", "retry_required"].includes(item.interrupt.cleanup.status)
						? [[item.interrupt.interrupt_command_id, item.interrupt] as const]
						: [],
				),
		).values(),
	];
	const owner = props.conversation.conversation.owner;
	const isCaptainConversation =
		owner.kind === "actor" && owner.actor_kind === "captain";
	const isNimblingConversation = owner.kind === "actor" && owner.actor_kind === "nimbling";
	const conversationTitle = props.conversation.title.trim();
	// Teammate names for delegation labels ("Task from …", "Result returned to …"), read
	// when a Teammate owns this conversation or delegated work here.
	const teammatesQuery = useReadQuery(qk.teammates(props.sessionId), ({ readClient }) => readClient.teammates(props.sessionId),
		{ enabled: (owner.kind === "actor" && Boolean(owner.teammate_id) && !props.ownerActorName) || currentConversation.recent_turns.some((turn) => Boolean(turn.delegation?.parent_teammate_id)) });
	const teammateNames = new Map(teammatesQuery.displayData?.status === "ok"
		? teammatesQuery.displayData.teammates.map((teammate) => [teammate.teammate_id, teammate.name] as const) : []);
	const delegationLabel = (parent: NonNullable<ConversationTurnSummaryDTO["delegation"]>) => delegationSourceName(parent, teammateNames);
	const work = currentConversationWork(currentConversation, teammateNames, sessionExecution?.status === "paused");
	const teammateWorkSource = owner.kind === "actor" && owner.actor_kind === "teammate" ? work.source : undefined;
	const lastDelegation = [...props.conversation.recent_turns].reverse().find((turn) => turn.delegation)?.delegation;
	const ownerName = props.ownerActorName ?? (
		owner.kind === "actor"
			? owner.actor_kind === "captain"
				? "Captain agent"
				: owner.teammate_id ? teammateNames.get(owner.teammate_id) ?? displayActorKind(owner.actor_kind) : displayActorKind(owner.actor_kind)
			: undefined);
	const returnToLatest = useCallback(() => {
		props.onReturnLatest?.();
		setJumpTarget(undefined);
		followRef.current = true;
		setReadingHistory(false);
		followTail();
		revealLatestRef.current();
	}, [props.onReturnLatest, followTail]);
	const addOptimistic = (text: string, clientCommandId: string) => {
		const optimistic = createOptimisticConversationInput(text, clientCommandId);
		setLocalOptimisticInputs((current) => [...current, optimistic]);
		return optimistic;
	};
	return (
		<PageListedQuestionsContext.Provider value={pageListedQuestions}>
		<div className="page-stack conversation-page" ref={pageRef} data-conversation-id={props.conversation.conversation_id}
			data-graph-node-id={props.conversation.conversation.graph_ai_node_target?.graph_node_id ?? currentConversation.room?.graph_node_id}>
			{props.showHeader !== false ? (
				<ConversationHeader title={props.header?.title ?? ((isNimblingConversation ? displayNimblingName(conversationTitle) : conversationTitle) || graphNodeLabel || ownerName || "Conversation")}
					status={<span className="state-chip conversation-current-work">{teammateWorkSource ? `${teammateWorkSource} · ${work.status}` : work.status}</span>}>
					{props.header ? props.header.details : <>
					<div className="conversation-header-leading">{props.headerActions}
						{isNimblingConversation ? <span className="state-chip">Nimbling</span> : null}
						{props.conversation.conversation.graph_ai_node_target ? <><span className="state-chip">AINode</span><button type="button" className="text-button" onClick={() => {
							const target = props.conversation.conversation.graph_ai_node_target;
							if (!target) return;
							props.openTab(showNodeInGraphTab(target));
						}}>Open in Graph</button></> : null}
							<AgentModelBadge selection={props.conversation.conversation.model_selection} readOnly={modelReadOnly} compact /></div>
					</>}
					{(isCaptainConversation || isNimblingConversation) && currentConversation.conversation.status === "open" ? (
						<AgentAvatarPicker sessionId={props.sessionId} conversationId={props.conversation.conversation_id}
							kind={isNimblingConversation ? "nimbling" : "captain"} />
					) : null}
				</ConversationHeader>
			) : null}
			{props.inputNavigation ? <ConversationInputsNavigator sessionId={props.sessionId} conversationId={props.conversation.conversation_id}
				scope={props.inputNavigation.scope} onJump={jumpToInput} /> : null}
			{jumpTarget ? <div className="muted conversation-jump-status" role="status">Finding the message…</div> : null}
			{jumpNotice ? <div className="muted conversation-jump-status" role="status">{jumpNotice}</div> : null}
			{toolFocus.searching ? <div className="conversation-tool-focus-status" role="status">Finding the reminder's tool call…</div> : null}
			{toolFocus.notice ? <div className="conversation-tool-focus-status" role="status">{toolFocus.notice.message}<button type="button" className="text-button" onClick={() => props.openTab(openOperationTab(toolFocus.notice!.operationId, "Reminder tool call"))}>Open tool details</button></div> : null}
			<ConversationNetworkFailureLine sessionId={props.sessionId} conversationId={props.conversation.conversation_id} exactTurn={Boolean(props.transcriptFilter?.turnId)} turns={currentConversation.recent_turns.filter(turn => (!props.transcriptFilter?.turnId || turn.turn_id === props.transcriptFilter.turnId))} />
			{props.historyLoading ? <div className="muted conversation-history-loading" role="status">Loading older messages…</div> : null}
			{props.historyError ? <div role="alert">{props.historyError} <button type="button" onClick={props.onLoadOlder}>Retry</button></div> : null}
			<div className="message-list conversation-history-viewport" ref={listRef}>
				{/* Every row is a direct child of the viewport keyed by its own entry. A row of
				    an AINode visit gets a tinted wrapper with the same key, so loading older
				    history or appending a Turn to the visit never remounts a row: its open
				    details and the reader's anchor survive. */}
				{props.conversation.recent_turns[0]?.earlier_items ? (
					<div key="earlier-steps" className="conversation-earlier-steps" data-turn-id={props.conversation.recent_turns[0].turn_id}>
						<button type="button" className="text-button" disabled={props.historyLoading} onClick={props.onLoadOlder}>
							Show earlier steps in this Turn
						</button>
						<span className="muted"> · {props.conversation.recent_turns[0].earlier_items.count} earlier</span>
					</div>
				) : null}
				{groupConversationSegments(transcript, visitFacts).flatMap((segment) => {
					const renderEntry = (entry: (typeof segment.entries)[number]) =>
					entry.kind === "item" ? (
						<ConversationItemRow
							key={entry.id}
							item={entry.item}
							turn={entry.turn}
							ownerActorName={ownerName}
							openTab={props.openTab}
						/>
					) : entry.kind === "tool_invocation" ? (
						<ConversationToolInvocationRow
							key={entry.id}
							sessionId={props.sessionId}
							sourceItem={entry.sourceItem}
							summaryOnly={isCaptainConversation}
							resultItem={entry.resultItem}
							operation={
								entry.sourceItem.tool?.operation ??
								runtimeOperationsById.get(entry.sourceItem.tool?.tool_invocation_id ?? "")
							}
							openTab={props.openTab}
						/>
					) : entry.kind === "hosted_search" ? (
						<ConversationHostedSearchRow key={entry.id} search={entry.search} turnStatus={entry.turn.status} readStateUncertain={props.readStateUncertain} />
					) : entry.kind === "turn_lifecycle" ? (
						<ConversationTurnLifecycleRow key={entry.id} sessionId={props.sessionId} turn={entry.turn} readStateUncertain={props.readStateUncertain} openTab={props.openTab} repairFollows={repairedTurnIds.has(entry.turn.turn_id)} metadataInParent={props.metadataInParent} />
					) : entry.kind === "input_request" ? (
						<InputRequestAnswerForm
							key={entry.id}
							sessionId={props.sessionId}
							input={entry.input}
							openTab={props.openTab}
							presentation="conversation"
							conversationId={props.conversation.conversation_id}
						/>
					) : (
						<ConversationStreamingMessageRow
							key={entry.id}
							sessionId={props.sessionId}
							modelCallId={entry.modelCallId}
							ownerActorName={ownerName}
						/>
					);
					if (segment.delegation) {
						const { turn, parent } = segment.delegation;
						const label = delegationLabel(parent);
						const previousTask = parent.previous_task_turn_id;
						const source = <div className="conversation-delegation-label" title={`Delegated by ${label} (turn ${parent.parent_turn_id})`}>
							<IdentityAvatar teammateId={parent.parent_teammate_id} nimblingConversationId={parent.parent_actor_kind === "nimbling" ? parent.parent_conversation_id : undefined} name={label} />
							Task from <span className="conversation-delegation-parent">{label}</span>{parent.mode ? ` · ${parent.mode}` : null}
						</div>;
						const terminal = isTerminalConversationTurn(turn.status);
						const last = segment.entries.length - 1;
						return segment.entries.map((entry, index) => (
							<div
								key={entry.id}
								className="conversation-delegation-row"
								data-delegation-turn-id={turn.turn_id}
								data-delegation-status={turn.status}
								data-delegation-mode={parent.mode}
								data-segment-edge={[index === 0 ? "first" : "", index === last ? "last" : ""].filter(Boolean).join(" ")}
							>
								{index === 0 ? (
									parent.task_number ? <div className="conversation-task-heading">
										<span className="conversation-task-number">Task {parent.task_number}{parent.task_number > 1 ? " · same Nimbling" : ""}</span>
										{source}
										{previousTask ? <button type="button" className="text-button" onClick={() => props.openTab(openAgentExecutionTab({
											conversationId: props.conversation.conversation_id, nimblingConversationId: props.conversation.conversation_id,
											turnId: previousTask, title: props.conversation.title,
										}))}>Previous task</button> : null}
									</div> : source
								) : null}
								{renderEntry(entry)}
								{index === last && !props.metadataInParent ? (
									<div className="conversation-delegation-footer" role="note" data-result-returned={parent.result_returned_at ? "true" : undefined}>
										<IdentityAvatar teammateId={parent.parent_teammate_id} nimblingConversationId={parent.parent_actor_kind === "nimbling" ? parent.parent_conversation_id : undefined} name={label} />
										{parent.result_returned_at
											? <>Result returned to {label} · <RelativeTime value={parent.result_returned_at} /> · {displayStatusText(turn.status)}</>
											: terminal
												? `Finished · ${displayStatusText(turn.status)} · result not yet returned to ${label}`
												: `Working for ${label} · ${displayStatusText(turn.status)}`}
									</div>
								) : null}
							</div>
						));
					}
					if (!segment.nodeRunId) return segment.entries.map(renderEntry);
					return segment.entries.map((entry, index) => (
						<div
							key={entry.id}
							className="conversation-segment-row"
							data-node-run-id={segment.nodeRunId}
							data-segment-color={segment.colorIndex ?? 0}
							data-segment-edge={[index === 0 ? "first" : "", index === segment.entries.length - 1 ? "last" : ""].filter(Boolean).join(" ")}
						>
							{index === 0 ? (
								<div className="conversation-segment-label" title={segment.nodeRef ? `Graph node ${segment.nodeRef.graph_node_id}` : undefined}>
									<IdentityAvatar teammateId={owner.kind === "actor" ? owner.teammate_id : undefined} />
									{segment.nodeRef ? <span className="conversation-segment-node">{segment.nodeRef.node_label}</span> : "AINode"}
									{segment.visitFact ? <span className="conversation-visit-number">{segment.visitFact.runIndex ? `FlowRun ${segment.visitFact.runIndex} · ` : ""}Attempt {segment.visitFact.attempt}</span> : <span className="conversation-visit-number">Loading…</span>}
								</div>
							) : null}
							{renderEntry(entry)}
						</div>
					));
				})}
				{isCaptainConversation ? <BlockedAINodeList items={currentConversation.blocked_ai_nodes} openTab={props.openTab} /> : null}
				{unmatchedPendingInputs.map((input) => (
					<InputRequestAnswerForm
						key={`unmatched-input-${input.input_request_id}`}
						sessionId={props.sessionId}
						input={input}
						openTab={props.openTab}
						presentation="conversation"
						conversationId={props.conversation.conversation_id}
					/>
				))}
				{visibleOptimisticInputs.map(input => <OptimisticConversationInputRow key={input.inputId} input={input} />)}
				{transcript.length === 0 &&
				visibleOptimisticInputs.length === 0 ? (
					<div className="empty-panel">No transcript items yet.</div>
				) : null}
			</div>
			{readingHistory ? <button type="button" className="text-button conversation-return-latest" onClick={returnToLatest}>Back to latest</button> : null}
			{interrupts.map((interrupt) => (
				<InterruptCleanupControl
					key={interrupt.interrupt_command_id}
					sessionId={props.sessionId}
					interrupt={interrupt}
					openTab={props.openTab}
				/>
			))}
			{visibleOptimisticInputs.some((input) => !input.acceptedCommandId && !input.acceptedItemId) ? (
				<p className="pending-input-notice" role="status">
					Confirming submitted input…
				</p>
			) : null}
			{props.showComposer !== false && props.conversation.conversation.status === "open" ? (
				<>
					<ConversationNoticesAwaiting sessionId={props.sessionId} conversationId={props.conversation.conversation_id} reopenPending={currentConversation.reopen_state?.notice_opening_pending} />
					{owner.kind === "actor" && (isCaptainConversation || owner.teammate_id || owner.actor_kind === "nimbling") ? <SessionBackgroundSummary conversationId={props.conversation.conversation_id} teammateId={owner.teammate_id} /> : null}
				</>
			) : null}
			{props.showComposer !== false &&
			isCaptainConversation &&
			props.conversation.conversation.status === "open" ? (
				<>
					<SessionExecutionNotice sessionId={props.sessionId} />
					<ConversationQueuePanel allowAttachments={!isNimblingConversation}
						sessionId={props.sessionId}
						representedInputs={representedInputs}
					adoptableInputs={adoptableInputs}
						suppressClientCommandIds={visibleOptimisticInputs.map(input => input.clientCommandId)}
						queueScope={`conversation:${props.conversation.conversation_id}`}
						queuedInputs={currentConversation.queued_inputs}
						waitingFor={teammateWorkSource}
					capabilities={currentConversation.input_capabilities}
						requestedBy={{
							actor_id: owner.actor_id,
							conversation_id: props.conversation.conversation_id,
						}}
					/>

					<SessionGraphQueue
						sessionId={props.sessionId}
						actorId={owner.actor_id}
						conversationId={props.conversation.conversation_id}
					/>
					<CaptainComposer
						autoFocus={!initialScrollRef.current?.viewed}
						sessionId={props.sessionId}
						conversationId={props.conversation.conversation_id}
						actorId={owner.actor_id}
						conversation={currentConversation}
						sessionStatus={sessionExecution?.status}
						queueHeld={conversationQueueHeld}
						openTab={props.openTab}
						onOptimisticSubmit={addOptimistic}
						onSubmitted={returnToLatest}
					/>
				</>
			) : null}
			{props.showComposer !== false && owner.kind === "actor" && !isCaptainConversation && props.conversation.conversation.accepts_messages === false ? (
				<p className="muted conversation-closed-note" role="note" data-message-refusal={props.conversation.conversation.message_refusal}>
					{props.conversation.conversation.message_refusal === "task_finished"
						? `This delegated Agent finished its task and returned the result to ${lastDelegation ? delegationLabel(lastDelegation) : "the Agent that spawned it"}; it no longer accepts messages. Message the Captain agent or a Teammate instead.`
						: "This conversation is closed."}
				</p>
			) : null}
			{props.showComposer !== false && owner.kind === "actor" && !isCaptainConversation && props.conversation.conversation.graph_ai_node_target && !currentConversation.room &&
			props.conversation.conversation.status === "open" ? (
				<>
					{currentConversation.queued_inputs.length ? <ConversationQueuePanel allowAttachments={!isNimblingConversation}
						key={`queue:${props.conversation.conversation_id}`}
						sessionId={props.sessionId}
						queueScope={`conversation:${props.conversation.conversation_id}`}
						queuedInputs={currentConversation.queued_inputs}
						waitingFor={teammateWorkSource}
					capabilities={currentConversation.input_capabilities}
						representedInputs={representedInputs}
					adoptableInputs={adoptableInputs}
						requestedBy={{ actor_id: owner.actor_id, conversation_id: props.conversation.conversation_id }}
						readOnlyQueue={{ inputs: currentConversation.queued_inputs, hasMore: currentConversation.has_more_queued_inputs, refresh: () => undefined }}
						canManage={false}
					/> : null}
					<p className="muted conversation-closed-note" role="note">This node is not running, so it does not take messages now.</p>
				</>
			) : null}
			{props.showComposer !== false && owner.kind === "actor" && !isCaptainConversation && (!props.conversation.conversation.graph_ai_node_target || currentConversation.room) &&
			props.conversation.conversation.status === "open" && props.conversation.conversation.accepts_messages !== false ? (
				<>
				<SessionExecutionNotice sessionId={props.sessionId} />
				{currentConversation.pending_agent_messages?.length ? <div className="agent-pending-messages" role="status">
					{currentConversation.pending_agent_messages.filter((pending) => (owner.actor_kind !== "teammate" && owner.actor_kind !== "nimbling") || !pending.queued_command).map((pending) => <div key={pending.item_id}>Queued · {pending.text}</div>)}
				</div> : null}
				<ConversationRoomNotice room={currentConversation.room} openTab={props.openTab} retry={{ sessionId: props.sessionId, conversationId: props.conversation.conversation_id }} />
				{preservedDraft && inputStore ? (
					<div className="preserved-draft-notice" role="status">
						<span>Unsent draft kept from {preservedDraft.label}.</span>
						<button
							type="button"
							className="text-button"
							onClick={() => {
								const activeTargetScope = currentConversation.room
									? inputStateKey(props.sessionId, "composer", "ainode", props.conversation.conversation_id, currentConversation.room.node_run_id)
									: agentMessageDraftScope(props.sessionId, props.conversation.conversation_id);
								const outcome = restorePreservedDraft({
									store: inputStore,
									source: preservedDraft.source,
									target: {
										sessionId: props.sessionId,
										scope: activeTargetScope,
										legacyTextKey: currentConversation.room
											? `nimblings:nodeReplyText:${activeTargetScope}`
											: textDraftStorageKey(activeTargetScope),
									},
								});
								if (outcome.restored && !outcome.swapped) setPreservedDraft(null);
								else if (outcome.swapped) setPreservedDraft({ source: preservedDraft.source, label: "replaced draft" });
							}}
						>
							Restore
						</button>
						<button
							type="button"
							className="text-button"
							onClick={() => {
								clearComposerDraft(inputStore, preservedDraft.source);
								setPreservedDraft(null);
							}}
						>
							Discard
						</button>
					</div>
				) : null}
				{currentConversation.room || isUnifiedNamedAgent || currentConversation.input_capabilities ? (
					<ConversationQueuePanel allowAttachments={!isNimblingConversation}
						key={`queue:${props.conversation.conversation_id}`}
						sessionId={props.sessionId}
						queueScope={`conversation:${props.conversation.conversation_id}`}
						queuedInputs={currentConversation.queued_inputs}
						waitingFor={teammateWorkSource}
						capabilities={currentConversation.input_capabilities}
						representedInputs={representedInputs}
						adoptableInputs={adoptableInputs}
						suppressClientCommandIds={visibleOptimisticInputs.map(input => input.clientCommandId)}
						requestedBy={{ actor_id: owner.actor_id, conversation_id: props.conversation.conversation_id }}
					/>
				) : null}
				{currentConversation.room ? (
					// In a node: the node's own message command (/ai-nodes/:node_run_id/messages), which the
					// server routes by room (Guide while it works, reply while it waits); its queue shows above.
					<ConversationInputComposer allowAttachments={!isNimblingConversation}
						key={`${props.sessionId}:${props.conversation.conversation_id}:${currentConversation.room.node_run_id}`}
						sessionId={props.sessionId}
						target={{ kind: "ainode", conversationId: props.conversation.conversation_id, nodeRunId: currentConversation.room.node_run_id }}
						requestedBy={{ actor_id: owner.actor_id, conversation_id: props.conversation.conversation_id }}
						allowReport={owner.actor_kind === "teammate"}
						placeholder={roomComposerPlaceholder(currentConversation.room, false)}
						ariaLabel="Message this Agent"
						autoFocus={!initialScrollRef.current?.viewed}
						disabled={currentConversation.room.state === "interrupting"}
						onOptimisticSubmit={addOptimistic}
						onSubmitted={returnToLatest}
						immediatePresentation={aiNodeImmediatePresentation}
						actionControls={<>
							{owner.actor_kind === "teammate" ? <CaptainTurnControls kind="agent" compact sessionId={props.sessionId} conversation={currentConversation} actorId={owner.actor_id} /> : null}
							<ConversationInterruptButton sessionId={props.sessionId} conversationId={props.conversation.conversation_id}
								interrupt={currentConversation.turn_interrupt} capability={currentConversation.input_capabilities?.interrupt} turns={currentConversation.recent_turns} requestedBy={{ actor_id: owner.actor_id, conversation_id: props.conversation.conversation_id }} />
						</>}
					/>
				) : isUnifiedNamedAgent ? (
					<ConversationInputComposer allowAttachments={!isNimblingConversation}
						key={`${props.sessionId}:${props.conversation.conversation_id}`}
						sessionId={props.sessionId}
						target={{
							kind: "agent",
							conversationId: props.conversation.conversation_id,
							...(activeDelegatedTurn ? { guideDelegationTurnId: activeDelegatedTurn.turn_id } : {}),
						}}
						requestedBy={{ actor_id: owner.actor_id, conversation_id: props.conversation.conversation_id }}
						allowReport={canAttachReportInTeammateComposer({
							actorKind: owner.actor_kind,
							hasActiveDelegatedTurn: Boolean(activeDelegatedTurn),
						})}
						placeholder={roomComposerPlaceholder(
							currentConversation.room,
							currentConversation.recent_turns.some((turn) => isActiveTurn(turn.status) && turn.status !== "paused"),
							Boolean(activeDelegatedTurn),
						)}
						ariaLabel="Message this Agent"
						autoFocus={!initialScrollRef.current?.viewed}
						disabled={currentConversation.input_capabilities?.send.available === false}
						blockedReason={currentConversation.input_capabilities?.send.available === false ? currentConversation.input_capabilities.send.reason : undefined}
						immediatePresentation={agentImmediatePresentation}
						onOptimisticSubmit={addOptimistic}
						onSubmitted={() => {
							returnToLatest();
							if (props.transcriptFilter?.turnId) {
								props.openTab({ id: `agent:${props.conversation.conversation_id}`, kind: "agent", title: props.conversation.title, conversationId: props.conversation.conversation_id });
							}
						}}
						actionControls={<>
							<CaptainTurnControls kind="agent" compact sessionId={props.sessionId} conversation={currentConversation} actorId={owner.actor_id} />
							<ConversationInterruptButton sessionId={props.sessionId} conversationId={props.conversation.conversation_id}
								interrupt={currentConversation.turn_interrupt} capability={currentConversation.input_capabilities?.interrupt} turns={currentConversation.recent_turns} requestedBy={{ actor_id: owner.actor_id, conversation_id: props.conversation.conversation_id }} />
						</>}
					/>
				) : <AgentMessageComposer
 allowImages={false}
 allowReport={false}
					immediatePresentation={agentImmediatePresentation}
					disabled={currentConversation.input_capabilities?.send.available === false}
					blockedReason={currentConversation.input_capabilities?.send.available === false ? currentConversation.input_capabilities.send.reason : undefined}
					sessionId={props.sessionId}
					conversationId={props.conversation.conversation_id}
					onSubmitted={(text, clientCommandId) => { returnToLatest(); setAgentSentInputs((current) => [...current, createOptimisticConversationInput(text, clientCommandId)]); }}
					onRouted={(clientCommandId, result) => {
						if (result.status === "queued" || result.status === "failed") {
							setAgentSentInputs((current) => current.filter((input) => input.clientCommandId !== clientCommandId));
							return;
						}
						if (!result.wasOptimistic) returnToLatest();
						setAgentSentInputs((current) => {
							if (current.some((input) => input.clientCommandId === clientCommandId)) {
								return current.map((input) => input.clientCommandId === clientCommandId
									? { ...input, ...(result.command_id ? { acceptedCommandId: result.command_id } : {}), ...(result.item_id ? { acceptedItemId: result.item_id } : {}) }
									: input);
							}
							if (result.wasOptimistic || !result.text) return current;
							return [...current, {
								...createOptimisticConversationInput(result.text, clientCommandId),
								...(result.command_id ? { acceptedCommandId: result.command_id } : {}),
								...(result.item_id ? { acceptedItemId: result.item_id } : {}),
							}];
						});
					}}
					placeholder={roomComposerPlaceholder(currentConversation.room,
						currentConversation.recent_turns.some((turn) => isActiveTurn(turn.status) && turn.status !== "paused"))}
					interrupt={<>
						<CaptainTurnControls kind="agent" compact sessionId={props.sessionId} conversation={currentConversation} actorId={owner.actor_id} />
						<ConversationInterruptButton sessionId={props.sessionId} conversationId={props.conversation.conversation_id}
							interrupt={currentConversation.turn_interrupt} capability={currentConversation.input_capabilities?.interrupt} turns={currentConversation.recent_turns} requestedBy={{ actor_id: owner.actor_id, conversation_id: props.conversation.conversation_id }} />
					</>}
					onAccepted={() => {
						void queryClient.invalidateQueries({ queryKey: qk.conversation(props.sessionId, props.conversation.conversation_id).slice(0, 4) });
						if (showConversationQueuePanel) void queryClient.invalidateQueries({ queryKey: qk.queue(props.sessionId, conversationQueueScope) });
						if (props.transcriptFilter?.turnId) props.openTab({ id: `agent:${props.conversation.conversation_id}`, kind: "agent", title: props.conversation.title, conversationId: props.conversation.conversation_id });
					}}
				/>}
				</>
			) : null}
		</div>
		</PageListedQuestionsContext.Provider>
	);
});
