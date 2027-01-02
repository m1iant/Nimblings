import { OpenWorkspaceFilesLink } from "./components/openWorkspaceFilesLink";
import { readQueryFn } from "./data/readQueryAttempt";
import { reopenReportTab } from "./sessions/reopenReport";
import "./navigation/tabAttention";
import "./components/relativeTime";
import "./operations/backgroundAgentStopButton";
import { tabTreeWorkKey } from "./navigation/tabRuntimeFacts";
import { IdentityAvatarProvider } from "./identityAvatar";
import { NimblingsLogo } from "./components/nimblingsLogo";
import "./conversations/aiNodeConversation";
import "./components/readableValueView";
import "./settings/agentModelBadge";
import { PageActionsSlotContext } from "./conversations/conversationHeader";
import { RunBlockerNavigationContext } from "./flowRuns/flowRunBlockers";
import { SessionBackgroundContext } from "./sessions/sessionBackgroundContext";
import { backgroundOwnerConversationId, backgroundRelationshipForRow, backgroundRelationshipsForOwner, buildSessionBackgroundViewModel, selectedAsyncRelationship, type SelectedAsyncWork } from "./sessions/sessionBackground";
import { SessionBackgroundLinks } from "./sessions/sessionBackgroundLinks";
import { ConversationItemFocusContext, type ConversationItemFocusRequest } from "./conversations/conversationItemFocus";
import {
	openTeammateConversationTab,
	agentConversationContinuation,
	aiNodeExecutionTab,
	keepsCurrentTabTitle,
	withPageTitle,
} from "./navigation/openTab";
import {
	PanelLeft,
	Home,
	History,
	Plus,
	Settings2,
	Users,
	X,
} from "lucide-react";
import {
	type CSSProperties,
	type KeyboardEvent,
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { commandErrorMessage } from "./data/commandErrors";
import { useQueryClient, useMutationState, useMutation, useQuery } from "@tanstack/react-query";
import { isTerminalMarkerStatus } from "./components/statusMarker";
import { isUnread, useReadMarks } from "./data/readMarks";
import { DraftConversation } from "./conversations/draftConversation";
import { useAcceptedInputSessions } from "./conversations/input/useConversationInputStore";
import {
	completeWorkspaceBootstrap,
	openWorkspaceDraft,
	reconcileWorkspacePublication,
	selectWorkspaceNavigation,
	selectedPublishedSessionId,
	type WorkspaceNavigation,
	type WorkspaceSelection,
} from "./navigation/workspaceSelection";
import { workspaceClient } from "./navigation/workspaceClient";
import "./workspace.css";
import { graphTabMode, type WebTab } from "./navigation/tab";
import { graphTabTitle, syncLatestGraphTab, reconcileFlowRunReceipt } from "./graphs/graphTabSync";
import "./components/statusClass";
import "./conversations/pageTeammateConversation";
import { CONVERSATION_ITEMS_PER_READ, CONVERSATION_TURNS_PER_READ } from "./conversations/conversationHistory";
import "./graphs/pageAINode";
import "./operations/pageArtifact";
import { TeammateManagerPanel } from "./settings/pageTeammates";
import "./conversations/pageConversation";
import "./conversations/agentElementPage";
import "./operations/pageOperation";
import "./conversations/pageMessageCommand";
import { ReadState } from "./data/pageReadState";
import { useReadQuery } from "./data/readQuery";
import { useLiveInvalidation } from "./data/useLiveInvalidation";
import { qk } from "./data/queryKeys";
import "./data/queryClient";
import { ConversationActivityContext } from "./conversations/conversationActivityContext";
import { SessionExecutionControl } from "./sessions/sessionExecutionControl";
import { sessionCurrentFlowRunId } from "./sessions/sessionCurrentWorkControls";
import {
	buildSessionRuntimeIndex,
	buildSessionTree,
	TEAMMATES_GROUP_ID,
	graphTreeItemId,
	runningGraphIdsToAutoExpand,
	type TreeItem,
} from "./sessions/sessionTree";
import type { ActiveSubgraphContext } from "./graphs/subgraphCanvasProjection";
import { readGraphWorkspaceState, storeGraphWorkspaceState } from "./navigation/workspaceState";
import { FLOW_RUN_FIRST_READ_LEASE_MS } from "./flowRuns/flowRunFirstRead";
import { useVisibleTabStrip } from "./components/detailLayout";
import { SessionUnopenablePage, sessionSchemaRejection } from "./sessions/unopenableSessionRow";
import { treeItemForTab, tabRuntimeStatus, tabActivity } from "./navigation/tabStatus";
import { openTreeItem } from "./navigation/openTreeItem";
import { SessionDeletedContext } from "./sessions/deleteSessionButton";
import { SessionPicker, sessionTitle } from "./sessions/sessionHistory";
import { TreeRow } from "./sessions/sessionTreeRow";
import {
	WorkspaceTabOverflowOption,
	WorkspaceTab,
	tabElementId,
	tabPanelElementId,
} from "./navigation/tabStrip";
import { TabPanel, aiNodeConversationTab } from "./navigation/tabPanel";
import { NewNimblingButton } from "./navigation/newNimblingButton";
import { type CommandClient } from "./data/commandClient";
import type { ArchiveChange, SessionProcessDTO, SessionProcessesReadDTO } from "../server";
import { ENDED_PROCESSES_FIRST_SHOWN, ENDED_PROCESSES_PAGE } from "./operations/processPresentation";

const SettingsPage = lazy(() => import("./settings/pageSettings").then(module => ({ default: module.SettingsPage })));

/** A losing Cancel receipt stays visible even when live storage facts move the alarm into history. */
export function useReminderCancelFeedback(sessionId: string): ReadonlyMap<string, string> {
 const mutations = useMutationState({ filters: { mutationKey: ["reminder.cancel"] }, select: mutation => ({
  input: mutation.state.variables as Parameters<CommandClient["cancelReminderAsUser"]>[0] | undefined,
  error: mutation.state.error, status: mutation.state.status,
 }) });
 return useMemo(() => {
  const latest = new Map<string, string>();
  for (const mutation of mutations) {
   if (mutation.input?.sessionId !== sessionId) continue;
   if (mutation.status === "error") latest.set(mutation.input.reminderId, commandErrorMessage(mutation.error));
   else latest.delete(mutation.input.reminderId);
  }
  return latest;
 }, [mutations, sessionId]);
}


/** The left panel's collapsed state and width, kept in sessionStorage for this browser tab. */
export function useSidebarLayout() {
	const [navigationCollapsed, setNavigationCollapsed] = useState(() => {
		try { return sessionStorage.getItem("nimblings.navigation.collapsed") === "true"; } catch { return false; }
	});
	const toggleNavigation = () => setNavigationCollapsed(value => {
		try { sessionStorage.setItem("nimblings.navigation.collapsed", String(!value)); } catch { /* Browser storage may be unavailable. */ }
		return !value;
	});
	const [sidebarWidth, setSidebarWidth] = useState(() => {
		try {
			const saved = Number(sessionStorage.getItem("nimblings.navigation.width"));
			return Number.isFinite(saved) && saved >= 184 && saved <= 640 ? saved : 264;
		} catch { return 264; }
	});
	const resizeSidebar = (width: number) => {
		const max = Math.max(184, Math.min(640, window.innerWidth - 320));
		const next = Math.min(max, Math.max(184, Math.round(width)));
		setSidebarWidth(next);
		try { sessionStorage.setItem("nimblings.navigation.width", String(next)); } catch { /* Browser storage may be unavailable. */ }
	};
	return { navigationCollapsed, toggleNavigation, sidebarWidth, resizeSidebar };
}


export function recordTabVisit(
	recentTabIds: readonly string[],
	tabId: string,
): string[] {
	return [tabId, ...recentTabIds.filter((candidate) => candidate !== tabId)];
}

export function pruneTabVisits(
	recentTabIds: readonly string[],
	tabs: readonly Pick<WebTab, "id">[],
): string[] {
	const available = new Set(tabs.map((tab) => tab.id));
	return recentTabIds.filter((tabId) => available.has(tabId));
}

export function mostRecentRemainingTab(
	recentTabIds: readonly string[],
	tabs: readonly Pick<WebTab, "id" | "pinned">[],
	closedTabId: string,
): string | undefined {
	const available = new Set(
		tabs.filter((tab) => tab.id !== closedTabId).map((tab) => tab.id),
	);
	const recentNonCaptain = recentTabIds.find(
		(tabId) =>
			tabId !== closedTabId && tabId !== "captain" && available.has(tabId),
	);
	if (recentNonCaptain) return recentNonCaptain;
	return available.has("captain") ? "captain" : tabs.find((tab) => tab.pinned)?.id;
}


type ReadPage = (page: { limit: number; before?: string }) => Promise<SessionProcessesReadDTO>;

/**
 * The Processes list as the left column shows it: the first page of ended processes, then `extraPages`
 * more, each fetched by the cursor the previous page returned (never a bigger limit, so no request can
 * pass the server's page size). Running processes come with every page; the first page's are kept.
 * Ended ones are merged by process identity, so a process that ended while paging is not listed twice.
 */
export async function readProcessPages(read: ReadPage, extraPages: number): Promise<SessionProcessesReadDTO> {
	const first = await read({ limit: ENDED_PROCESSES_FIRST_SHOWN });
	if (first.status !== "ok") return first;
	const live = first.processes.slice(0, first.running_count);
	const seen = new Set(first.processes.map((process) => process.process_ref));
	const ended: SessionProcessDTO[] = first.processes.slice(first.running_count);
	let next = first.next_before;
	for (let page = 0; page < extraPages && next !== undefined; page += 1) {
		const more = await read({ limit: ENDED_PROCESSES_PAGE, before: next });
		if (more.status !== "ok") break;
		const liveRefs = new Set(live.map((process) => process.process_ref));
		for (const process of more.processes.slice(more.running_count)) {
			if (seen.has(process.process_ref) || liveRefs.has(process.process_ref)) continue;
			seen.add(process.process_ref);
			ended.push(process);
		}
		next = more.next_before;
	}
	return { ...first, processes: [...live, ...ended], ...(next !== undefined ? { next_before: next } : { next_before: undefined }) };
}

 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)

