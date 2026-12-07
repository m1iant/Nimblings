import { type RunStatusSubject } from "../flowRuns/runStatus";
import { displayRunStatus } from "../../core";

function displayOutcomeText(outcome: string): string {
	if (outcome === "success" || outcome === "succeeded")
		return "completed successfully";
	if (outcome === "failure" || outcome === "failed") return "failed";
	return displayStatusText(outcome);
}

/** Not Captain unless the caller says so: only Captain keeps "waiting agent" (see run-status.ts). */
function displayStatusText(status: string, subject?: RunStatusSubject): string {
	return displayRunStatus(status, { isCaptain: subject?.isCaptain }).replaceAll("_", " ");
}

function isTerminalFlowRunStatus(status: string): boolean {
	return (
		status === "succeeded" ||
		status === "failed" ||
		status === "cancelled" ||
		status === "interrupted"
	);
}

function isTerminalNodeStatus(status: string): boolean {
	return (
		status === "succeeded" ||
		status === "failed" ||
		status === "cancelled" ||
		status === "interrupted"
	);
}

export {
	displayOutcomeText,
	displayStatusText,
	isTerminalFlowRunStatus,
	isTerminalNodeStatus,
};
