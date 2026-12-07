import { isTerminalFlowRunStatus, displayStatusText } from "../components/statusText";
import { FlowRunChart } from "./flowRunChart";
import { type ChartSelection, buildFlowRunChart, defaultChartSelection } from "./flowRunChartModel";
import { FlowRunStepDetail } from "./flowRunStepDetail";
import { ExternalLink, RotateCcw } from "lucide-react";
import {
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { type FlowRunPageDTO } from "../../server";
import { FlowRunControls } from "./flowRunControls";
import { FlowRunContinuationLine } from "./flowRunContinuation";
import { commandRefusal, type RunRefusal } from "../data/commandErrors";
import { FlowRunBlockers } from "./flowRunBlockers";
import { useRestartFlowRunCommand } from "../data/commandHooks";
import {
	type FlowRunFirstReadPhase,
	flowRunFirstReadPhase,
	isFlowRunFirstReadPending,
	observeFlowRunFirstReadResult,
	subscribeFlowRunFirstReadPending,
} from "./flowRunFirstRead";
import { type WebTab } from "../navigation/tab";
import { tabFromRuntimeRef } from "../navigation/openTab";
import { openCommandResultTarget } from "../data/commandResultTarget";
import { statusClass } from "../components/statusClass";
import { formatDateTime } from "../components/timeFormat";
import {
	FlowRunAttention,
	FlowRunQuestions,
	FlowRunOutputs,
	FlowRunVariables,
	flowRunHasLiveAttempt,
	flowRunHeading,
	flowRunStateLabel,
} from "./flowRunPresentation";
import { ReadOnlyFallback } from "../data/pageReadState";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { useTickingNow } from "../components/useNow";

function displayFlowRunTitle(flowRunId: string): string {
	return /^flow_run_/i.test(flowRunId) ? "FlowRun" : flowRunId;
}

export {
	displayFlowRunTitle,
};


/** Flow statuses whose header and dots keep ticking; paused/terminal do not. */
const LIVE_FLOW_STATUSES = new Set([
	"queued",
	"running",
	"pausing",
	"waiting_input",
	"waiting_agent",
	"waiting_tool",
]);

export function FlowRunPanel(props: {
	sessionId: string;
	flowRunId: string;
	title?: string;
	onTitle?: (title: string) => void;
	openTab: (tab: WebTab) => void;
}) {
	const firstReadPending = useSyncExternalStore(
		subscribeFlowRunFirstReadPending,
		() => isFlowRunFirstReadPending(props.sessionId, props.flowRunId),
		() => false,
	);
	const flowRun = useReadQuery(
		qk.flowRun(props.sessionId, props.flowRunId),
		({ readClient }) => readClient.flowRun(props.sessionId, props.flowRunId),
		{
			refetchInterval: (query) =>
				flowRunReadPollInterval(
					query.state.data,
					isFlowRunFirstReadPending(props.sessionId, props.flowRunId),
					Boolean(query.state.error),
				),
		},
	);
	const flowRunData = flowRun.displayData;
	const firstReadState = flowRunFirstReadQueryState(flowRun, firstReadPending);
	const firstReadPhase = firstReadState.phase;
	useEffect(() => {
		observeFlowRunFirstReadResult(props.sessionId, props.flowRunId, {
			status: firstReadState.rawStatus,
			hasError: firstReadState.hasError,
		});
	}, [
		firstReadState.hasError,
		firstReadState.rawStatus,
		props.flowRunId,
		props.sessionId,
	]);
	const heading =
		flowRunData?.status === "ok" && flowRunData.presentation
			? flowRunHeading(flowRunData)
			: undefined;
	const { onTitle, title } = props;
	useEffect(() => {
		if (heading && heading !== title) onTitle?.(heading);
	}, [heading, onTitle, title]);
	// One clock per page: live durations on the header and every attempt dot
	// tick together, and only while something is still running.
	const now = useTickingNow(
		1000,
		flowRunData?.status === "ok" &&
			(LIVE_FLOW_STATUSES.has(flowRunData.control_state ?? flowRunData.flow_status) ||
				flowRunHasLiveAttempt(flowRunData)),
	);
	const okFlowRun = flowRunData?.status === "ok" ? flowRunData : undefined;
	const chart = useMemo(() => okFlowRun?.presentation?.visits.length ? buildFlowRunChart(okFlowRun, now) : undefined, [okFlowRun, now]);
	const memory = useStepMemory(props.flowRunId);
	const live = okFlowRun ? !isTerminalFlowRunStatus(okFlowRun.flow_status) : false;
	const following = live && memory.follow;
	const fallback = chart && okFlowRun ? defaultChartSelection(chart, okFlowRun.flow_status, now) : undefined;
	// Following, or before the user picked a step, the details show the default step; a pick sticks.
	const picked = memory.chosen && memory.selection && chart?.rows.some(row => row.type === "node" && row.segments.some(segment => segment.nodeRunId === memory.selection!.nodeRunId)) ? memory.selection : undefined;
	const selection = following || !memory.chosen ? fallback : picked;
	const detailRef = useRef<HTMLDivElement>(null);
	// A step the user picks is shown at once: the page scrolls just enough to bring its details into view.
	const pickStep = (next: ChartSelection | undefined) => {
		memory.update({ selection: next, chosen: true });
		requestAnimationFrame(() => detailRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
	};
	const setFollow = (follow: boolean) => memory.update(follow ? { follow, chosen: false } : { follow, chosen: true, selection });
	if (flowRunData?.status !== "ok") {
		return (
			<FlowRunReadFallback
				pending={firstReadPhase === "pending"}
				query={flowRun}
			/>
		);
	}
	const displayStatus = flowRunData.control_state ?? flowRunData.flow_status;
	const outputFirst = displayStatus === "succeeded" || displayStatus === "cancelled";
	const openKept = (flowRunId: string) => {
		const tab = tabFromRuntimeRef({ kind: "flow_run", session_id: flowRunData.session_id, flow_run_id: flowRunId }, { graphId: flowRunData.graph_id });
		if (tab) props.openTab(tab);
	};
	return (
		<div className="page-stack flow-run-state-page">
			<header className="page-header">
				<div>
					<h2>
						{flowRunData.presentation
							? flowRunHeading(flowRunData)
							: (props.title ?? displayFlowRunTitle(flowRunData.flow_run_id))}
					</h2>
					<FlowRunContinuationLine flow={flowRunData} openTab={props.openTab} />
					<p className="muted flow-run-time">Started <time dateTime={flowRunData.started_at ?? flowRunData.created_at}>{formatDateTime(flowRunData.started_at ?? flowRunData.created_at)}</time>{flowRunData.terminal_at ? <> → <time dateTime={flowRunData.terminal_at}>{formatRunEnd(flowRunData.started_at ?? flowRunData.created_at, flowRunData.terminal_at)}</time></> : null}</p>
				</div>
				<span
					className={`state-chip ${statusClass(
						flowRunData.control_state ?? flowRunData.flow_status,
					)}`}
				>
					{flowRunStateLabel(flowRunData)}
				</span>
			</header>
			<FlowRunPageControls
				sessionId={props.sessionId}
				flow={flowRunData}
				openTab={props.openTab}
			/>
			<FlowRunAttention flow={flowRunData} openTab={props.openTab} />
			{outputFirst ? <FlowRunOutputs flow={flowRunData} showEmpty /> : null}
			{chart ? <>
				<FlowRunChart flow={flowRunData} chart={chart} now={now} selection={selection} onSelect={pickStep}
					follow={following} onFollowChange={setFollow} onOpenKept={openKept} />
				<div ref={detailRef}><FlowRunStepDetail flow={flowRunData} chart={chart} selection={selection} now={now} openTab={props.openTab} onSelect={pickStep} /></div>
			</> : <p className="muted">No nodes have started yet.</p>}
			{!outputFirst ? <FlowRunOutputs flow={flowRunData} showEmpty /> : null}
			<FlowRunQuestions flow={flowRunData} openTab={props.openTab} mode="history" />
			<FlowRunVariables flow={flowRunData} openTab={props.openTab} />
		</div>
	);
}

export function FlowRunReadFallback(props: {
	pending: boolean;
	query: Parameters<typeof ReadOnlyFallback>[0]["query"];
}) {
	if (!props.pending) return <ReadOnlyFallback query={props.query} />;
	return (
		<div className="page-stack" aria-live="polite">
			<div className="read-state subtle">Refreshing FlowRun</div>
			<div className="empty-panel">FlowRun is starting.</div>
		</div>
	);
}

export function flowRunFirstReadQueryState(
	query: {
		data?: { status?: string };
		displayData?: { status?: string };
		error?: unknown;
	},
	pending: boolean,
): {
	rawStatus: string | undefined;
	hasError: boolean;
	phase: FlowRunFirstReadPhase;
} {
	const rawStatus = query.data?.status;
	const hasError = Boolean(query.error);
	return {
		rawStatus,
		hasError,
		phase: flowRunFirstReadPhase({ pending, status: rawStatus, hasError }),
	};
}

export function flowRunReadPollInterval(
	flowRun:
		| {
				status?: string;
				flow_status?: string;
				control_state?: string;
		  }
		| undefined,
	firstReadPending: boolean,
	hasReadError: boolean,
): number | false {
	const phase = flowRunFirstReadPhase({
		pending: firstReadPending,
		status: flowRun?.status,
		hasError: hasReadError,
	});
	if (phase === "pending") {
		return 500;
	}
	return flowRunActivePollInterval(flowRun);
}

export function flowRunActivePollInterval(
	flowRun:
		| {
				status?: string;
				flow_status?: string;
				control_state?: string;
		  }
		| undefined,
): number | false {
	if (flowRun?.status !== "ok") {
		return false;
	}
	return [
		"queued",
		"running",
		"pausing",
		"paused",
		"waiting_input",
		"waiting_agent",
		"waiting_tool",
	].includes(flowRun.flow_status ?? "")
		? 500
		: false;
}

function FlowRunPageControls(props: {
	sessionId: string;
	flow: FlowRunPageDTO;
	openTab: (tab: WebTab) => void;
}) {
	return (
		<FlowRunControls
			flow={props.flow}
			openTab={props.openTab}
			navigationAction={
				<button
					type="button"
					className="text-button"
					onClick={() => props.openTab({
						id: `graph:${props.flow.graph_id}`,
						kind: "graph",
						title: "Graph",
						graphId: props.flow.graph_id,
						graphVersionId: props.flow.graph_version_id,
						graphFlowRunId: props.flow.flow_run_id,
					})}
				>
					<ExternalLink size={14} /> Open in Graph
				</button>
			}
		>
		</FlowRunControls>
	);
}

/** A failed Flow has no same-Run Resume: Restart creates a fresh FlowRun of the same Graph revision. */
export function FlowRunRestartButton(props: {
	sessionId: string;
	flow: Pick<FlowRunPageDTO, "flow_run_id" | "graph_id" | "actions">;
	openTab: (tab: WebTab) => void;
}) {
	const restart = useRestartFlowRunCommand();
	const [error, setError] = useState<RunRefusal | null>(null);
	const refusal = error ?? (restart.error ? commandRefusal(restart.error) : null);
	const action = props.flow.actions.find(action => action.action_id === "flow_run.restart" && action.kind === "command" && action.target_ref?.kind === "flow_run" && action.target_ref.flow_run_id === props.flow.flow_run_id && action.target_ref.session_id === props.sessionId);
	if (!action) return null;
	const run = async () => {
		setError(null);
		try {
			const result = await restart.mutateAsync({ sessionId: props.sessionId, flowRunId: props.flow.flow_run_id });
			openCommandResultTarget(result, props.openTab, { graphId: props.flow.graph_id });
		} catch (caught) {
			setError(commandRefusal(caught));
		}
	};
	return (
		<div className="command-card-actions failed-flow-restart" data-flow-run-id={props.flow.flow_run_id}>
			<button type="button" className="primary-button" disabled={restart.isPending || action?.disabled} onClick={() => void run()}
				title="Start a new run of the same Graph revision; this run stays in history.">
				<RotateCcw size={14} /> Restart
			</button>
			{action?.blocked_reason ? <p className="muted">{action.blocked_reason}</p> : null}
			{refusal ? <FlowRunBlockers sessionId={props.sessionId} refusal={refusal} openTab={props.openTab} /> : null}
		</div>
	);
}

/** Same local day as the start: show only the clock time; otherwise the full date time. */
function formatRunEnd(startedAt: string | undefined, terminalAt: string): string {
	const full = formatDateTime(terminalAt) ?? terminalAt;
	if (!startedAt) return full;
	const start = new Date(startedAt);
	const end = new Date(terminalAt);
	const sameDay = start.getFullYear() === end.getFullYear() && start.getMonth() === end.getMonth() && start.getDate() === end.getDate();
	return sameDay ? full.replace(/^\d{4}-\d{2}-\d{2}\s+/, "") : full;
}

/** The step shown under the timeline and whether it follows the newest work, kept per Run while the page is open. */
type StepMemory = { selection?: ChartSelection; chosen: boolean; follow: boolean };
const stepMemory = new Map<string, StepMemory>();
const stepMemoryListeners = new Set<() => void>();

function useStepMemory(flowRunId: string): StepMemory & { update: (patch: Partial<StepMemory>) => void } {
	const value = useSyncExternalStore(
		(listener) => { stepMemoryListeners.add(listener); return () => stepMemoryListeners.delete(listener); },
		() => stepMemory.get(flowRunId),
		() => undefined,
	) ?? { chosen: false, follow: true };
	return {
		...value,
		update: (patch) => {
			stepMemory.set(flowRunId, { ...(stepMemory.get(flowRunId) ?? { chosen: false, follow: true }), ...patch });
			for (const listener of stepMemoryListeners) listener();
		},
	};
}