export function App() {
	const [navigation, setNavigation] = useWorkspaceNavigation();
	const [deleted, setDeleted] = useState<{ bytes: number }>();
	useEffect(() => {
		if (!deleted) return;
		const timer = setTimeout(() => setDeleted(undefined), 4000);
		return () => clearTimeout(timer);
	}, [deleted]);
	const onDeleted = (id: string, bytes: number) => {
		setDeleted({ bytes });
		setNavigation(current => {
			const target = current.selection.kind === "history" ? current.selection.returnTo : current.selection;
			return {
				selection: target && "sessionId" in target && target.sessionId === id ? { kind: "history" } : current.selection,
				draftSessionId: current.draftSessionId === id ? undefined : current.draftSessionId,
			};
		});
	};
	const selection = navigation.selection;
	const sessionId = selectedPublishedSessionId(selection);
	const acceptedSessionIds = useAcceptedInputSessions();
	const sessions = useReadQuery(qk.sessions, ({ readClient }) => readClient.sessionList());
	const publishedSessionIds = useMemo(() => [...acceptedSessionIds, ...(sessions.displayData?.status === "ok" ? sessions.displayData.sessions.map((session) => session.session_id) : [])], [acceptedSessionIds, sessions.displayData]);
	const setSelection = useCallback((update: WorkspaceSelection | ((current: WorkspaceSelection) => WorkspaceSelection)) => {
		setNavigation((current) => reconcileWorkspacePublication(selectWorkspaceNavigation(current, typeof update === "function" ? update(current.selection) : update), publishedSessionIds));
	}, [publishedSessionIds, setNavigation]);
	const publishedDraftId = navigation.draftSessionId && publishedSessionIds.includes(navigation.draftSessionId) ? navigation.draftSessionId : undefined;
	useEffect(() => { if (publishedDraftId) setNavigation((current) => reconcileWorkspacePublication(current, publishedSessionIds)); }, [publishedDraftId, publishedSessionIds, setNavigation]);
	const newConversation = () => setNavigation((current) => openWorkspaceDraft(current, publishedSessionIds));
	const showHistory = () => {
		void sessions.refetch();
		setSelection((current) => current.kind === "history" ? current : { kind: "history", returnTo: current });
	};
	const chooseSession = (id: string) => setSelection({ kind: "session", sessionId: id });
	const workspace = useReadQuery(["workspace", "bootstrap"], ({ timeoutMs }) => workspaceClient.bootstrap({ timeoutMs }), { enabled: selection.kind === "starting" || selection.kind === "draft" || selection.kind === "history" });
	const bootstrap = workspace.displayData;
	useEffect(() => {
		if (selection.kind === "starting" && bootstrap?.status === "ok") setSelection((current) => completeWorkspaceBootstrap(current, bootstrap.initial_draft_session_id));
	}, [bootstrap, selection.kind, setSelection]);
	const [teammatesOpen, setTeammatesOpen] = useState(false);
	const [settingsInitialSection, setSettingsInitialSection] = useState<
		"setup" | "models"
	>("models");
	const [settingsOpen, setSettingsOpen] = useState(() => {
		try {
			return sessionStorage.getItem("nimblings.settings.open") === "true";
		} catch {
			return false;
		}
	});
	function showSettings(open: boolean, initialSection: "setup" | "models" = "models") {
		if (open) setSettingsInitialSection(initialSection);
		setSettingsOpen(open);
		try {
			sessionStorage.setItem("nimblings.settings.open", String(open));
		} catch {
			/* Storage can be disabled by the browser. */
		}
	}

	const selectedSession =
		sessions.displayData?.status === "ok"
			? sessions.displayData.sessions.find(
					(session) => session.session_id === sessionId,
				)
			: undefined;
	return (
		<SessionDeletedContext.Provider value={onDeleted}>
			{deleted && <div className="session-deleted-notice" role="status">
				Session deleted.{deleted.bytes > 0 && ` Freed ${deleted.bytes.toLocaleString()} bytes.`}
			</div>}
			<div hidden={settingsOpen || teammatesOpen}>
				{selection.kind === "starting" ? (
					<div className="session-browser"><div className="session-browser-inner">
						<header className="session-browser-header"><div className="session-browser-title"><NimblingsLogo size={48} /><h1>Nimblings</h1></div>
							<OpenWorkspaceFilesLink />
							<button type="button" className="text-button" onClick={newConversation}><Plus size={16} /> New conversation</button>
							<button type="button" className="text-button" onClick={showHistory}><History size={16} /> Session history</button>
							<button type="button" className="text-button" onClick={() => setTeammatesOpen(true)}><Users size={16} /> Teammates</button>
							<button type="button" className="text-button" onClick={() => showSettings(true)}><Settings2 size={16} /> Settings</button>
						</header><ReadState query={workspace} label="Workspace" />
					</div></div>
				) : selection.kind === "history" ? (
					<SessionPicker
						sessions={sessions.displayData?.sessions ?? []}
						workspaceRoot={bootstrap?.workspace_root}
						loading={sessions.isLoading}
						error={sessions.error}
						onChoose={chooseSession}
						onNew={newConversation}
						onBack={selection.returnTo ? () => setSelection((current) => current.kind === "history" && current.returnTo ? current.returnTo : current) : undefined}
						onOpenTeammates={() => setTeammatesOpen(true)}
						onRefresh={() => void sessions.refetch()}
						onOpenSettings={() => showSettings(true)}
					/>
				) : selection.kind === "draft" ? (
					<DraftConversation
						key={selection.sessionId}
						sessionId={selection.sessionId}
						modelSelection={bootstrap?.captain_model_selection}
						setup={bootstrap?.setup}
						onHistory={showHistory}
						onNew={newConversation}
						onSettings={() => showSettings(true)}
						onOpenSetupGuide={() => showSettings(true, "setup")}
						onTeammates={() => setTeammatesOpen(true)}
					/>
				) : (
					<SessionWorkspace
						key={selection.sessionId}
						sessionId={selection.sessionId}
						initialDraft={acceptedSessionIds.includes(selection.sessionId)}
						onTeammates={() => setTeammatesOpen(true)}
						sessionTitle={
							selectedSession ? sessionTitle(selectedSession) : "Nimblings"
						}
						onChooseSession={showHistory}
						onCreateSession={newConversation}
						onOpenSettings={() => showSettings(true)}
					/>
				)}
			</div>
			{settingsOpen ? (
				<Suspense fallback={<div className="empty-panel" role="status">Loading settings…</div>}>
					<SettingsPage
						sessionId={sessionId ?? undefined}
						initialSection={settingsInitialSection}
						onClose={() => showSettings(false)}
					/>
				</Suspense>
			) : null}
			{teammatesOpen ? <main className="workspace-definitions"><button type="button" className="text-button" onClick={() => setTeammatesOpen(false)}><X size={16} /> Close Teammates</button><TeammateManagerPanel /></main> : null}
		</SessionDeletedContext.Provider>
	);
}

