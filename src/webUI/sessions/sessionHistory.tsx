import { openReopenItemCount } from "./reopenReport";
import type { SessionReopenReportsDTO } from "../../server";
import { RelativeTime } from "../components/relativeTime";
import { NimblingsLogo } from "../components/nimblingsLogo";
import {
	Activity,
	Clock3,
	Plus,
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
import { UnopenableSessionRow } from "./unopenableSessionRow";

export function SessionPicker(props: {
	sessions: SessionListItemDTO[];
	loading: boolean;
	error: unknown;
	onChoose: (sessionId: string) => void;
	onNew: () => void;
	onBack: () => void;
	onOpenTeammates: () => void;
	onRefresh: () => void;
	onOpenSettings: () => void;
}) {
	const [filter, setFilter] = useState("");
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
	return (
		<div className="session-browser">
			<div className="session-browser-inner">
				<header className="session-browser-header">
					<div className="session-browser-title">
						<NimblingsLogo size={48} />
						<div>
							<div className="eyebrow">Nimblings WebUI</div>
							<h1>Session history</h1>
						</div>
					</div>
					<div
						className="session-browser-stats"
						role="status"
						aria-label="Session summary"
					>
						<span>
							<strong>{props.sessions.length}</strong> {props.sessions.length === 1 ? "session" : "sessions"}
						</span>
						<span>
							<strong>{totalFlowRuns}</strong> {totalFlowRuns === 1 ? "flow" : "flows"}
						</span>
					</div>
					<button
						type="button" className="text-button" onClick={props.onBack}
					>Back to conversation</button>
					<button
						type="button" className="text-button" onClick={props.onOpenTeammates}
					><Users size={16} /> Teammates</button>
					<button
						type="button"
						className="text-button"
						onClick={props.onOpenSettings}
					>
						<Settings2 size={16} /> Settings
					</button>
					<button
						type="button"
						className="primary-button session-create-button"
						onClick={props.onNew}
					>
						<Plus size={16} /> New conversation
					</button>
				</header>
				<div className="session-browser-toolbar">
					<button type="button" className="text-button" onClick={props.onRefresh} disabled={props.loading}>Refresh history</button>
					<label className="session-search">
						<Search size={16} />
						<input
							type="search"
							value={filter}
							onChange={(event) => setFilter(event.target.value)}
							placeholder="Search history"
						/>
					</label>
					{props.loading ? (
						<span className="state-chip info">Loading</span>
					) : null}
					{props.error ? (
						<span className="state-chip danger">Unable to load sessions</span>
					) : null}
				</div>
				<section className="session-list" aria-label="Available sessions">
					{visibleSessions.map((session) => (
						<SessionChoice
							key={session.session_id}
							session={session}
							onChoose={props.onChoose}
						/>
					))}
					{!props.loading && visibleSessions.length === 0 ? (
						<div className="empty-panel">No matching sessions.</div>
					) : null}
				</section>
			</div>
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
	const recoveryCount =
		props.session.interrupted_flow_run_count;
	const statusTone = sessionStatusTone(props.session);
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
					<strong>{sessionTitle(props.session)}</strong>
					{waiting ? <span className="state-chip warning">Waiting for you</span> : null}
					<span className={`state-chip ${statusTone}`}>
						{sessionStatusLabel(props.session)}
					</span>
				</span>
			</span>
			<span className="session-choice-meta">
				<span>
					<Clock3 size={14} />
					{sessionDateUnknown(props.session.updated_at) ?? <RelativeTime value={props.session.updated_at} />}
				</span>
				<span>
					<Activity size={14} />
					{sessionActivitySummary(props.session)}
				</span>
				{recoveryCount > 0 ? (
					<span className="session-recovery-text">
						{recoveryCount} recovery item{recoveryCount === 1 ? "" : "s"}
					</span>
				) : null}
			</span>
		</button>
		<button type="button" className="text-button" onClick={() => { setTitle(props.session.title); setRenaming(true); setError(undefined); }} aria-label={`Rename ${sessionTitle(props.session)}`}>Rename</button>
		{renaming ? <form className="session-rename-form" onSubmit={(event) => { event.preventDefault(); void saveTitle(); }}>
			<label>Session title<input ref={renameInput} value={title} onChange={(event) => setTitle(event.target.value)} disabled={saving} /></label>
			<button type="submit" className="primary-button" disabled={saving || !title.trim()}>Save name</button>
			<button type="button" className="text-button" disabled={saving} onClick={() => setRenaming(false)}>Cancel</button>
			{error ? <p className="command-error" role="alert">{error}</p> : null}
		</form> : null}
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
