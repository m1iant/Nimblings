import { useQueryClient } from "@tanstack/react-query";
import { Skull, Square } from "lucide-react";
import {
	type ReactNode,
	useContext,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import {
	type SessionPageDTO,
	type SessionKillRetryRouteBody,
	type SessionStopPreviewDTO,
	type SessionStopRouteBody,
	type SessionStopRouteParams,
} from "../../server";
import { readClient, readJson } from "../data/readClient";
import { useModalFocus } from "../components/modalFocus";
import { createClientCommandId } from "../data/commandClient";
import { useConversationCommandExecutor } from "../conversations/input/conversationInputHooks";
import { prepareQueueManagement } from "../conversations/input/conversationInputTransport";
import { conversationCommandContext } from "../conversations/input/conversationQueuePanel";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { SessionBackgroundContext } from "./sessionBackgroundContext";
import {
	createSessionStopFlowRun,
	releaseHeldQueues,
	type SessionStopFlowRun,
	type SessionStopFlowRunState,
} from "./sessionStopFlow";
import {
	describeKillRetryResult,
	exhaustedSummaryFor,
	noticesAwaitingText,
	stopAttention,
	stopConfirmationView,
	type ExhaustedSummaryView,
	type KillProgressView,
} from "./sessionStopView";
import { serverNetworkErrorMessage } from "../data/commandErrors";


/**
 * The Session-wide Stop and Kill routes. They answer by `status` rather than as command results, so this client hands every answer
 * the server gives back to the page and throws only when there is none (no connection, or an unreadable body).
 */
export type SessionStopKind = SessionStopRouteParams["action"];

const enc = encodeURIComponent;

export class SessionStopRequestError extends Error {}

export async function readSessionStopPreview(sessionId: string, kind: SessionStopKind): Promise<SessionStopPreviewDTO> {
	let body: { status?: string; message?: string } | undefined;
	try {
		body = await readJson<{ status?: string; message?: string }>(`/sessions/${enc(sessionId)}/stop-preview?kind=${kind}`);
	} catch (error) {
		throw new SessionStopRequestError(error instanceof Error ? error.message : "Could not read the preview.");
	}
	if (body?.status !== "ok") throw new SessionStopRequestError(body?.message ?? "Could not read the preview of what this would do.");
	return body as SessionStopPreviewDTO;
}

type Requester = { actor_id: string };

async function postEnvelope<TBody>(path: string, clientCommandId: string, requestedBy: Requester): Promise<TBody> {
	let response: Response;
	try {
		response = await fetch(path, {
			method: "POST",
			headers: { accept: "application/json", "content-type": "application/json" },
			body: JSON.stringify({ client_command_id: clientCommandId, payload: { requested_by: requestedBy } }),
		});
	} catch (error) {
		throw new SessionStopRequestError(serverNetworkErrorMessage(error));
	}
	let body: unknown;
	try {
		body = JSON.parse(await response.text());
	} catch {
		throw new SessionStopRequestError("The server returned an unreadable answer.");
	}
	if (!body || typeof body !== "object" || typeof (body as { status?: unknown }).status !== "string")
		throw new SessionStopRequestError("The server returned an unexpected answer.");
	return body as TBody;
}

export function postSessionStop(input: {
	sessionId: string;
	kind: SessionStopKind;
	clientCommandId: string;
	requestedBy?: Requester;
}): Promise<SessionStopRouteBody> {
	return postEnvelope(`/sessions/${enc(input.sessionId)}/${input.kind}`, input.clientCommandId, input.requestedBy ?? { actor_id: "actor_captain" });
}

export function postSessionKillRetry(input: {
	sessionId: string;
	stopActionId: string;
	clientCommandId: string;
	requestedBy?: Requester;
}): Promise<SessionKillRetryRouteBody> {
	return postEnvelope(`/sessions/${enc(input.sessionId)}/kill/${enc(input.stopActionId)}/retry`, input.clientCommandId, input.requestedBy ?? { actor_id: "actor_captain" });
}


const CAPTAIN_REQUESTER = { actor_id: "actor_captain" } as const;

function useSessionStopFlowRun(sessionId: string): { flow: SessionStopFlowRun; state: SessionStopFlowRunState } {
	const client = useQueryClient();
	const flowRun = useMemo(() => createSessionStopFlowRun({
		readPreview: (kind) => readSessionStopPreview(sessionId, kind),
		post: (kind, clientCommandId) => postSessionStop({ sessionId, kind, clientCommandId, requestedBy: CAPTAIN_REQUESTER }),
		newCommandId: createClientCommandId,
		onAnswered: () => { void client.invalidateQueries({ queryKey: ["read", sessionId] }); },
	}), [sessionId, client]);
	const state = useSyncExternalStore(flowRun.subscribe, () => flowRun.state, () => flowRun.state);
	return { flow: flowRun, state };
}

const killActions = (page: Pick<SessionPageDTO, "stop_attention"> | undefined) => (page?.stop_attention?.kills ?? []).filter((action) => action.kind === "kill" && action.phase === "recorded");

/** Whether a Kill's cleanup is working now, from the Session page's attention list. A stalled one (nothing runs it) is not. */
export function killIsRunning(page: Pick<SessionPageDTO, "stop_attention"> | undefined): boolean {
	return killActions(page).some((action) => action.cleanup_state !== "stalled");
}

/** A Kill whose record is unfinished while no cleanup runs it: its card offers Retry. */
export function killIsStalled(page: Pick<SessionPageDTO, "stop_attention"> | undefined): boolean {
	return killActions(page).some((action) => action.cleanup_state === "stalled");
}

/** Stop and Kill in the left shell. Each asks first: the box shows what the preview says it would do, and only Confirm sends. */
export function SessionStopButtons(props: { sessionId: string; session?: SessionPageDTO }) {
	const { flow: flowRun, state } = useSessionStopFlowRun(props.sessionId);
	const known = Boolean(props.session?.execution_control);
	const killRunning = killIsRunning(props.session);
	const killStalled = !killRunning && killIsStalled(props.session);
	const busy = state.phase === "loading" || state.phase === "submitting";
	const failed = state.phase === "error" || (state.phase === "done" && state.tone === "error") || (state.phase === "confirming" && Boolean(state.error));
	// The button that opened the box gets focus back when the box closes.
	const trigger = useRef<HTMLElement | null>(null);
	const open = (kind: "stop" | "kill") => (event: { currentTarget: HTMLElement }) => { trigger.current = event.currentTarget; void flowRun.open(kind); };
	const disabled = !known || killRunning || busy;
	const why = killRunning ? "A Kill is still running." : undefined;
	return (
		<>
			<span className="session-stop-buttons">
				<button type="button" className={`text-button session-stop-action session-control-icon-btn${failed ? " danger" : ""}`} data-testid="session-stop" disabled={disabled} aria-label="Stop" title={why ?? "Stop — Stop every agent's current reply and cancel the FlowRun. Background shells and reminders keep running."} onClick={open("stop")}>
					<Square size={13} aria-hidden="true" /><span className="sr-only">Stop</span>
				</button>
				<button type="button" className={`text-button session-stop-action session-control-icon-btn${failed ? " danger" : ""}`} data-testid="session-kill" disabled={disabled} aria-label="Kill" title={why ?? "Kill — Stop everything, and also kill background shells and remove all reminders."} onClick={open("kill")}>
					<Skull size={14} aria-hidden="true" /><span className="sr-only">Kill</span>
				</button>
			</span>
			{killRunning ? <span className="muted session-stop-note">A Kill is still running; Stop and Kill wait for it.</span> : null}
			{killStalled ? <span className="muted session-stop-note">A Kill stopped before it finished. Retry it on its card; a new Stop or Kill waits until it has.</span> : null}
			<SessionStopConfirmation state={state} onConfirm={() => void flowRun.confirm()} onCancel={() => flowRun.cancel()} returnFocusTo={() => trigger.current} />
			{state.phase === "done" ? (
				<p className="session-stop-result" role={state.tone === "error" ? "alert" : "status"} data-testid="session-stop-result">
					{state.text} <button type="button" className="text-button" onClick={() => flowRun.dismiss()}>Dismiss</button>
				</p>
			) : null}
		</>
	);
}

/** The confirmation box. Draws nothing when idle or finished. */
export function SessionStopConfirmation(props: { state: SessionStopFlowRunState; onConfirm: () => void; onCancel: () => void; returnFocusTo?: () => HTMLElement | null }) {
	if (props.state.phase === "idle" || props.state.phase === "done") return null;
	return (
		<>
			{/* Covers the page behind the box, so a click there reaches nothing; it takes no action itself. */}
			<div className="session-stop-backdrop" data-testid="session-stop-backdrop" aria-hidden="true" />
			<SessionStopDialog state={props.state} onConfirm={props.onConfirm} onCancel={props.onCancel} returnFocusTo={props.returnFocusTo ?? (() => null)} />
		</>
	);
}

/** The open dialog: focus goes into it, Tab stays in it, Escape is Cancel, and the opening button gets focus back. */
function SessionStopDialog(props: { state: Exclude<SessionStopFlowRunState, { phase: "idle" } | { phase: "done" }>; onConfirm: () => void; onCancel: () => void; returnFocusTo: () => HTMLElement | null }) {
	const state = props.state;
	const focus = useModalFocus({ onEscape: props.onCancel, returnFocusTo: props.returnFocusTo, refocusKey: state.phase });
	const label = state.kind === "kill" ? "Kill" : "Stop";
	const frame = { ref: focus.ref, onKeyDown: focus.onKeyDown, className: "session-stop-dialog", role: "dialog", "aria-modal": true, "aria-label": `${label} confirmation`, tabIndex: -1, "data-testid": "session-stop-dialog", "data-confirm-kind": state.kind } as const;
	if (state.phase === "loading")
		return (
			<div {...frame}>
				<p className="read-state subtle">{`Checking what a ${label} would do\u2026`}</p>
				<div className="session-stop-dialog-actions"><button type="button" className="text-button" data-testid="session-stop-cancel" onClick={props.onCancel}>Cancel</button></div>
			</div>
		);
	if (state.phase === "error")
		return (
			<div {...frame}>
				<p className="command-error" role="alert">{state.message}</p>
				<div className="session-stop-dialog-actions"><button type="button" className="text-button" data-testid="session-stop-cancel" onClick={props.onCancel}>Close</button></div>
			</div>
		);
	const view = stopConfirmationView(state.preview);
	const sending = state.phase === "submitting";
	return (
		<div {...frame}>
			<h3>{view.title}</h3>
			<p>{view.summary}</p>
			<ul className="session-stop-lines">{view.lines.map((line) => <li key={line}>{line}</li>)}</ul>
			{view.notes.map((note) => <p key={note} className="muted">{note}</p>)}
			{view.blocked ? <p className="command-error" role="alert">{view.blocked}</p> : null}
			{state.phase === "confirming" && state.error ? <p className="command-error" role="alert">{state.error}</p> : null}
			{sending ? <p className="muted" role="status">The request is already sent and cannot be cancelled; its answer shows here.</p> : null}
			<div className="session-stop-dialog-actions">
				<button type="button" className="text-button" data-testid="session-stop-cancel" disabled={sending} onClick={props.onCancel}>Cancel</button>
				<button type="button" className="text-button danger" data-testid="session-stop-confirm" disabled={sending || Boolean(view.blocked)} onClick={props.onConfirm}>{sending ? `${view.confirmLabel}…` : view.confirmLabel}</button>
			</div>
		</div>
	);
}

export type KillRetryState = { pending: boolean; text?: string; tone?: "ok" | "error" };

/** One Kill's progress: each step, the commands that did not die and why, and Retry for the ones the host can be asked about again. */
export function SessionKillStatus(props: { view: KillProgressView; retry?: KillRetryState; onRetry: () => void }) {
	const { view } = props;
	const phase = view.inProgress ? "running" : view.stalled ? "stalled" : view.unresolved ? "failed" : "finished";
	return (
		<section className="session-kill-status" aria-label="Kill progress" data-kill-phase={phase} data-stop-action-id={view.stopActionId}>
			<strong>{view.headline}</strong>
			<ol className="session-kill-steps">
				{view.steps.map((step) => <li key={step.key} data-step-key={step.key} data-step-result={step.result} data-step-tone={step.tone}>{step.label}: {step.result.replaceAll("_", " ")}</li>)}
			</ol>
			{view.failures.length ? (
				<ul className="session-kill-failures">
					{view.failures.map((failure) => <li key={failure.stepKey} data-failure-ref={failure.ref} data-failure-unknown={failure.unknown ? "true" : undefined}><code>{failure.ref}</code> {failure.reason}</li>)}
				</ul>
			) : null}
			{view.canRetry ? <button type="button" className="text-button danger" data-testid="session-kill-retry" disabled={props.retry?.pending} onClick={props.onRetry}>{props.retry?.pending ? "Retrying…" : "Retry"}</button> : null}
			{props.retry?.text ? <p className="session-stop-result" role={props.retry.tone === "error" ? "alert" : "status"}>{props.retry.text}</p> : null}
		</section>
	);
}

export function SessionHeldQueuesNotice(props: { count: number; scopes?: readonly string[]; releasing?: boolean; failed?: readonly string[]; onReleaseAll: () => void }) {
	if (props.count <= 0) return null;
	return (
		<section className="session-held-queues" aria-label="Held queues" data-testid="session-held-queues" data-queue-scopes={props.scopes?.join(" ")}>
			<span>{props.count} {props.count === 1 ? "queue" : "queues"} on hold</span>
			<button type="button" className="text-button" data-testid="session-release-all" title="Releases holds from Stop, Kill or a reopen. Queues you held yourself stay held." disabled={props.releasing} onClick={props.onReleaseAll}>{props.releasing ? "Releasing…" : "Release all"}</button>
			{props.failed?.length ? <p className="command-error" role="alert">{`Could not release ${props.failed.length === 1 ? "1 queue" : `${props.failed.length} queues`}. Open it and use Release queue.`}</p> : null}
		</section>
	);
}

/** Notices held back until the person's next message. */
export function SessionNoticesAwaitingNotice(props: { total: number }) {
	if (props.total <= 0) return null;
	return <p className="session-notices-awaiting" role="status" data-testid="session-notices-awaiting">{noticesAwaitingText(props.total)}</p>;
}

/** The same sentence on one conversation's page, for the notices waiting for that conversation's next message, and the one for a summary of its own that was never read. */
export function ConversationNoticesAwaiting(props: { sessionId: string; conversationId: string; reopenPending?: boolean }) {
	const background = useContext(SessionBackgroundContext);
	// Passive: the app shell already reads the Session page under this key; this only watches it, so it never sends a request of its own
	// (a missing Session must not get an extra read).
	const query = useReadQuery(qk.session(props.sessionId), ({ readClient }) => readClient.sessionPage(props.sessionId), { enabled: false });
	const page = query.displayData?.status === "ok" ? query.displayData : undefined;
	const exhausted = exhaustedSummaryFor(page, props.conversationId);
	const notices = background ? background.model.rows.flatMap(row => row.notice ? [row.notice] : []) : page?.background_work?.notices ?? [];
	const reopenResultsWaiting = props.reopenPending && notices.some(notice => notice.recipient.conversation_id === props.conversationId
		&& notice.state !== "exhausted" && notice.reasons.some(reason => reason.kind === "reopen"));
	return (
		<>
			{reopenResultsWaiting ? <p className="session-notices-awaiting" role="status">Results wait for your next message here.</p> : null}
			{!background ? <SessionNoticesAwaitingNotice total={page?.notices_awaiting_next_message?.conversations[props.conversationId] ?? 0} /> : null}
			{exhausted ? <p className="muted" role="status" data-testid="conversation-summary-exhausted">{exhausted}</p> : null}
		</>
	);
}

function useReleaseAll(sessionId: string) {
	const submit = useConversationCommandExecutor();
	const [state, setState] = useState<{ releasing: boolean; failed: string[] }>({ releasing: false, failed: [] });
	const run = (scopes: readonly string[]) => {
		if (state.releasing || scopes.length === 0) return;
		setState({ releasing: true, failed: [] });
		void releaseHeldQueues({
			scopes,
			readSnapshotSeq: async (scope) => {
				const fresh = await readClient.queuePage({ sessionId, queueScope: scope });
				if (!fresh.held || !["stop", "kill", "reopen"].includes(fresh.hold?.reason?.kind ?? ""))
					throw new Error("This queue is no longer held by Stop, Kill, or a reopen.");
				return fresh.snapshot_event_seq;
			},
			release: async (scope, seq) => {
				await submit(prepareQueueManagement(conversationCommandContext(sessionId, CAPTAIN_REQUESTER), "release", { queue_scope: scope, expected_snapshot_event_seq: seq }));
			},
		}).then((result) => setState({ releasing: false, failed: result.failed.map((item) => item.scope) }));
	};
	return { ...state, run };
}

function useKillRetry(sessionId: string, stopActionId: string) {
	const client = useQueryClient();
	const [state, setState] = useState<KillRetryState>({ pending: false });
	const run = () => {
		if (state.pending) return;
		setState({ pending: true });
		postSessionKillRetry({ sessionId, stopActionId, clientCommandId: createClientCommandId(), requestedBy: CAPTAIN_REQUESTER })
			.then((body) => setState({ pending: false, ...describeKillRetryResult(body) }))
			.catch((error: unknown) => setState({ pending: false, tone: "error", text: error instanceof Error ? error.message : "The retry failed." }))
			.finally(() => { void client.invalidateQueries({ queryKey: ["read", sessionId] }); });
	};
	return { state, run };
}

function KillStatusWithRetry(props: { sessionId: string; view: KillProgressView }) {
	const retry = useKillRetry(props.sessionId, props.view.stopActionId);
	return <SessionKillStatus view={props.view} retry={retry.state} onRetry={retry.run} />;
}

function HeldQueues(props: { sessionId: string; scopes: readonly string[] }) {
	const release = useReleaseAll(props.sessionId);
	return <SessionHeldQueuesNotice count={props.scopes.length} scopes={props.scopes} releasing={release.releasing} failed={release.failed} onReleaseAll={() => release.run(props.scopes)} />;
}

function ExhaustedSummaries(props: { items: readonly ExhaustedSummaryView[] }) {
	return <>{props.items.map((item) => <p key={`${item.stopActionId}:${item.conversationId}`} className="muted" role="status" data-testid="session-summary-exhausted">{item.text}</p>)}</>;
}

/**
 * What the Stops and Kills left behind that still needs the person: every Kill that is running or unresolved, the queues still
 * held, summaries nobody read, and the notices waiting. It reads the page's attention list (every action), not only the recent ten
 * actions listed as history. Draws nothing otherwise.
 */
export function SessionStopStatus(props: { sessionId: string; session?: SessionPageDTO; reopenEntry?: ReactNode }) {
	const running = killIsRunning(props.session);
	// While a Kill's cleanup runs the Session page is read again every moment, so the steps appear as they are written.
	const live = useReadQuery(qk.session(props.sessionId), ({ readClient }) => readClient.sessionPage(props.sessionId), { enabled: running, refetchInterval: running ? 1500 : false });
	const page = (live.displayData?.status === "ok" ? live.displayData : undefined) ?? props.session;
	const { kills, heldQueueScopes: held, exhausted } = stopAttention(page);
	const waiting = page?.notices_awaiting_next_message?.total ?? 0;
	const needsAttention = Boolean(props.reopenEntry) || held.length > 0 || waiting > 0;
	if (kills.length === 0 && exhausted.length === 0 && !needsAttention) return null;
	return (
		<div className="session-stop-status">
			{kills.map((kill) => <KillStatusWithRetry key={kill.stopActionId} sessionId={props.sessionId} view={kill} />)}
			<ExhaustedSummaries items={exhausted} />
			{needsAttention ? <section className="ui-attention" aria-label="Needs attention">
				<h3>Needs attention</h3>
				{props.reopenEntry}
				{held.length ? <HeldQueues sessionId={props.sessionId} scopes={held} /> : null}
				<SessionNoticesAwaitingNotice total={waiting} />
			</section> : null}
		</div>
	);
}