export function SessionWorkspace(props: {
	initialDraft?: boolean;
	onTeammates: () => void;
	sessionId: string;
	sessionTitle: string;
	onChooseSession: () => void;
	onCreateSession: () => void;
	onOpenSettings: () => void;
}) {
	const navigationQueryClient = useQueryClient();
	const [sidebarVariableFocus, setSidebarVariableFocus] = useState<{
		graphId: string;
		sourceKey: string;
		names: readonly string[];
	} | null>(null);
	const [pageActionsSlot, setPageActionsSlot] = useState<HTMLElement | null>(null);
	const { navigationCollapsed, toggleNavigation, sidebarWidth, resizeSidebar } = useSidebarLayout();

	const session = useReadQuery(qk.session(props.sessionId),
		({ readClient }) => readClient.sessionPage(props.sessionId),
		{ refetchInterval: (query) => query.state.data?.status === "ok" &&
			query.state.data.execution_control?.status === "pausing" ? 500 : false },
	);
	const tree = useReadQuery(qk.tree(props.sessionId), ({ readClient }) =>
		readClient.elementTree(props.sessionId),
	);
	const live = useLiveInvalidation(props.sessionId);
	// Only a workspace first opened from a draft needs the draft bootstrap screen.
	// Later receipts must not turn an already mounted formal workspace back into a draft.
	const [initialDraft] = useState(props.initialDraft === true);
	const firstConversation = useReadQuery(qk.conversation(props.sessionId, "conversation_captain", "all"),
		({ readClient }) => readClient.conversation(props.sessionId, "conversation_captain", undefined, {turnLimit: 1, itemLimit: CONVERSATION_ITEMS_PER_READ, actualTurns: true}),
		{ enabled: initialDraft });
	const sessionData =
		session.displayData?.status === "ok" ? session.displayData : undefined;
	const archiveKey = qk.archivedItems(props.sessionId);
	const archive = useQuery({
		queryKey: archiveKey,
		queryFn: () => workspaceClient.archivedItems(props.sessionId),
		enabled: Boolean(sessionData),
	});
	const archiveMutation = useMutation({
		mutationFn: (change: ArchiveChange) => workspaceClient.setArchivedItem(props.sessionId, change),
		onSuccess: async record => {
			await navigationQueryClient.cancelQueries({ queryKey: archiveKey });
			navigationQueryClient.setQueryData(archiveKey, record);
		},
		onError: () => navigationQueryClient.invalidateQueries({ queryKey: archiveKey }),
	});
	// How many pages of ended processes the user asked for; browser-local, like the rest of the layout.
	const [endedProcessPages, setEndedProcessPages] = useState(() => {
		try {
			const saved = Number(localStorage.getItem(`nimblings.processes.pages:${props.sessionId}`));
			return Number.isSafeInteger(saved) && saved >= 0 && saved <= 100_000 ? saved : 0;
		} catch { return 0; }
	});
	const showMoreEndedProcesses = () => setEndedProcessPages((value) => {
		const next = Math.min(100_000, value + 1);
		try { localStorage.setItem(`nimblings.processes.pages:${props.sessionId}`, String(next)); } catch { /* Browser storage may be unavailable. */ }
		return next;
	});
	const processes = useReadQuery(qk.processes(props.sessionId, endedProcessPages),
		({ readClient }) => readProcessPages((page) => readClient.processes(props.sessionId, page), endedProcessPages),
		// A Session that does not exist gets no Processes read: wait until its page has loaded.
		{ enabled: session.displayData?.status === "ok" });
	const reminderCancelFeedback = useReminderCancelFeedback(props.sessionId);
	const background = useMemo(() => {
		const model = buildSessionBackgroundViewModel(sessionData, processes.displayData?.status === "ok" ? processes.displayData : undefined);
		return { rows: model.rows.map(row => {
			const error = row.reminder && reminderCancelFeedback.get(row.reminder.reminder_id);
			return error ? { ...row, reminderCancelError: error } : row;
		}) };
	}, [sessionData, processes.displayData, reminderCancelFeedback]);
	const [selectedBackgroundId, setSelectedBackgroundId] = useState<string>();
	const [selectedBackgroundOwnerId, setSelectedBackgroundOwnerId] = useState<string>();
	const [selectedAsyncWork, setSelectedAsyncWork] = useState<SelectedAsyncWork>();
	const selectedAsyncRef = useRef(selectedAsyncWork);
	const cancelledAsyncDetail = useRef<string | undefined>(undefined);
	selectedAsyncRef.current = selectedAsyncWork;
	const treeContentRef = useRef<HTMLDivElement>(null);
	const [conversationFocus, setConversationFocus] = useState<ConversationItemFocusRequest>();
	const conversationFocusSequence = useRef(0);
	const [activeSubgraph, setActiveSubgraph] = useState<ActiveSubgraphContext | null>(null);
	const handleActiveSubgraphChange = useCallback((next: ActiveSubgraphContext | null) => {
		setActiveSubgraph((current) => {
			if (!current && !next) return current;
			if (
				current &&
				next &&
				current.parentGraphId === next.parentGraphId &&
				current.parentGraphVersionId === next.parentGraphVersionId &&
				current.parentGraphPreviewId === next.parentGraphPreviewId &&
				current.parentFlowRunId === next.parentFlowRunId &&
				current.targetGraphId === next.targetGraphId &&
				current.callPathKey === next.callPathKey &&
				current.mode === next.mode &&
				current.variableBindings === next.variableBindings &&
				current.liveVariables === next.liveVariables
			) {
				return current;
			}
			return next;
		});
	}, []);
	const [initialGraphWorkspace] = useState(() =>
		readGraphWorkspaceState(props.sessionId),
	);
	const [tabs, setTabs] = useState<WebTab[]>(initialGraphWorkspace.tabs);
	const [activeTabId, setActiveTabId] = useState<string>(() =>
		initialGraphWorkspace.activeGraphId
			? graphTreeItemId(initialGraphWorkspace.activeGraphId)
			: "captain",
	);
	const activeTabIdRef = useRef(activeTabId);
	activeTabIdRef.current = activeTabId;
	const activeTabForSubgraph = tabs.find((t) => t.id === activeTabId);
	const effectiveActiveSubgraph =
		activeSubgraph &&
		activeTabForSubgraph?.kind === "graph" &&
		activeTabForSubgraph.graphId === activeSubgraph.parentGraphId
			? activeSubgraph
			: null;
	const items = useMemo(
		() =>
			buildSessionTree(
				sessionData,
				tree.displayData?.status === "ok" ? tree.displayData : undefined,
				processes.displayData?.status === "ok" ? processes.displayData : undefined,
				background,
				effectiveActiveSubgraph,
				archive.data,
			),
		[sessionData, tree.displayData, processes.displayData, background, effectiveActiveSubgraph, archive.data],
	);
	const runtimeIndex = useMemo(
		() =>
			buildSessionRuntimeIndex(
				sessionData,
				tree.displayData?.status === "ok" ? tree.displayData : undefined,
			),
		[sessionData, tree.displayData],
	);
	const captainTreeItem = items.find((item) => item.kind === "captain");
	const [recentTabIds, setRecentTabIds] = useState<string[]>(() =>
		initialGraphWorkspace.recentTabIds.length
			? initialGraphWorkspace.recentTabIds
			: ["captain"],
	);
	const readMarks = useReadMarks(props.sessionId);
	const treeItemUnread = (item: TreeItem) => isTerminalMarkerStatus(item.status) && isUnread(readMarks.marks, item.id, item.terminalKey);
	// Only finished work can be "seen": opening a running item must not pre-mark the result it has not produced yet.
	const markTreeItemRead = (item: TreeItem) => { if (item.terminalKey && isTerminalMarkerStatus(item.status)) readMarks.mark(item.id, item.terminalKey); };
	const [expanded, setExpanded] = useState<Set<string>>(
		() => new Set([TEAMMATES_GROUP_ID, "graphs", "processes", "section:archived:nimblings", "section:archived:conversations", "section:archived:graphs"]),
	);
	useEffect(() => {
		if (!effectiveActiveSubgraph?.targetGraphId) return;
		const targetTreeId = graphTreeItemId(effectiveActiveSubgraph.targetGraphId);
		setExpanded((current) => {
			if (current.has("graphs") && current.has(targetTreeId)) return current;
			const next = new Set(current);
			next.add("graphs");
			next.add(targetTreeId);
			return next;
		});
	}, [effectiveActiveSubgraph?.targetGraphId, effectiveActiveSubgraph?.callPathKey]);
	const autoExpandedAgentIdsRef = useRef<Set<string>>(new Set());
	const autoExpandedFlowRunIdsRef = useRef<Set<string>>(new Set());
	useEffect(() => {
		const toExpand: string[] = [];
		const visit = (list: readonly TreeItem[]) => {
			for (const item of list) {
				if (
					(item.kind === "captain" || item.kind === "teammate") &&
					(item.children?.length ?? 0) > 0 &&
					!autoExpandedAgentIdsRef.current.has(item.id)
				) {
					autoExpandedAgentIdsRef.current.add(item.id);
					toExpand.push(item.id);
				}
				if (item.children?.length) visit(item.children);
			}
		};
		visit(items);
		if (toExpand.length === 0) return;
		setExpanded((current) => {
			const next = new Set(current);
			for (const id of toExpand) next.add(id);
			return next;
		});
	}, [items]);
	const contentSurfaceRef = useRef<HTMLDivElement>(null);
	const [blockerFocus,setBlockerFocus] = useState<{selector:string;fallbackSelector?:string} | null>(null);
	const [blockerFocusStatus,setBlockerFocusStatus] = useState<string | null>(null);
	useEffect(() => {
		if (!blockerFocus) return;
		const focus = (selector: string) => {
			const target = document.querySelector<HTMLElement>(selector);
			if (!target) return false;
			target.tabIndex = target.tabIndex < 0 ? -1 : target.tabIndex;
			target.scrollIntoView({block:"center"}); target.focus({preventScroll:true});
			setBlockerFocus(null);
			return true;
		};
		if (focus(blockerFocus.selector)) return;
		const observer = new MutationObserver(() => { focus(blockerFocus.selector); });
		observer.observe(document.body,{subtree:true,childList:true});
		const timer = window.setTimeout(() => {
			if (blockerFocus.fallbackSelector) focus(blockerFocus.fallbackSelector);
			setBlockerFocus(null);
			setBlockerFocusStatus("This item is no longer visible. It may have finished or left the queue; check the current page before acting.");
		},3000);
		return () => { observer.disconnect(); window.clearTimeout(timer); };
	},[blockerFocus]);
	const tabScrollPositionsRef = useRef(
		new Map<string, { left: number; top: number }>(),
	);
	const refetchSession = session.refetch;
	const refreshFlowRun = useCallback(async (graphId: string, flowRunId: string) => {
		const fresh = await refetchSession();
		const data = fresh.data;
		if (fresh.error || data?.status !== "ok") return;
		setTabs((current) => current.map((tab) => reconcileFlowRunReceipt(tab, graphId, flowRunId, data)));
	}, [refetchSession]);
	const awaitingFlowRuns = JSON.stringify(tabs.flatMap((tab) =>
		tab.kind === "graph" && tab.graphId && tab.graphAwaitingRunId ? [[tab.graphId, tab.graphAwaitingRunId]] : []));
	useEffect(() => {
		// The fallback belongs to the workspace, so leaving this Graph does not strand Latest.
		const pending = JSON.parse(awaitingFlowRuns) as Array<[string, string]>;
		const timers = pending.map(([graphId, flowRunId]) => setTimeout(() => {
			void refreshFlowRun(graphId, flowRunId);
		}, FLOW_RUN_FIRST_READ_LEASE_MS));
		return () => { for (const timer of timers) clearTimeout(timer); };
	}, [awaitingFlowRuns, refreshFlowRun]);

	useEffect(() => {
		if (!captainTreeItem) return;
		setTabs((current) => {
			const captainTab: WebTab = {
				id: "captain",
				kind: "captain",
				title: captainTreeItem.label,
				pinned: true,
				elementId: captainTreeItem.id,
			};
			return [captainTab, ...current.filter((tab) => tab.id !== "captain")];
		});
	}, [captainTreeItem]);

	useEffect(() => {
		if (!sessionData) return;
		const graphNames = new Map([
			...(sessionData.preview_graphs ?? []).map(
				(graph) => [graph.graph_id, graph.name] as const,
			),
			...sessionData.graphs.map(
				(graph) => [graph.graph_id, graph.name] as const,
			),
		]);
		setTabs((current) => {
			const next = current
				.filter((tab) =>
					tab.kind === "graph"
						? Boolean(tab.graphId) && graphNames.has(tab.graphId ?? "")
						: tab.kind !== "variable" ||
							(Boolean(tab.graphId) && graphNames.has(tab.graphId ?? "")),
				)
				.map((tab) => {
					if (tab.kind !== "graph" || !tab.graphId) return tab;
					return syncLatestGraphTab({ ...tab, title: graphTabTitle(tab, sessionData) }, sessionData);
				});
			return next;
		});
		const runningGraphsToExpand = runningGraphIdsToAutoExpand(
			sessionData.active_flow_runs,
			autoExpandedFlowRunIdsRef.current,
		);
		if (runningGraphsToExpand.length > 0) {
			setExpanded((current) => {
				const next = new Set(current);
				for (const id of runningGraphsToExpand) next.add(id);
				return next;
			});
		}
	}, [sessionData]);

	useEffect(() => {
		if (!tabs.length) return;
		// Validate one committed workspace. React can replay a tabs updater before a
		// newly opened tab is appended; that intermediate list must not undo its selection.
		if (!tabs.some((tab) => tab.id === activeTabId)) {
			const fallback = mostRecentRemainingTab(recentTabIds, tabs, activeTabId) ?? "captain";
			setActiveTabId((current) => current === activeTabId ? fallback : current);
		}
		const remainingVisits = pruneTabVisits(recentTabIds, tabs);
		if (remainingVisits.length !== recentTabIds.length) {
			setRecentTabIds((current) => current === recentTabIds ? remainingVisits : current);
		}
	}, [activeTabId, recentTabIds, tabs]);

	useEffect(() => {
		if (!sessionData) return;
		storeGraphWorkspaceState(props.sessionId, tabs, activeTabId, recentTabIds);
	}, [activeTabId, props.sessionId, recentTabIds, sessionData, tabs]);

	const tabStrip = useVisibleTabStrip(activeTabId, tabs);

	useLayoutEffect(() => {
		const surface = contentSurfaceRef.current;
		if (!surface) return;
		const savedPosition = tabScrollPositionsRef.current.get(activeTabId);
		surface.scrollTo({
			left: savedPosition?.left ?? 0,
			top: savedPosition?.top ?? 0,
		});
		const remember = () => {
			tabScrollPositionsRef.current.set(activeTabId, {
				left: surface.scrollLeft,
				top: surface.scrollTop,
			});
		};
		// Remember while the old page still exists. Effect cleanup runs after DOM
		// replacement, when a shorter next page can already have clamped scrollTop.
		surface.addEventListener("scroll", remember, { passive: true });
		return () => surface.removeEventListener("scroll", remember);
	}, [activeTabId]);

	const selectAsyncWork = useCallback((work: SelectedAsyncWork | undefined, options?: {toggle?: boolean; reveal?: boolean; fromDetail?: boolean}) => {
		if (options?.fromDetail && work && work.operationId === cancelledAsyncDetail.current) return;
		const previous = selectedAsyncRef.current;
		const next = options?.toggle && previous?.kind === work?.kind && previous?.operationId === work?.operationId ? undefined : work;
		// Automatic detail synchronization must respect an explicit cancellation
		// made by the click that also opens that very detail.
		if (!options?.fromDetail) {
			if (next) cancelledAsyncDetail.current = undefined;
			else if (previous) cancelledAsyncDetail.current = previous.operationId;
			setSelectedBackgroundOwnerId(undefined);
		}
		selectedAsyncRef.current = next;
		setSelectedAsyncWork(next);
		if (!options?.fromDetail || next) setSelectedBackgroundId(undefined);
		if (!next || options?.reveal === false) return;
		const relation = selectedAsyncRelationship(background, next, items);
		if (!relation) return;
		if (navigationCollapsed) toggleNavigation();
		setExpanded(current => new Set([...current, ...relation.ownerAncestors, ...relation.workAncestors]));
		setBlockerFocus({selector: `[data-background-id="${CSS.escape(relation.rowId)}"]`});
	}, [background, items, navigationCollapsed, toggleNavigation]);
	useEffect(() => {
		const clear = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") selectAsyncWork(undefined); };
		document.addEventListener("keydown", clear);
		return () => document.removeEventListener("keydown", clear);
	}, [selectAsyncWork]);
	const openTab = useCallback(async (requested: WebTab, options?: { preserveAsyncSelection?: boolean }) => {
		if (!options?.preserveAsyncSelection) {
			const work = requested.kind === "operation" && requested.snapshotEventSeq === undefined
				? background.rows.find(row => (row.kind === "shell" || row.kind === "spawn") && (row.process?.operation_id ?? row.agent?.agent_spawn_id) === requested.operationId) : undefined;
			selectAsyncWork(work && (work.kind === "shell" || work.kind === "spawn") ? {kind:work.kind, operationId:requested.operationId!} : undefined, {reveal:false});
			if (requested.kind === "operation") cancelledAsyncDetail.current = undefined;
		}
		const active = tabs.find(item => item.id === activeTabId);
		const continued = agentConversationContinuation(requested, active);
		const replacesId = continued !== requested ? active?.id : undefined;
		if (replacesId && continued.conversationId) {
			const conversationId = continued.conversationId;
			await navigationQueryClient.prefetchQuery({queryKey: qk.conversation(props.sessionId, conversationId, "window:all"),
				queryFn: readQueryFn(({ readClient }) => readClient.conversation(props.sessionId, conversationId, undefined, {turnLimit: CONVERSATION_TURNS_PER_READ, itemLimit: CONVERSATION_ITEMS_PER_READ, actualTurns: true}))});
		}
		requested = continued;
		// One conversation, one page: a node's conversation opens as its Teammate's page, or as the
		// conversation's own page when the node has no Teammate (or ran in an earlier conversation).
		if (requested.kind === "ai-node") requested = await aiNodeConversationTab(navigationQueryClient, props.sessionId, requested) ?? requested;
		const tab = requested.kind === "ai-node" ? aiNodeExecutionTab(requested) : requested;
		if (!tab) return;
		const originTab = (tab.conversationTurnId || ["operation", "message", "artifact"].includes(tab.kind)) && !tab.returnTab
			? tabs.find((item) => item.id === activeTabId && item.id !== tab.id)
			: undefined;
		const nextTab: WebTab =
			tab.kind === "graph" && tab.graphId
				? syncLatestGraphTab({
						...tab,
						graphMode: graphTabMode(tab),
						title: graphTabTitle(tab, sessionData),
					}, sessionData)
				: originTab ? { ...tab, returnTab: originTab.kind === "graph" ? { ...originTab, graphMode: originTab.graphFlowRunId ? "run" : "version" } : originTab } : tab;
		setTabs((current) => {
			const next = replacesId ? current.filter(item => item.id !== replacesId || item.id === nextTab.id) : current;
			return next.some(item => item.id === nextTab.id)
				? next.map(item => item.id === nextTab.id ? mergeWebTab(item, nextTab) : item)
				: [...next, nextTab];
		});
		setActiveTabId(nextTab.id);
		setRecentTabIds((current) => recordTabVisit(current, nextTab.id));
	}, [tabs, activeTabId, sessionData, navigationQueryClient, props.sessionId, background, selectAsyncWork]);

	const activeTab = tabs.find((tab) => tab.id === activeTabId);
	const previousAsyncTab = useRef(activeTabId);
	useEffect(() => {
		if (previousAsyncTab.current === activeTabId) return;
		previousAsyncTab.current = activeTabId;
		if (activeTab?.kind === "operation" && activeTab.snapshotEventSeq === undefined && selectedAsyncRef.current?.operationId === activeTab.operationId) return;
		const row = activeTab?.kind === "operation" && activeTab.snapshotEventSeq === undefined ? background.rows.find(row => (row.kind === "shell" || row.kind === "spawn") && (row.process?.operation_id ?? row.agent?.agent_spawn_id) === activeTab.operationId) : undefined;
		selectAsyncWork(row && (row.kind === "shell" || row.kind === "spawn") ? {kind: row.kind, operationId: activeTab!.operationId!} : undefined, {reveal: false, fromDetail:true});
	}, [activeTabId, activeTab, background, selectAsyncWork]);
	const selectedRelationship = useMemo(() => selectedAsyncRelationship(background, selectedAsyncWork, items)
		?? backgroundRelationshipForRow(background.rows.find(row => row.id === selectedBackgroundId), items),
	[background, selectedAsyncWork, selectedBackgroundId, items]);
	const activeTreeItem = treeItemForTab(activeTab, items);
	const selectedOwnerId = activeTreeItem?.id === selectedBackgroundOwnerId ? selectedBackgroundOwnerId : undefined;
	const ownerRelationships = useMemo(() => selectedOwnerId ? backgroundRelationshipsForOwner(background, selectedOwnerId, items) : undefined,
		[background, selectedOwnerId, items]);
	useEffect(() => {
		if (conversationFocus && conversationFocus.tabId !== activeTabId) setConversationFocus(undefined);
	}, [activeTabId, conversationFocus]);
	// The result shown in the active tab counts as seen while that tab is in front.
	useEffect(() => {
		const item = treeItemForTab(activeTab, items);
		if (item?.terminalKey && isTerminalMarkerStatus(item.status)) readMarks.mark(item.id, item.terminalKey);
	}, [activeTab, items, readMarks.mark]);

	const rejection = sessionSchemaRejection(session.data);
	if (rejection !== undefined) return <SessionUnopenablePage sessionId={props.sessionId} reason={rejection} onChooseSession={props.onChooseSession} onCreateSession={props.onCreateSession} />;

	if (initialDraft && (!sessionData || !captainTreeItem || !tabs.some(tab => tab.id === "captain") || firstConversation.displayData?.status !== "ok") && !session.isError && !firstConversation.isError) return <DraftConversation sessionId={props.sessionId} onHistory={props.onChooseSession} onNew={props.onCreateSession} onSettings={props.onOpenSettings} onTeammates={props.onTeammates} />;

	if (session.displayData?.status === "not_found") {
		return (
			<div className="empty-screen">
				<h1>Session not found</h1>
				<p>{props.sessionId}</p>
				<button
					type="button"
					className="primary-button"
					onClick={props.onChooseSession}
				>
					Choose session
				</button>
			</div>
		);
	}

	const closeTab = (tabId: string) => {
		setTabs((current) => current.filter((tab) => tab.id !== tabId || tab.pinned));
	};
	const activateTab = (tabId: string) => {
		const tab = tabs.find(tab => tab.id === tabId);
		if (tab?.kind !== "operation") {
			selectAsyncWork(undefined);
			const owner = treeItemForTab(tab, items);
			if (owner && backgroundOwnerConversationId(owner)) setSelectedBackgroundOwnerId(owner.id);
		}
		else {
			cancelledAsyncDetail.current = undefined;
			const work = tab.snapshotEventSeq === undefined ? background.rows.find(row => (row.kind === "shell" || row.kind === "spawn") && (row.process?.operation_id ?? row.agent?.agent_spawn_id) === tab.operationId) : undefined;
			selectAsyncWork(work && (work.kind === "shell" || work.kind === "spawn") ? {kind:work.kind, operationId:tab.operationId!} : undefined, {reveal:false});
		}
		setActiveTabId(tabId);
		setRecentTabIds((current) => recordTabVisit(current, tabId));
	};
	const updateGraphFocus = (
		graphId: string,
		graphFocus: WebTab["graphFocus"],
	) => {
		setTabs((current) =>
			current.map((tab) =>
				tab.kind === "graph" && tab.graphId === graphId
					? { ...tab, graphFocus }
					: tab,
			),
		);
	};
	const updateSidebarVariableFocus = (
		graphId: string,
		sourceKey: string,
		names: readonly string[] | undefined,
	) => {
		setSidebarVariableFocus((current) => {
			if (!names) return current?.graphId === graphId ? null : current;
			if (current?.graphId === graphId && current.sourceKey === sourceKey &&
				current.names.length === names.length && current.names.every((name, index) => name === names[index])) return current;
			return { graphId, sourceKey, names };
		});
	};
	const updateTabTitle = (tabId: string, title: string) => {
		setTabs((current) =>
			current.some((tab) => tab.id === tabId && (tab.title !== title || tab.titleIsDefault))
				? current.map((tab) => (tab.id === tabId ? withPageTitle(tab, title) : tab))
				: current,
		);
	};
	const handleTabKeyDown = (
		event: KeyboardEvent<HTMLButtonElement>,
		index: number,
	) => {
		let nextIndex = index;
		switch (event.key) {
			case "ArrowRight":
				nextIndex += 1;
				break;
			case "ArrowLeft":
				nextIndex -= 1;
				break;
			case "Home":
				nextIndex = 0;
				break;
			case "End":
				nextIndex = tabs.length - 1;
				break;
			default:
				return;
		}
		event.preventDefault();
		const normalizedIndex = (nextIndex + tabs.length) % tabs.length;
		const nextTab = tabs[normalizedIndex];
		if (!nextTab) return;
		activateTab(nextTab.id);
		requestAnimationFrame(() =>
			document.getElementById(tabElementId(nextTab.id))?.focus(),
		);
	};

	return (
		<IdentityAvatarProvider key={props.sessionId} sessionId={props.sessionId}
			captainConversationId={captainTreeItem?.conversationId} avatarIds={sessionData?.conversation_avatar_ids}>
		<ConversationActivityContext.Provider value={{
			live,
			sessionStatus: sessionData?.execution_control?.status,
			readStateUncertain: !sessionData || session.isError || session.readUnavailable,
		}}>
		<div className={`app-shell has-sidebar-resizer${navigationCollapsed ? " navigation-collapsed" : ""}`} style={{ "--sidebar-width": `${sidebarWidth}px` } as CSSProperties}>
			<aside className="left-panel">
				<div className="panel-header workspace-header">
					<div className="workspace-brand-row">
						<NimblingsLogo size={48} />
						<div className="workspace-brand-meta">
							<div className="workspace-brand-top">
								<div className="workspace-brand-name">Nimblings</div>
								<OpenWorkspaceFilesLink sessionId={props.sessionId} />
							</div>
							<div className="panel-actions workspace-toolbar">
								<button
									type="button"
									className="icon-button"
									onClick={props.onChooseSession}
									title="Start page & sessions"
									aria-label="Choose session"
								>
									<Home size={16} />
								</button>
								<button
									type="button"
									className="icon-button"
									onClick={props.onCreateSession}
									title="New conversation"
									aria-label="New conversation"
								>
									<Plus size={16} />
								</button>
								<NewNimblingButton sessionId={props.sessionId} openTab={tab => {
									setExpanded(current => current.has(TEAMMATES_GROUP_ID) ? current : new Set([...current, TEAMMATES_GROUP_ID]));
									void openTab(tab);
								}} />
								<button
									type="button"
									className="icon-button"
									onClick={() =>
										openTab({
											id: "teammates",
											kind: "teammates",
											title: "Teammates",
										})
									}
									title="Teammates"
									aria-label="Teammates"
								>
									<Users size={16} />
								</button>
								<button
									type="button"
									className="icon-button workspace-settings-icon"
									onClick={props.onOpenSettings}
									title="Settings"
									aria-label="Settings"
								>
									<Settings2 size={16} />
								</button>
							</div>
						</div>
					</div>
					<div className="session-title" title={props.sessionTitle}>
						{props.sessionTitle}
					</div>
				</div>
				<SessionExecutionControl sessionId={props.sessionId} session={sessionData} onOpenReopenReport={() => void openTab(reopenReportTab)} />
				<ReadState query={tree} label="Session tree" />
				{archive.isError && <p role="alert">Could not load archived items.</p>}
				{archiveMutation.error && <p role="alert">{archiveMutation.error.message}</p>}
				<nav className="tree-nav" aria-label="Session Tree">
					<div className="session-tree-content" ref={treeContentRef}>
					<SessionBackgroundLinks contentRef={treeContentRef} relationship={selectedRelationship} ownerRelationships={ownerRelationships} collapsed={navigationCollapsed} expanded={expanded} />
					{items.map((item) => (
						<TreeRow
							key={item.id}
							item={item}
							depth={0}
							activeId={activeTreeItem?.kind === "nimbling" ? activeTreeItem.id : activeTab?.elementId ?? activeTab?.id}
							selectedBackgroundId={selectedRelationship?.rowId ?? selectedBackgroundId}
								variableFocus={activeTab?.kind === "graph" && activeTab.graphId === sidebarVariableFocus?.graphId ? sidebarVariableFocus : null}
								sessionPaused={sessionData?.execution_control?.status === "paused"}
								currentFlowRunId={sessionData ? sessionCurrentFlowRunId(sessionData) : undefined}
							sessionId={props.sessionId}
							expanded={expanded}
							onArchive={archive.data ? archiveMutation.mutate : undefined}
							archivePending={archiveMutation.isPending}
							onToggle={(id) =>
								setExpanded((current) => {
									const next = new Set(current);
									if (next.has(id)) next.delete(id);
									else next.add(id);
									return next;
								})
							}
						onOpen={(treeItem, detail) => {
							if (treeItem.kind === "show_more_processes") { showMoreEndedProcesses(); return; }
								const work = treeItem.backgroundWork;
								const reminder = work?.reminder;
								if (reminder) {
									selectAsyncWork(undefined);
									setSelectedBackgroundId(treeItem.id);
									const owner = reminder.owner;
									void (async () => {
										let tab: WebTab | undefined = owner.kind === "captain" && captainTreeItem ? { id: "captain", kind: "captain", title: captainTreeItem.label, elementId: captainTreeItem.id, pinned: true } : undefined;
										if (owner.kind === "teammate" && owner.teammate_id) {
											let name = owner.teammate_id;
											try {
												const detail = await navigationQueryClient.fetchQuery({ queryKey: qk.teammate(props.sessionId, owner.teammate_id), queryFn: readQueryFn(({ readClient }) => readClient.teammate(props.sessionId, owner.teammate_id!)) });
												if (detail.status === "ok") name = detail.teammate.name || name;
											} catch { /* A failed name read must not prevent opening the source conversation. */ }
											tab = openTeammateConversationTab(owner.teammate_id, name);
										}
										if (tab) {
											await openTab(tab, { preserveAsyncSelection: true });
											setConversationFocus({ sessionId: props.sessionId, conversationId: owner.conversation_id, toolInvocationId: reminder.reminder_id, turnId: reminder.origin.turn_id, itemId: reminder.origin.item_id, tabId: tab.id, requestId: ++conversationFocusSequence.current });
										}
									})();
									return;
								}
							const owner = backgroundOwnerConversationId(treeItem);
							const launch = work?.kind === "flow" && work.flow?.started_by === "captain_graph_run";
							const asyncWork = work?.kind === "shell" || work?.kind === "spawn"
								? { kind: work.kind, operationId: work.process?.operation_id ?? work.agent!.agent_spawn_id } : undefined;
							if (asyncWork) {
								selectAsyncWork(asyncWork, { toggle: true, reveal: false });
							} else if (owner || launch) {
								selectAsyncWork(undefined);
								if (owner) setSelectedBackgroundOwnerId(treeItem.id);
								else setSelectedBackgroundId(treeItem.id);
							}
							markTreeItemRead(treeItem);
							openTreeItem(treeItem, tab => openTab(tab, { preserveAsyncSelection: Boolean(asyncWork || owner || launch) }), updateGraphFocus, detail);
						}}
							isUnread={treeItemUnread}
							onEditDefinition={(teammateId) => openTab({ id: "teammates", kind: "teammates", title: "Teammates", teammateId: teammateId, focusTeammateModel: true })}
						/>
					))}
					</div>
				</nav>
			</aside>
			<div
				className="sidebar-resizer"
				role="separator"
				aria-label="Resize navigation"
				aria-orientation="vertical"
				aria-valuemin={184}
				aria-valuemax={Math.max(184, Math.min(640, typeof window === "undefined" ? 640 : window.innerWidth - 320))}
				aria-valuenow={sidebarWidth}
				tabIndex={0}
				onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
				onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) resizeSidebar(event.clientX); }}
				onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
				onKeyDown={(event) => {
					if (event.key === "ArrowLeft") resizeSidebar(sidebarWidth - 16);
					else if (event.key === "ArrowRight") resizeSidebar(sidebarWidth + 16);
					else if (event.key === "Home") resizeSidebar(184);
					else if (event.key === "End") resizeSidebar(640);
					else return;
					event.preventDefault();
				}}
			/>
			<main className="main-panel">
				<div className="top-bar">
					<button type="button" className="icon-button" aria-label={navigationCollapsed ? "Expand navigation" : "Collapse navigation"} aria-expanded={!navigationCollapsed} onClick={toggleNavigation}><PanelLeft size={17} /></button>
					<div ref={tabStrip.ref} className="tab-strip" role="tablist" data-hidden-left={tabStrip.hiddenLeft} data-hidden-right={tabStrip.hiddenRight}>
						{tabs.map((tab, index) => {
							const activity = tabActivity(tab, tree.displayData?.status === "ok" ? tree.displayData.nodes : [], runtimeIndex, sessionData?.execution_control?.status === "paused");
							const runtimeStatus = tabRuntimeStatus(tab, tree.displayData?.status === "ok" ? tree.displayData.nodes : [], runtimeIndex);
							const treeItem = treeItemForTab(tab, items);
							return <WorkspaceTab key={tab.id} tab={tab} sessionId={props.sessionId} nimblingConversationId={treeItem?.kind === "nimbling" ? tab.conversationId : undefined} activity={activity} runtimeStatus={runtimeStatus} workKey={treeItem?.terminalKey ?? tabTreeWorkKey(tab, tree.displayData?.status === "ok" ? tree.displayData.nodes : [])} unread={treeItem ? treeItemUnread(treeItem) : undefined} active={tab.id === activeTab?.id} sessionPaused={sessionData?.execution_control?.status === "paused"} onActivate={() => activateTab(tab.id)} onClose={() => closeTab(tab.id)} onKeyDown={event => handleTabKeyDown(event, index)} />; })}
					</div>
					{tabStrip.overflow ? <select className="tab-overflow-select" aria-label="Switch tab" value="" onChange={event => activateTab(event.target.value)}>
						<option value="" disabled>Tabs</option>
						{tabs.map(tab => <WorkspaceTabOverflowOption key={tab.id} tab={tab} sessionId={props.sessionId} />)}
					</select> : null}
					<div ref={setPageActionsSlot} className="top-bar-page-actions" />
					{live !== "Live" ? <div className="live-pill" title="Browser connection to Nimblings">{live}</div> : null}
				</div>
				<div
					ref={contentSurfaceRef}
					className="content-surface"
					role="tabpanel"
					id={activeTab ? tabPanelElementId(activeTab.id) : undefined}
					aria-labelledby={activeTab ? tabElementId(activeTab.id) : undefined}
				>
					<ReadState query={session} label="Session" />
					<PageActionsSlotContext.Provider value={pageActionsSlot}>
					<ConversationItemFocusContext.Provider value={conversationFocus?.tabId === activeTabId ? conversationFocus : undefined}>
					<SessionBackgroundContext.Provider value={{ model: background, selectedAsyncWork, selectAsyncWork, revealBackgroundItem: rowId => {
						const row = background.rows.find(row => row.id === rowId);
						if (row?.kind === "shell" || row?.kind === "spawn") { selectAsyncWork({kind:row.kind, operationId:row.process?.operation_id ?? row.agent!.agent_spawn_id}); return; }
						selectAsyncWork(undefined);
						if (navigationCollapsed) toggleNavigation();
						setExpanded(current => new Set([...current, "processes"]));
						setSelectedBackgroundId(rowId);
						setBlockerFocus({ selector: `[data-background-id="${CSS.escape(rowId)}"]` });
					} }}>
					<RunBlockerNavigationContext.Provider value={{openTab,reveal: async target => {
						setBlockerFocusStatus(null);
						if (target.sidebar) {
							if (navigationCollapsed) toggleNavigation();
							setExpanded(current => new Set([...current,"processes"]));
						}
						try {
							if (target.tab) await openTab(target.tab);
							setBlockerFocus({selector:target.selector,fallbackSelector:target.fallbackSelector});
						} catch { setBlockerFocusStatus("This conversation could not be opened. Try again from the sidebar."); }
					}}}>
					{blockerFocusStatus ? <p className="muted" role="status">{blockerFocusStatus}</p> : null}
					{activeTab ? (
						<Suspense fallback={<div className="empty-panel" role="status">Loading page…</div>}>
							<TabPanel
								sessionId={props.sessionId}
								session={sessionData}
								tab={activeTab}
								openTab={openTab}
								isTabActive={id => activeTabIdRef.current === id}
								onGraphFocusChange={updateGraphFocus}
								onVariableFocusChange={updateSidebarVariableFocus}
								onActiveSubgraphChange={handleActiveSubgraphChange}
								onTabTitleChange={updateTabTitle}
								onFlowRunAvailable={refreshFlowRun}
							/>
						</Suspense>
					) : (
						<div className="empty-panel">Loading session</div>
					)}
					</RunBlockerNavigationContext.Provider>
					</SessionBackgroundContext.Provider>
					</ConversationItemFocusContext.Provider>
					</PageActionsSlotContext.Provider>
				</div>
			</main>
		</div>
		</ConversationActivityContext.Provider>
		</IdentityAvatarProvider>
	);
}

