import { createRoot } from "react-dom/client";
import { BackgroundWorkRow } from "../../../../../webUI/sessions/sessionTreeRow";
import { buildSessionBackgroundViewModel, type BackgroundWorkRowVM } from "../../../../../webUI/sessions/sessionBackground";
import type { SessionProcessesDTO } from "../../../../../server";
import "../../../../../webUI/styles.css";
import "../../../../../webUI/theme-notebook.css";
import "../../../../../webUI/sidebar.css";

/** Component layout fixture only: no AppServer, database, or runtime events. */
export function mountBackgroundRowLayout(theme: string, command: string, processes = false) {
	document.documentElement.dataset.theme = theme;
	const container = document.getElementById("root")!;
	const row = (id: string, label: string): BackgroundWorkRowVM => ({
		id, kind: "notice", label, status: "Held since reopen until you send a message here.", history: false,
		notice: {
			id, source_kind: "shell", source_id: id, title: label, created_at: "2030-01-01T00:00:00Z",
			recipient: { kind: "captain", conversation_id: "layout-captain" }, origin: {},
			state: "owed", reasons: [{ kind: "reopen" }], delivery_attempts: 0,
		},
	});
	const commands = [command, "exec python3 tools/checkpoints.py --checkpoint 8 --server server-3", "exec sleep 30"];
	const processRows: SessionProcessesDTO = {
		status: "ok", session_id: "layout-only", running_count: 3, ended_total: 0, latest_event_seq: 0, agents: [],
		processes: commands.map((command, index) => ({
			command, process_ref: `layout-${index}`, operation_id: `layout-${index}`, state: "running", runtime_owner: "held", can_stop: false,
			stops_with: "session", started_at: "2030-01-01T00:00:00Z",
			owner: index === 0 ? { kind: "captain", label: "Captain" } : index === 1 ? { kind: "teammate", label: "Guide Reviewer", teammate_id: "reviewer" } : { kind: "nimbling", label: "actor_opaque" },
		})),
	};
	const rows = processes ? buildSessionBackgroundViewModel(undefined, processRows).rows
		: [row("long-command", command), row("unbroken-command", `cat /reports/${"very-long-path-".repeat(20)}summary.json`)];
	createRoot(container).render(<div className="app-shell">
		<aside className="left-panel">
			<header className="panel-header"><div className="session-title">Background layout fixture</div></header>
			<nav className="tree-nav" aria-label="Session tree">
				<div className="tree-row"><button className="tree-title">Captain agent</button></div>
				<div className="tree-row tree-section"><span className="tree-title">Background</span></div>
				{rows.map(value => <BackgroundWorkRow key={value.id} row={value} sessionId="layout-only" onOpen={() => {
					document.getElementById("opened-conversation")!.textContent = value.id;
				}} />)}
			</nav>
		</aside>
		<main className="main-panel"><div className="content-surface">
			<h1>Background row layout fixture</h1>
			<p>Real sidebar rows and styles with long command titles. No product host or model calls.</p>
			<p>Opened conversation: <output id="opened-conversation">none</output></p>
		</div></main>
	</div>);
}
