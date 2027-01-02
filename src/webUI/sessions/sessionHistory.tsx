import { OpenWorkspaceFilesLink } from "../components/openWorkspaceFilesLink";
import { openReopenItemCount } from "./reopenReport";
import type { SessionReopenReportsDTO } from "../../server";
import { RelativeTime } from "../components/relativeTime";
import { NimblingsLogo } from "../components/nimblingsLogo";
import {
	Activity,
	HardDrive,
	ArrowRight,
	Check,
	Clock3,
	Copy,
	Plus,
	RefreshCw,
	Search,
	Settings2,
	Users,
} from "lucide-react";
import {
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { SessionListItemDTO } from "../../server";
import { commandErrorMessage } from "../data/commandErrors";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { workspaceClient } from "../navigation/workspaceClient";
import { statusClass } from "../components/statusClass";
import { qk } from "../data/queryKeys";
import { observeStorageChanges } from "../files/sessionAttachmentClient";
import { WorkspaceStorageModal, StorageWarning } from "./workspaceStorageModal";
import { DeleteSessionButton } from "./deleteSessionButton";
import { UnopenableSessionRow } from "./unopenableSessionRow";

const mascotBackdropUrl = new URL(
	"../assets/nimblingAvatars/brand/nimblings-1024.png",
	import.meta.url,
).href;

const WORKFLOW_STAGES = [
	{ name: "Captain", detail: "Describe the task" },
	{ name: "Graph", detail: "Review the plan" },
	{ name: "FlowRun", detail: "Run the work" },
	{ name: "Timeline", detail: "Inspect & retry" },
] as const;

export function SessionPicker(props: {
	sessions: SessionListItemDTO[];
	workspaceRoot?: string;
	loading: boolean;
	error: unknown;
	onChoose: (sessionId: string) => void;
	onNew: () => void;
	onBack?: () => void;
	onOpenTeammates: () => void;
	onRefresh: () => void;
	onOpenSettings: () => void;
}) {
	const [storageOpen, setStorageOpen] = useState(false);
	const storage = useQuery({ queryKey: qk.workspaceStorage, queryFn: workspaceClient.fetchWorkspaceStorage, retry: false });
	const refreshStorage = storage.refetch;
	useEffect(() => observeStorageChanges(() => void refreshStorage()), [refreshStorage]);
	const [filter, setFilter] = useState("");
	const [copiedPath, setCopiedPath] = useState(false);
	const workspaceRoot = props.workspaceRoot?.trim() || undefined;
	const folderName = workspaceRoot ? workspaceFolderName(workspaceRoot) : undefined;
	const copyWorkspacePath = async () => {
		if (!workspaceRoot || !navigator.clipboard?.writeText) return;
		try {
			await navigator.clipboard.writeText(workspaceRoot);
			setCopiedPath(true);
			setTimeout(() => setCopiedPath(false), 1800);
		} catch {
			/* Clipboard access may be blocked by the browser. */
		}
	};
	const visibleSessions = useMemo(() => {
		const normalizedFilter = filter.trim().toLowerCase();
		const sorted = [...props.sessions].sort((left, right) =>
			right.updated_at.localeCompare(left.updated_at),
		);
		if (!normalizedFilter) return sorted;
		return sorted.filter((session) =>
			[
				session.session_id,
				session.title,
				session.captain_conversation_title,
				session.session_status,
			]
				.filter(Boolean)
				.join(" ")
				.toLowerCase()
				.includes(normalizedFilter),
		);
	}, [filter, props.sessions]);
	const totalFlowRuns = props.sessions.reduce(
		(total, session) => total + session.flow_run_count,
		0,
	);
	const hasAnySessions = props.sessions.length > 0;
	return (
		<div className="session-browser start-desk">
			<header className="start-topbar">
				<div className="start-container start-topbar-inner">
					<div className="session-browser-title">
						<NimblingsLogo size={48} />
						<div className="start-brand-stack">
							<div className="start-brand-copy">
								<h1>Nimblings</h1>
								<span className="start-brand-divider" aria-hidden="true">/</span>
								<span className="start-brand-role">
									{folderName ?? "Workspace Home"}
								</span>
							</div>
							{workspaceRoot ? (
								<div className="start-brand-path-row">
									<code className="start-brand-path" title={workspaceRoot}>
										{workspaceRoot}
									</code>
									<button
										type="button"
										className="start-brand-copy-btn"
										onClick={() => void copyWorkspacePath()}
										title={copiedPath ? "Copied" : "Copy workspace path"}
										aria-label="Copy workspace path"
									>
										{copiedPath ? (
											<Check size={12} aria-hidden="true" />
										) : (
											<Copy size={12} aria-hidden="true" />
										)}
									</button>
								</div>
							) : null}
						</div>
					</div>
					<div className="start-topbar-actions">
						<OpenWorkspaceFilesLink />
						<button type="button" className="text-button" onClick={() => setStorageOpen(true)}>
							<HardDrive size={15} aria-hidden="true" /> Storage
						</button>
						{props.onBack ? (
							<button
								type="button"
								className="text-button"
								onClick={props.onBack}
							>
								Back to conversation
							</button>
						) : null}
						<button
							type="button"
							className="text-button"
							onClick={props.onOpenTeammates}
						>
							<Users size={15} aria-hidden="true" /> Teammates
						</button>
						<button
							type="button"
							className="text-button"
							onClick={props.onOpenSettings}
						>
							<Settings2 size={15} aria-hidden="true" /> Settings
						</button>
						<button
							type="button"
							className="primary-button session-create-button"
							onClick={props.onNew}
						>
							<Plus size={15} aria-hidden="true" /> New conversation
						</button>
					</div>
				</div>
			</header>

			{storageOpen && <WorkspaceStorageModal data={storage.data} error={storage.isError}
				retry={() => void storage.refetch()} close={() => setStorageOpen(false)} />}
			<main className="start-sessions-band">
				<div className="start-container start-sessions-inner">
					{storage.data?.warning_reasons?.length ? <StorageWarning data={storage.data} review={() => setStorageOpen(true)} /> : null}
					<div className="start-sessions-toolbar">
						<div className="start-sessions-heading">
							<h2>Session history</h2>
							<div
								className="session-browser-stats"
								role="status"
								aria-label="Session summary"
							>
								<span>
									<strong>{props.sessions.length}</strong>{" "}
									{props.sessions.length === 1 ? "session" : "sessions"}
								</span>
								<span>
									<strong>{totalFlowRuns}</strong>{" "}
									{totalFlowRuns === 1 ? "flow" : "flows"}
								</span>
							</div>
						</div>
						<div className="start-sessions-controls">
							<label className="session-search">
								<Search size={15} aria-hidden="true" />
								<input
									type="search"
									value={filter}
									onChange={(event) => setFilter(event.target.value)}
									placeholder="Search history"
								/>
							</label>
							<button
								type="button"
								className="text-button start-refresh-button"
								onClick={() => { props.onRefresh(); void refreshStorage(); }}
								disabled={props.loading}
							>
								<RefreshCw size={14} aria-hidden="true" /> Refresh history
							</button>
							{props.loading ? (
								<span className="state-chip info">Loading</span>
							) : null}
							{props.error ? (
								<span className="state-chip danger">Unable to load sessions</span>
							) : null}
						</div>
					</div>

					<section className="start-sessions-table" aria-label="Available sessions">
						{visibleSessions.length > 0 ? (
							<div className="start-sessions-table-head" aria-hidden="true">
								<span>Session</span>
								<span>Status</span>
								<span>Activity</span>
								<span>Updated</span>
								<span />
							</div>
						) : null}
						<div className="session-list">
							{visibleSessions.map((session) => (
								<SessionChoice
									key={session.session_id}
									session={session}
									onChoose={props.onChoose}
								/>
							))}
							{!props.loading && !hasAnySessions ? (
								<div className="start-empty-state">
									<p className="start-empty-title">Your first session starts here.</p>
									<p className="start-empty-copy">
										Send a message to Captain to create your first session, or ask it to build a Graph you can review before running.
									</p>
									<button
										type="button"
										className="primary-button"
										onClick={props.onNew}
									>
										<Plus size={15} aria-hidden="true" /> New conversation
									</button>
								</div>
							) : null}
							{!props.loading && hasAnySessions && visibleSessions.length === 0 ? (
								<div className="empty-panel">No matching sessions.</div>
							) : null}
						</div>
					</section>
				</div>
			</main>

			<section className="start-guide-band" aria-label="Getting started">
				<div className="start-container start-guide-inner">
					<div className="start-guide-content">
						<div className="start-guide-head">
							<h2>Getting started</h2>
							<p className="start-guide-thesis">
								Give the workflow to the Graph, and the judgment to the agents.
							</p>
						</div>
						<ol className="start-guide-steps">
							<li className="start-guide-step">
								<span className="start-step-num" aria-hidden="true">01</span>
								<h3>Configure models</h3>
								<p>
									In <strong>Settings → Models &amp; providers</strong>, choose a provider and model for Default agent. Connect Codex login or an API key, then Save and Apply.
								</p>
								<button
									type="button"
									className="text-button start-step-action"
									onClick={props.onOpenSettings}
								>
									Open Settings <ArrowRight size={13} aria-hidden="true" />
								</button>
							</li>
							<li className="start-guide-step">
								<span className="start-step-num" aria-hidden="true">02</span>
								<h3>Define Teammates</h3>
								<p>
									Create named helpers with their own instructions, model, and skills—or ask Captain to create them. Each Teammate keeps one shared history per Session.
								</p>
								<button
									type="button"
									className="text-button start-step-action"
									onClick={props.onOpenTeammates}
								>
									Open Teammates <ArrowRight size={13} aria-hidden="true" />
								</button>
							</li>
							<li className="start-guide-step">
								<span className="start-step-num" aria-hidden="true">03</span>
								<h3>Start with Captain &amp; Graphs</h3>
								<p>
									Ask Captain for a quick fix directly, or have it build a Graph with reviews and retry limits. Review the plan, start a FlowRun, and follow the Timeline.
								</p>
								<button
									type="button"
									className="text-button start-step-action"
									onClick={props.onNew}
								>
									New conversation <ArrowRight size={13} aria-hidden="true" />
								</button>
							</li>
						</ol>

						<ol className="start-workflow-strip" aria-label="How Nimblings works">
							{WORKFLOW_STAGES.map((stage, index) => (
								<li key={stage.name} className="start-workflow-node">
									{index > 0 ? (
										<ArrowRight
											size={14}
											className="start-workflow-arrow"
											aria-hidden="true"
										/>
									) : null}
									<div className="start-workflow-label">
										<strong>{stage.name}</strong>
										<span>{stage.detail}</span>
									</div>
								</li>
							))}
						</ol>
					</div>

					<div className="start-guide-mascot" aria-hidden="true">
						<span className="start-lantern-glow" />
						<img
							src={mascotBackdropUrl}
							alt=""
							className="start-mascot-image"
							draggable={false}
						/>
					</div>
				</div>
			</section>
		</div>
	);
}

function SessionChoice(props: {
	session: SessionListItemDTO;
	onChoose: (sessionId: string) => void;
}) {
	if (props.session.unopenable_reason) return <UnopenableSessionRow session={{ ...props.session, unopenable_reason: props.session.unopenable_reason }} />;
	return <OpenableSessionChoice {...props} />;
}

function OpenableSessionChoice(props: {
	session: SessionListItemDTO;
	onChoose: (sessionId: string) => void;
}) {
	const client = useQueryClient();
	// Observe only an existing read: listing Sessions must not open their databases.
	const report = useQuery<SessionReopenReportsDTO>({ queryKey: qk.reopenReports(props.session.session_id), queryFn: skipToken });
	const waiting = (props.session.reopen_report_open_item_count
		?? (report.data?.status === "ok" ? openReopenItemCount(report.data.reports) : 0)) > 0;
	const [renaming, setRenaming] = useState(false);
	const [title, setTitle] = useState(props.session.title);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	const renameInput = useRef<HTMLInputElement>(null);
	useEffect(() => { if (renaming) renameInput.current?.focus(); }, [renaming]);
	const saveTitle = async () => {
		if (saving || !title.trim()) return;
		setSaving(true); setError(undefined);
		try {
			await workspaceClient.renameSession(props.session.session_id, title.trim());
			await Promise.all([client.invalidateQueries({ queryKey: qk.sessions }), client.invalidateQueries({ queryKey: ["read", props.session.session_id] })]);
			setRenaming(false);
		} catch (caught) { setError(commandErrorMessage(caught)); }
		finally { setSaving(false); }
	};
	const recoveryCount = props.session.interrupted_flow_run_count;
	const statusTone = sessionStatusTone(props.session);
	const displayTitle = sessionTitle(props.session);
	return (
		<div className="session-choice-row">
			<button
				type="button"
				className="session-choice"
				onClick={() => props.onChoose(props.session.session_id)}
			>
				<span className="session-choice-main">
					<span className="session-choice-heading">
						<span className={`status-dot ${statusTone}`} />
						<strong>{displayTitle}</strong>
					</span>
					{waiting || recoveryCount > 0 ? (
						<span className="session-choice-attention">
							{waiting ? <span className="state-chip warning">Waiting for you</span> : null}
							{recoveryCount > 0 ? (
								<span className="session-recovery-text">
									{recoveryCount} recovery item{recoveryCount === 1 ? "" : "s"}
								</span>
							) : null}
						</span>
					) : null}
				</span>
				<span className="session-choice-status">
					<span className={`state-chip ${statusTone}`}>
						{sessionStatusLabel(props.session)}
					</span>
				</span>
				<span className="session-choice-activity">
					<Activity size={13} aria-hidden="true" />
					<span>{sessionActivitySummary(props.session)}</span>
				</span>
				<span className="session-choice-updated">
					<Clock3 size={13} aria-hidden="true" />
					<span>
						{sessionDateUnknown(props.session.updated_at) ?? <RelativeTime value={props.session.updated_at} />}
					</span>
				</span>
			</button>
			<button
				type="button"
				className="text-button session-rename-trigger"
				onClick={() => { setTitle(props.session.title); setRenaming(true); setError(undefined); }}
				aria-label={`Rename ${displayTitle}`}
			>
				Rename
			</button>
			<DeleteSessionButton sessionId={props.session.session_id} title={displayTitle} />
			{renaming ? (
				<form
					className="session-rename-form"
					onSubmit={(event) => { event.preventDefault(); void saveTitle(); }}
				>
					<label>
						Session title
						<input
							ref={renameInput}
							value={title}
							onChange={(event) => setTitle(event.target.value)}
							disabled={saving}
						/>
					</label>
					<button type="submit" className="primary-button" disabled={saving || !title.trim()}>
						Save name
					</button>
					<button type="button" className="text-button" disabled={saving} onClick={() => setRenaming(false)}>
						Cancel
					</button>
					{error ? <p className="command-error" role="alert">{error}</p> : null}
				</form>
			) : null}
		</div>
	);
}

export function sessionTitle(session: SessionListItemDTO): string {
	return (
		session.title.trim() ||
		session.captain_conversation_title?.trim() ||
		"Untitled session"
	);
}

export function workspaceFolderName(workspaceRoot: string): string {
	const trimmed = workspaceRoot.replace(/[\\/]+$/, "");
	if (!trimmed) return workspaceRoot;
	const parts = trimmed.split(/[\\/]/).filter(Boolean);
	return parts[parts.length - 1] ?? workspaceRoot;
}

function sessionStatusLabel(session: SessionListItemDTO): string {
	if (session.active_flow_run_count > 0) return "Active";
	return "Open";
}

function sessionStatusTone(session: SessionListItemDTO): string {
	if (session.active_flow_run_count > 0) return "info";
	return statusClass(session.session_status);
}

function sessionActivitySummary(session: SessionListItemDTO): string {
	const parts = [
		countLabel(session.conversation_count, "conversation"),
		countLabel(session.flow_run_count, "flow"),
	].filter(Boolean);
	return parts.length ? parts.join(" · ") : "No activity";
}

function countLabel(count: number, noun: string): string | null {
	if (count <= 0) return null;
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** The text for a Session with no usable activity time; otherwise the list shows how long ago it was active. */
function sessionDateUnknown(value: string): string | undefined {
	if (!value || value.startsWith("1970-01-01")) return "No activity yet";
	return Number.isNaN(new Date(value).getTime()) ? "Unknown time" : undefined;
}
