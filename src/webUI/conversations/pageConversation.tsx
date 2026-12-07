import "./conversationHeader"; // keeps module and stylesheet load order (file split)
import "../components/relativeTime"; // keeps module and stylesheet load order (file split)
import "./input/conversationInputsNavigator"; // keeps module and stylesheet load order (file split)
import "./conversationVisitFacts"; // keeps module and stylesheet load order (file split)
// biome-ignore-all lint/a11y/noAutofocus: the prompt-first workbench intentionally focuses its primary composer.
import "../identityAvatar"; // keeps module and stylesheet load order (file split)
import "lucide-react"; // keeps module and stylesheet load order (file split)
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ConversationPageDTO, ConversationTurnSummaryDTO, OperationDTO } from "../../server";
import { type ConversationReadScope, readClient } from "../data/readClient";
import type { WebTab } from "../navigation/tab";
import "../sessions/interruptCleanupControl"; // keeps module and stylesheet load order (file split)
import "./conversationInterruptButton"; // keeps module and stylesheet load order (file split)
import "./captainTurnControls"; // keeps module and stylesheet load order (file split)
import "./input/conversationInputComposer"; // keeps module and stylesheet load order (file split)
import "./input/conversationSendPresentation"; // keeps module and stylesheet load order (file split)
import "./input/conversationInputProvider"; // keeps module and stylesheet load order (file split)
import "./input/orderedInputDraft"; // keeps module and stylesheet load order (file split)
import "./input/acceptedConversationInput"; // keeps module and stylesheet load order (file split)
import "./input/conversationQueuePanel"; // keeps module and stylesheet load order (file split)
import "../sessions/sessionExecutionControl"; // keeps module and stylesheet load order (file split)
import "../sessions/sessionStopControls"; // keeps module and stylesheet load order (file split)
import "./pageConversationTranscript"; // keeps module and stylesheet load order (file split)
import "./conversationTranscriptEntries"; // keeps module and stylesheet load order (file split)
import "./conversationItemRow"; // keeps module and stylesheet load order (file split)
import "./conversationPageListedQuestionsContext"; // keeps module and stylesheet load order (file split)
import "./conversationTurnLifecycleRow"; // keeps module and stylesheet load order (file split)
import "./conversationStreamingMessageRow"; // keeps module and stylesheet load order (file split)
import "../flowRuns/flowRunInput"; // keeps module and stylesheet load order (file split)
import "../graphs/blockedAINodes"; // keeps module and stylesheet load order (file split)
import "../components/timeFormat"; // keeps module and stylesheet load order (file split)
import "../components/statusText"; // keeps module and stylesheet load order (file split)
import "../components/detailItem"; // keeps module and stylesheet load order (file split)
import "./conversationLabels"; // keeps module and stylesheet load order (file split)
import { ReadOnlyFallback, ReadState } from "../data/pageReadState";
import "./pageMessageCommand"; // keeps module and stylesheet load order (file split)
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import "../data/queryClient"; // keeps module and stylesheet load order (file split)
import "../flowRuns/runStatus"; // keeps module and stylesheet load order (file split)
import "./conversationTurnActivity"; // keeps module and stylesheet load order (file split)
import "../settings/agentModelBadge"; // keeps module and stylesheet load order (file split)
import "./conversationHostedSearch"; // keeps module and stylesheet load order (file split)
import "./input/conversationNetworkFailure"; // keeps module and stylesheet load order (file split)
import { type ConversationWindowState, conversationWindowMemory, conversationRefreshFromOrdinal, CONVERSATION_TURNS_PER_READ, CONVERSATION_ITEMS_PER_READ, conversationWindowGap, mergeConversationTurns, rememberConversationWindow, withEarlierSlice } from "./conversationHistory";
import { ConversationView } from "./conversationView";

type ConversationPanelProps = {
	sessionId: string;
	conversationId: string;
	turnId?: string;
	openTab: (tab: WebTab) => void;
	runtimeOperations?: OperationDTO[];
	showComposer?: boolean;
	/** The containing task detail already owns status, end time and launcher. */
	metadataInParent?: boolean;
	showHeader?: boolean;
	headerActions?: ReactNode;
	header?: { title: string; details: ReactNode };
	readStateUncertain?: boolean;
	ownerActorName?: string;
};

