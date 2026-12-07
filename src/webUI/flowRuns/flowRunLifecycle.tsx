import { useState } from "react";
import type {
	FlowRunNodeAttemptDTO,
	FlowRunNodeAttemptSymbol,
	FlowRunNodeLifecycleStepDTO,
} from "../../server";
import { nodeRunDisplayStatus } from "./runStatus";
import { displayRunStatus } from "../../core";
import { formatDateTime, formatElapsed, formatLocalTime } from "../components/timeFormat";

/** Glyph for a server-decided attempt symbol; colour comes from the CSS class. */
export function symbolGlyph(symbol: FlowRunNodeAttemptSymbol): string {
	return {
		queued: "○",
		running: "●",
		waiting: "◔",
		done: "✔",
		ran: "✔",
		failed: "✖",
		stopped: "⊘",
	}[symbol];
}

/**
 * Duration shown on one attempt dot: the server's `duration_ms` once the
 * attempt ended, otherwise the live span since `started_at`.
 */
export function attemptDurationText(
	attempt: Pick<FlowRunNodeAttemptDTO, "duration_ms" | "started_at" | "symbol">,
	now: number,
): string {
	if (attempt.duration_ms !== undefined)
		return formatElapsed(attempt.duration_ms);
	if (
		(attempt.symbol === "running" || attempt.symbol === "waiting") &&
		attempt.started_at
	)
		return formatElapsed(now - Date.parse(attempt.started_at));
	return "";
}

/** Compact elapsed units for the Progress strip, distinct from wall-clock times. */
export function compactExecutionDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "";
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < 86400) return `${(Math.floor(seconds / 360) / 10).toFixed(1)}h`;
	return `${Math.floor(seconds / 86400)}d ${Math.floor(seconds % 86400 / 3600)}h`;
}

/** Folded tool cycles count as execution; input/guard boundaries end a phase. */
function runningDurationText(attempt: FlowRunNodeAttemptDTO, steps: FlowRunNodeLifecycleStepDTO[], index: number, now: number): string {
	const step = steps[index];
	if (!step) return "";
	const firstRunning = steps.findIndex(item => item.kind === "status" && item.status === "running");
	const start = step.occurred_at ?? (index === firstRunning ? attempt.started_at : undefined);
	if (!start) return "";
	const next = steps[index + 1];
	const end = next?.occurred_at ?? (!next ? attempt.terminal_at : undefined);
	if (end) return compactExecutionDuration(Date.parse(end) - Date.parse(start));
	// An unknown boundary must not keep an old or completed phase ticking.
	if (next) return "";
	if (attempt.duration_ms !== undefined) return compactExecutionDuration(attempt.duration_ms);
	if (attempt.symbol !== "running" && attempt.symbol !== "waiting") return "";
	return compactExecutionDuration(now - Date.parse(start));
}

function lifecycleStepSymbol(step: FlowRunNodeLifecycleStepDTO): FlowRunNodeAttemptSymbol {
	if (["failed", "rejected"].includes(step.status)) return "failed";
	if (["succeeded", "passed", "answered", "selected"].includes(step.status))
		return "done";
	if (["cancelled", "interrupted"].includes(step.status)) return "stopped";
	// A tool call is the node's own work.
	if (displayRunStatus(step.status) === "running") return "running";
	if (
		step.status.startsWith("waiting") ||
		["paused", "pending_input"].includes(step.status)
	)
		return "waiting";
	return step.status === "running" ? "running" : "queued";
}

/**
 * Tool waits (including spawned agents) and scheduler resumes belong to the
 * same node execution.
 * Keep its original Running event and every business boundary; the complete
 * history remains in the DTO and event log. Incomplete history without a
 * Running event keeps its known waiting state instead of inventing execution.
 */