export function mergeWebTab(current: WebTab, incoming: WebTab): WebTab {
	const keepsCurrentTitle = keepsCurrentTabTitle(current, incoming);
	const title = keepsCurrentTitle ? current.title : incoming.title;
	const titleIsDefault = keepsCurrentTitle ? current.titleIsDefault : incoming.titleIsDefault;
	const { titleIsDefault: ignoredCurrentGeneric, ...currentRest } = current;
	const { titleIsDefault: ignoredIncomingGeneric, ...incomingRest } = incoming;
	const merged = {
		...currentRest,
		...incomingRest,
		title,
		...(titleIsDefault ? { titleIsDefault } : {}),
		...(incoming.kind === "graph"
			? { graphMode: graphTabMode(incoming), graphAwaitingRunId: incoming.graphAwaitingRunId }
			: {}),
	};
	if (current.kind !== "graph" || incoming.kind !== "graph") return merged;
	if (!current.graphId || current.graphId !== incoming.graphId) return current;
	if (incoming.graphPreviewId) {
		return {
			...merged,
			graphVersionId: undefined,
			graphFlowRunId: undefined,
		};
	}
	if (incoming.graphVersionId) {
		return {
			...merged,
			graphPreviewId: undefined,
			graphFlowRunId: incoming.graphFlowRunId,
		};
	}
	if (incoming.graphFlowRunId) {
		return {
			...merged,
			graphPreviewId: undefined,
			graphVersionId: incoming.graphVersionId,
		};
	}
	return merged;
}

function useWorkspaceNavigation() {
	const [navigation, setNavigation] = useState<WorkspaceNavigation>(() => {
		const sessionId = new URLSearchParams(location.search).get("session");
		return { selection: sessionId ? { kind: "session", sessionId } : { kind: "starting" } };
	});
	const sessionId = selectedPublishedSessionId(navigation.selection);
	useEffect(() => {
		const url = new URL(location.href);
		url.search = "";
		if (sessionId) url.searchParams.set("session", sessionId);
		const normalizedLocation = `${url.pathname}${url.search}`;
		if (
			`${location.pathname}${location.search}${location.hash}` !==
			normalizedLocation
		) {
			history.replaceState(null, "", normalizedLocation);
		}
	}, [sessionId]);
	return [navigation, setNavigation] as const;
}

