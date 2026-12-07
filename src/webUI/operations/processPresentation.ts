import type {
	SessionBackgroundAgentDTO,
	ShellProcessEndReason,
	ShellProcessRuntimeDTO,
} from "../../server";

/** The words and marker the Processes list and the process page share for one background process. */

export const ENDED_PROCESSES_FIRST_SHOWN = 10;
export const ENDED_PROCESSES_PAGE = 50;

/** Name of a process in the left column: the first 40 characters of the command, cut at a space. */
export function processName(command: string): string {
	const flat = command.replace(/\s+/g, " ").trim();
	if (flat.length <= 40) return flat;
	const cut = flat.slice(0, 40);
	const space = cut.lastIndexOf(" ");
	return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const INTERPRETERS = new Set(["python", "python3", "node", "bun", "deno", "sh", "bash", "zsh", "ruby", "perl", "php", "uv", "npx", "bunx", "pnpm", "npm", "yarn", "go", "cargo", "java"]);

/**
 * A process's short name for the sidebar: the program, or the script it runs (`serve.py`), with the
 * rest of the command as grey detail. Leading `NAME=value`, `cd dir &&` and `exec` wrappers are skipped; an
 * inline script (`python3 - <<'PY'`) is named after its interpreter.
 */
export function processShortName(command: string): { name: string; detail: string } {
	const flat = command.replace(/\s+/g, " ").trim();
	let rest = flat.replace(/^(cd\s+\S+\s*&&\s*)+/, "");
	while (/^[A-Za-z_][A-Za-z0-9_]*=\S*\s/.test(rest)) rest = rest.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, "");
	rest = rest.replace(/^exec\s+(?:--\s+)?/, "");
	const words = rest.split(" ");
	const base = (word: string) => word.replace(/^['"]|['"]$/g, "").split("/").filter(Boolean).pop() ?? word;
	const program = base(words[0] ?? "");
	if (!program) return { name: flat, detail: "" };
	if (INTERPRETERS.has(program)) {
		const scriptIndex = words.findIndex((word, index) => index > 0 && !word.startsWith("-") && !word.startsWith("<"));
		const heredoc = words.some(word => word.startsWith("<<"));
		if (heredoc) return { name: `${program} (inline script)`, detail: "" };
		if (scriptIndex > 0) return { name: base(words[scriptIndex]!), detail: words.slice(scriptIndex + 1).join(" ") };
	}
	return { name: program, detail: words.slice(1).join(" ") };
}

type ProcessStateFacts = Pick<ShellProcessRuntimeDTO, "state" | "end_reason" | "end_confirmation"> & {
	exit_code?: number | null;
	signal?: string | null;
};

/** A status from the shared marker vocabulary (status-marker.tsx) for a process. */
export function processMarkerStatus(process: ProcessStateFacts): string {
	switch (process.state) {
		case "starting":
		case "running":
		case "stopping":
			return "running";
		case "stop_failed":
			return "failed";
		case "exited":
			return process.signal || (process.exit_code !== undefined && process.exit_code !== null && process.exit_code !== 0)
				? "failed"
				: "completed";
		case "stopped":
		case "lost":
		case "unknown":
			return "cancelled";
	}
}

export function processMarkerTitle(process: ProcessStateFacts): string {
	return processStatusText(process);
}

const END_REASON_TEXT: Record<Exclude<ShellProcessEndReason, "exited">, string> = {
	page_stop: "Stopped from the page",
	agent_stop: "Stopped by an agent",
	flow_ended: "Stopped when FlowRun ended",
	session_closed: "Stopped when session closed",
	session_killed: "Stopped by Kill",
	turn_interrupted: "Stopped when its turn was interrupted",
	recovery: "Stopped by recovery",
	lost: "Lost (process disappeared)",
	host_restart: "Outcome unknown after reopen",
	user_confirmed_ended: "Confirmed ended by user",
	unknown: "Unknown",
};

const END_CONFIRMATION_TEXT: Record<NonNullable<ShellProcessRuntimeDTO["end_confirmation"]>, string> = {
	user_confirmed_ended: "Confirmed ended by user",
	stop_succeeded: "Stop confirmed by the host",
};

/** What confirmed that the process ended. */
export function endConfirmationText(reason: NonNullable<ShellProcessRuntimeDTO["end_confirmation"]>): string {
	return END_CONFIRMATION_TEXT[reason];
}

/** "Stopped by User", with a dash when an older record does not say. */
export function stoppedByText(stoppedBy: { label: string } | undefined): string {
	return `Stopped by ${stoppedBy?.label ?? "\u2014"}`;
}

export function processStatusText(process: ProcessStateFacts): string {
	switch (process.state) {
		case "starting":
			return "Starting";
		case "running":
			return "Running";
		case "stopping":
			return "Stopping…";
		case "stop_failed":
			return "Stop failed";
		case "unknown":
			return process.end_reason === "host_restart" ? END_REASON_TEXT.host_restart : "Unknown";
		default:
			break;
	}
	if (process.end_reason === "exited" || (!process.end_reason && process.state === "exited")) {
		if (process.signal) return `Exited by ${process.signal}`;
		return `Exited ${process.exit_code ?? 0}`;
	}
	return process.end_reason ? END_REASON_TEXT[process.end_reason] : "Unknown";
}

/** A status from the shared marker vocabulary for a background Agent's own Turn status. */
export function agentMarkerStatus(agent: Pick<SessionBackgroundAgentDTO, "state">): string {
	switch (agent.state) {
		case "completed":
			return "completed";
		case "failed":
			return "failed";
		case "cancelled":
		case "interrupted":
			return "cancelled";
		default:
			return "running";
	}
}

/** What a background Agent is doing or how it ended, in words; a stop names who stopped it. */
export function agentStatusText(agent: Pick<SessionBackgroundAgentDTO, "state" | "stopped_by"> & Partial<Pick<SessionBackgroundAgentDTO, "unsettled_process_refs">>): string {
	const left = agent.unsettled_process_refs?.length ?? 0;
	const text = agentEndText(agent);
	// The round is stopped but the host still holds a command it started: say so, the Stop can be asked again.
	return left > 0 ? `${text} \u00b7 ${left} background command${left === 1 ? "" : "s"} not confirmed ended` : text;
}

function agentEndText(agent: Pick<SessionBackgroundAgentDTO, "state" | "stopped_by">): string {
	switch (agent.state) {
		case "queued":
			return "Queued";
		case "completed":
			return "Completed";
		case "failed":
			return "Failed";
		case "interrupted":
			return "Interrupted";
		case "cancelled":
			return stoppedByText(agent.stopped_by);
		default:
			return "Running";
	}
}