export function ConversationPanel(props: ConversationPanelProps) {
	const identity = JSON.stringify([
		props.sessionId, props.conversationId, props.turnId ?? null,
	]);
	return <ConversationPanelWindow key={identity} memoryKey={identity} {...props} />;
}

function ConversationPanelWindow(props: ConversationPanelProps & {memoryKey: string}) {
	const scope = useMemo<ConversationReadScope | undefined>(() => props.turnId !== undefined
		? { kind: "turn", turnId: props.turnId }
		: undefined, [props.turnId]);
	const scopeKey = scope?.kind === "turn" ? `turn:${scope.turnId}` : "all";
	const [held, setHeld] = useState<ConversationWindowState | undefined>(() => conversationWindowMemory.get(props.memoryKey)?.window);
	const heldRef = useRef(held);
	heldRef.current = held;
	// No timer: the server pushes every change and a reconnect rereads once. A refresh after the
	// first read takes only the Turns that can still change, plus any new ones.
	const conversation = useReadQuery(
		// Its own key: the reads that only need the newest Turn's state share "all" and never feed this window.
		qk.conversation(props.sessionId, props.conversationId, `window:${scopeKey}`),
		({ readClient }) => {
			const from = scope?.kind === "turn" ? undefined : conversationRefreshFromOrdinal(heldRef.current?.turns ?? []);
			// Steps from the earliest one held in that Turn: later Turns' steps all come after it.
			const fromItem = from === undefined ? undefined : heldRef.current?.turns.find((turn) => turn.turn_ordinal === from)?.items[0]?.item_ordinal;
			return readClient.conversation(props.sessionId, props.conversationId, scope, from === undefined
				? { turnLimit: CONVERSATION_TURNS_PER_READ, itemLimit: CONVERSATION_ITEMS_PER_READ, actualTurns: true }
				: { turnLimit: 100, fromTurnOrdinal: from, ...(fromItem !== undefined ? { fromItemOrdinal: fromItem } : {}), actualTurns: true });
		},
	);
	const [olderLoading, setOlderLoading] = useState(false);
	const [olderError, setOlderError] = useState<string>();
	const loadingRef = useRef(false);
	const generationRef = useRef(0);
	const beforePrependRef = useRef<() => void>(() => {});
	useEffect(() => () => { generationRef.current += 1; }, []);
	const latest = conversation.displayData?.status === "ok" ? conversation.displayData : undefined;
	const mergedLatestRef = useRef<ConversationPageDTO | undefined>(undefined);
	useLayoutEffect(() => {
		if (!latest || mergedLatestRef.current === latest) return;
		mergedLatestRef.current = latest;
		setHeld((current) => current && !conversationWindowGap(current.turns, latest.recent_turns)
			? { ...current, turns: mergeConversationTurns(current.turns, latest.recent_turns) }
			// A read that does not join the held Turns (more new Turns than one refresh returns, or a
			// remembered window from long ago) starts the window again, so its cursor pages back without a hole.
			: { turns: [...latest.recent_turns].sort((a, b) => a.turn_ordinal - b.turn_ordinal),
				has_older_turns: latest.has_older_turns, next_before_turn_ordinal: latest.next_before_turn_ordinal });
	}, [latest]);
	const combined = useMemo(() => {
		if (!latest || !held) return undefined;
		// Queue, controls and pending inputs always belong to the current read.
		return { ...latest, recent_turns: held.turns, has_older_turns: held.has_older_turns || Boolean(held.turns[0]?.earlier_items),
			next_before_turn_ordinal: held.next_before_turn_ordinal };
	}, [latest, held]);
	useEffect(() => {
		rememberConversationWindow(props.memoryKey, {window: held});
	}, [held, props.memoryKey]);
	const loadOlder = useCallback(async () => {
		const current = heldRef.current;
		const oldestTurn = current?.turns[0];
		// The oldest held Turn's earlier steps come first, then the Turn before it.
		const earlier = oldestTurn?.earlier_items;
		if (!current || loadingRef.current || (!earlier && (!current.has_older_turns || !current.next_before_turn_ordinal))) return;
		const generation = generationRef.current;
		loadingRef.current = true;
		setOlderLoading(true);
		setOlderError(undefined);
		try {
			const response = await readClient.conversation(props.sessionId, props.conversationId, scope, earlier && oldestTurn
				? { turnLimit: 1, beforeTurnOrdinal: oldestTurn.turn_ordinal + 1, itemLimit: CONVERSATION_ITEMS_PER_READ, beforeItemOrdinal: earlier.before_item_ordinal, actualTurns: true }
				: { turnLimit: CONVERSATION_TURNS_PER_READ, itemLimit: CONVERSATION_ITEMS_PER_READ, beforeTurnOrdinal: current.next_before_turn_ordinal, actualTurns: true });
			if (generation !== generationRef.current) return;
			if (response.status !== "ok") throw new Error("Could not load older messages.");
			beforePrependRef.current();
			setHeld((state) => {
				if (!state) return state;
				if (earlier && oldestTurn) {
					const slice = response.recent_turns.find((turn) => turn.turn_id === oldestTurn.turn_id);
					return slice ? { ...state, turns: state.turns.map((turn) => turn.turn_id === oldestTurn.turn_id ? withEarlierSlice(turn, slice) : turn) } : state;
				}
				return { turns: mergeConversationTurns(state.turns, response.recent_turns),
					has_older_turns: response.has_older_turns, next_before_turn_ordinal: response.next_before_turn_ordinal };
			});
		} catch (error) {
			if (generation === generationRef.current)
				setOlderError(error instanceof Error ? error.message : "Could not load older messages.");
		} finally {
			if (generation === generationRef.current) {
				loadingRef.current = false;
				setOlderLoading(false);
			}
		}
	}, [props.sessionId, props.conversationId, scope]);
	// Back to latest drops the history read so far (an older read still on its way is ignored),
	// so a long conversation does not keep every loaded row mounted.
	const returnLatest = useCallback(() => {
		generationRef.current += 1;
		loadingRef.current = false;
		setOlderLoading(false);
		setOlderError(undefined);
		setHeld((state) => {
			if (!state || state.turns.length <= CONVERSATION_TURNS_PER_READ) return state;
			const kept = state.turns.slice(-CONVERSATION_TURNS_PER_READ);
			return { turns: kept, has_older_turns: true, next_before_turn_ordinal: kept[0]!.turn_ordinal };
		});
		rememberConversationWindow(props.memoryKey, {follow: true});
	}, [props.memoryKey]);
	const transcriptFilter = useMemo(() => props.turnId === undefined
		? undefined : { turnId: props.turnId }, [props.turnId]);
	if (conversation.displayData?.status !== "ok") {
		return <ReadOnlyFallback query={conversation} />;
	}
	return (
		<>
			<ReadState query={conversation} hasLastGoodData label="Conversation" />
			<ConversationView
				sessionId={props.sessionId}
				conversation={combined ?? conversation.displayData}
				currentConversation={conversation.displayData}
				onLoadOlder={loadOlder}
				historyLoading={olderLoading}
				historyError={olderError}
				onReturnLatest={returnLatest}
				beforePrependRef={beforePrependRef}
				historyMemoryKey={props.memoryKey}
				readStateUncertain={props.readStateUncertain || conversation.isError || conversation.readUnavailable}
				openTab={props.openTab}
				runtimeOperations={props.runtimeOperations}
				transcriptFilter={transcriptFilter}
				showComposer={props.showComposer}
				showHeader={props.showHeader}
				metadataInParent={props.metadataInParent}
				headerActions={props.headerActions}
				header={props.header}
				ownerActorName={props.ownerActorName}
				inputNavigation={scope?.kind === "turn" ? undefined : { scope }}
			/>
		</>
	);
}