function foldedLifecycleSteps(steps: FlowRunNodeLifecycleStepDTO[]) {
	const visible: FlowRunNodeLifecycleStepDTO[] = [];
	let hasRunning = false;
	let resumingTool = false;
	for (const step of steps) {
		if (step.kind === "status") {
			if (
				(step.status === "waiting_tool" || step.status === "waiting_agent") &&
				hasRunning
			) {
				resumingTool = true;
				continue;
			}
			if (
				resumingTool &&
				(step.status === "ready" || step.status === "running")
			) {
				if (step.status === "running") resumingTool = false;
				continue;
			}
		}
		resumingTool = false;
		hasRunning = step.kind === "status" && step.status === "running";
		visible.push(step);
	}
	return visible;
}

/** Render node execution milestones; tools stay inside their execution. */
export function AttemptStrip(props: {
	attempts: FlowRunNodeAttemptDTO[];
	startedAt?: string;
	runStartedAt?: string;
	now: number;
}) {
	const [unfolded, setUnfolded] = useState(false);
	const { attempts } = props;
	const folded = !unfolded && attempts.length > 12;
	const visible = folded ? [attempts[0]!, ...attempts.slice(-10)] : attempts;
	const displayTime = (value: string) => {
		const runDate = props.runStartedAt ? formatDateTime(props.runStartedAt)?.slice(0, 10) : undefined;
		const valueDate = formatDateTime(value)?.slice(0, 10);
		return runDate && valueDate && valueDate !== runDate ? formatDateTime(value) : formatLocalTime(value);
	};
	return (
		<span className="flow-attempt-strip">
			{visible.map((attempt, index) => {
				const steps = attempt.lifecycle?.length
					? foldedLifecycleSteps(attempt.lifecycle)
					: [
							{
								id: attempt.node_run_id,
								kind: "status" as const,
								status: attempt.status,
								label: nodeRunDisplayStatus(attempt)
									.replaceAll("_", " ")
									.replace(/^./, (c) => c.toUpperCase()),
							},
						];
				const duration = attemptDurationText(attempt, props.now);
				return (
					<span
						className="flow-attempt-group"
						key={attempt.node_run_id}
					>
						{folded && index === 1 ? (
							<button
								type="button"
								className="flow-attempt-more"
								aria-label={`Show ${attempts.length - 11} more attempts`}
								onClick={() => setUnfolded(true)}
							>
								… +{attempts.length - 11}
							</button>
						) : null}
						{index > 0 ? (
							<span className="flow-attempt-boundary">
								{attempt.cause === "guard_repair" &&
								attempt.label?.startsWith("repair")
									? attempt.label.replace(/^r/, "R")
									: `${attempt.cause === "guard_repair" ? "Repair" : attempt.cause === "guard_recheck" ? "Recheck" : "Run"} · attempt ${attempt.attempt}`}
								<span aria-hidden="true">→</span>
							</span>
						) : null}
						{steps.map((step, stepIndex) => (
							<span
								key={step.id}
								className={`flow-attempt-dot ${lifecycleStepSymbol(step)}`}
								data-node-run-id={attempt.node_run_id}
								data-lifecycle-status={step.status}
								data-lifecycle-kind={step.kind}
								title={
									step.occurred_at
										? `${step.label} · ${formatDateTime(step.occurred_at)}`
										: step.label
								}
							>
								<span className="flow-attempt-label">{step.label}</span>
								<span className="flow-attempt-glyph" aria-hidden="true">
									{symbolGlyph(lifecycleStepSymbol(step))}
								</span>
								<span className="flow-attempt-duration">
									{step.kind === "status" && step.status === "running"
										? runningDurationText(attempt, steps, stepIndex, props.now)
										: index === 0 && stepIndex === 0 && props.startedAt ? <time dateTime={props.startedAt}>{displayTime(props.startedAt)}</time> : stepIndex === steps.length - 1 && attempt.terminal_at ? <time dateTime={attempt.terminal_at}>{displayTime(attempt.terminal_at)}</time> : stepIndex === steps.length - 1 ? duration : ""}
								</span>
							</span>
						))}
					</span>
				);
			})}
		</span>
	);
}
