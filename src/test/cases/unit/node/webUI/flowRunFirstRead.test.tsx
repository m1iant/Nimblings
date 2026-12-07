import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { commandResultDTOSchema } from "../../../../../core";
import {
	clearFlowRunFirstReadPending,
	FLOW_RUN_FIRST_READ_LEASE_MS,
	flowRunFirstReadPhase,
	isFlowRunFirstReadPending,
	observeFlowRunFirstReadResult,
	subscribeFlowRunFirstReadPending,
} from "../../../../../webUI/flowRuns/flowRunFirstRead";
import { openCommandResultTarget } from "../../../../../webUI/data/commandResultTarget";
import {
	flowRunFirstReadQueryState,
	FlowRunReadFallback,
	flowRunReadPollInterval,
} from "../../../../../webUI/flowRuns/pageFlowRun";

describe("FlowRun first-read transition", () => {
	afterEach(() => vi.useRealTimers());

	it("keeps an accepted command-created FlowRun pending until its first DTO", () => {
		const sessionId = "session_pending_first_read";
		const flowRunId = "flow_run_pending_first_read";
		const isolatedSessionId = "session_pending_first_read_isolated";
		clearFlowRunFirstReadPending(sessionId, flowRunId);
		clearFlowRunFirstReadPending(isolatedSessionId, flowRunId);
		const openedTabs: Array<{ id: string; kind: string; flowRunId?: string }> = [];
		let markerPresentBeforeOpen = false;

		openAcceptedFlowRun(
			sessionId,
			flowRunId,
			"cmd_pending_first_read",
			(tab) => {
				markerPresentBeforeOpen = isFlowRunFirstReadPending(
					sessionId,
					flowRunId,
				);
				openedTabs.push(tab);
			},
		);

		expect(markerPresentBeforeOpen).toBe(true);
		expect(openedTabs).toEqual([
			expect.objectContaining({
				id: `flow:${flowRunId}`,
				kind: "flowrun",
				flowRunId: flowRunId,
			}),
		]);
		expect(isFlowRunFirstReadPending(sessionId, flowRunId)).toBe(true);
		expect(
			isFlowRunFirstReadPending(sessionId, `${flowRunId}_other`),
		).toBe(false);
		expect(isFlowRunFirstReadPending(isolatedSessionId, flowRunId)).toBe(false);
		openAcceptedFlowRun(
			isolatedSessionId,
			flowRunId,
			"cmd_pending_first_read_isolated",
			() => undefined,
		);
		expect(isFlowRunFirstReadPending(isolatedSessionId, flowRunId)).toBe(true);
		const temporaryMissingStatus = "not_found";
		expect(
			flowRunFirstReadPhase({
				pending: true,
				status: temporaryMissingStatus,
				hasError: false,
			}),
		).toBe("pending");
		expect(
			flowRunReadPollInterval(
				{ status: temporaryMissingStatus },
				true,
				false,
			),
		).toBe(500);
		observeFlowRunFirstReadResult(sessionId, flowRunId, {
			status: temporaryMissingStatus,
			hasError: false,
		});
		expect(isFlowRunFirstReadPending(sessionId, flowRunId)).toBe(true);
		const pendingHtml = renderToStaticMarkup(
			<FlowRunReadFallback pending query={unavailableQuery()} />,
		);
		expect(pendingHtml).toContain("FlowRun is starting.");
		expect(pendingHtml).not.toContain("This page is not available.");

		expect(
			flowRunFirstReadPhase({
				pending: true,
				status: "ok",
				hasError: false,
			}),
		).toBe("available");
		observeFlowRunFirstReadResult(sessionId, flowRunId, {
			status: "ok",
			hasError: false,
		});
		expect(isFlowRunFirstReadPending(sessionId, flowRunId)).toBe(false);
		expect(isFlowRunFirstReadPending(isolatedSessionId, flowRunId)).toBe(true);
		clearFlowRunFirstReadPending(isolatedSessionId, flowRunId);
		expect(
			flowRunReadPollInterval(
				{ status: "ok", flow_status: "running" },
				false,
				false,
			),
		).toBe(500);
	});

	it("marks a synchronously completed latest-preview Run before its first query", () => {
		const sessionId = "session_completed_preview_run";
		const flowRunId = "flow_run_completed_preview_run";
		clearFlowRunFirstReadPending(sessionId, flowRunId);
		let initialPhase: ReturnType<typeof flowRunFirstReadQueryState> | undefined;
		let initialHtml = "";

		openCompletedPreviewFlowRun(
			sessionId,
			flowRunId,
			"cmd_completed_preview_run",
			(tab) => {
				expect(tab).toEqual(
					expect.objectContaining({
						id: `flow:${flowRunId}`,
						kind: "flowrun",
						flowRunId: flowRunId,
					}),
				);
				const pendingBeforeNavigation = isFlowRunFirstReadPending(
					sessionId,
					flowRunId,
				);
				initialPhase = flowRunFirstReadQueryState(
					{ data: undefined, displayData: undefined, error: null },
					pendingBeforeNavigation,
				);
				initialHtml = renderToStaticMarkup(
					<FlowRunReadFallback
						pending={initialPhase.phase === "pending"}
						query={initialQuery()}
					/>,
				);
			},
		);

		expect(initialPhase).toEqual({
			rawStatus: undefined,
			hasError: false,
			phase: "pending",
		});
		expect(initialHtml).toContain("FlowRun is starting.");
		expect(initialHtml).not.toContain("This page is not available.");
		expect(flowRunReadPollInterval(undefined, true, false)).toBe(500);

		observeFlowRunFirstReadResult(sessionId, flowRunId, {
			status: "ok",
			hasError: false,
		});
		expect(isFlowRunFirstReadPending(sessionId, flowRunId)).toBe(false);
	});

	it("keeps the unavailable page for a genuinely unknown FlowRun", () => {
		const sessionId = "session_genuine_not_found";
		const flowRunId = "flow_run_genuine_not_found";
		clearFlowRunFirstReadPending(sessionId, flowRunId);

		expect(isFlowRunFirstReadPending(sessionId, flowRunId)).toBe(false);
		expect(
			flowRunFirstReadPhase({
				pending: false,
				status: "not_found",
				hasError: false,
			}),
		).toBe("unavailable");
		expect(
			flowRunReadPollInterval({ status: "not_found" }, false, false),
		).toBe(false);
		const unavailableHtml = renderToStaticMarkup(
			<FlowRunReadFallback pending={false} query={unavailableQuery()} />,
		);
		expect(unavailableHtml).toContain("This page is not available.");
	});

	it("does not turn already-applied FlowRun navigation into a creation lease", () => {
		const sessionId = "session_already_applied_run";
		const flowRunId = "flow_run_already_applied_run";
		clearFlowRunFirstReadPending(sessionId, flowRunId);
		let markerPresentBeforeOpen = true;

		openCommandResultTarget(
			commandResultDTOSchema.parse({
				status: "already_applied",
				current_ref: {
					kind: "flow_run",
					session_id: sessionId,
					flow_run_id: flowRunId,
				},
			}),
			(tab) => {
				markerPresentBeforeOpen = isFlowRunFirstReadPending(
					sessionId,
					flowRunId,
				);
				expect(tab.id).toBe(`flow:${flowRunId}`);
			},
		);

		expect(markerPresentBeforeOpen).toBe(false);
		expect(
			flowRunFirstReadPhase({
				pending: false,
				status: "not_found",
				hasError: false,
			}),
		).toBe("unavailable");
	});

	it("does not lease an unrelated completed command with a FlowRun result", () => {
		const sessionId = "session_completed_flow_control";
		const flowRunId = "flow_run_completed_flow_control";
		clearFlowRunFirstReadPending(sessionId, flowRunId);

		openCommandResultTarget(
			commandResultDTOSchema.parse({
				status: "completed",
				command_id: "cmd_completed_flow_control",
				command_type: "flow_run.pause",
				result_ref: {
					kind: "flow_run",
					session_id: sessionId,
					flow_run_id: flowRunId,
				},
			}),
			(tab) => expect(tab.id).toBe(`flow:${flowRunId}`),
		);

		expect(isFlowRunFirstReadPending(sessionId, flowRunId)).toBe(false);
	});

	it("uses raw projection failure instead of displayed last-good not-found", () => {
		const sessionId = "session_failed_first_read";
		const projectionFlowRunId = "flow_run_projection_failed_first_read";
		openCompletedPreviewFlowRun(
			sessionId,
			projectionFlowRunId,
			"cmd_projection_failed_first_read",
			() => undefined,
		);

		const initialMissing = flowRunFirstReadQueryState(
			{
				data: { status: "not_found" },
				displayData: { status: "not_found" },
				error: null,
			},
			true,
		);
		observeFlowRunFirstReadResult(sessionId, projectionFlowRunId, {
			status: initialMissing.rawStatus,
			hasError: initialMissing.hasError,
		});
		expect(initialMissing.phase).toBe("pending");
		expect(
			isFlowRunFirstReadPending(sessionId, projectionFlowRunId),
		).toBe(true);

		const rawProjectionWithLastGoodMissing = flowRunFirstReadQueryState(
			{
				data: { status: "projection_unavailable" },
				displayData: { status: "not_found" },
				error: null,
			},
			true,
		);
		expect(rawProjectionWithLastGoodMissing.rawStatus).toBe(
			"projection_unavailable",
		);
		expect(rawProjectionWithLastGoodMissing.phase).toBe("unavailable");
		observeFlowRunFirstReadResult(sessionId, projectionFlowRunId, {
			status: rawProjectionWithLastGoodMissing.rawStatus,
			hasError: rawProjectionWithLastGoodMissing.hasError,
		});
		expect(
			isFlowRunFirstReadPending(sessionId, projectionFlowRunId),
		).toBe(false);
		expect(
			flowRunFirstReadPhase({
				pending: isFlowRunFirstReadPending(sessionId, projectionFlowRunId),
				status: "not_found",
				hasError: false,
			}),
		).toBe("unavailable");
		expect(
			flowRunReadPollInterval({ status: "not_found" }, false, false),
		).toBe(false);
	});

	it("clears a network failure and stops creation-gap polling", () => {
		const sessionId = "session_failed_first_read";
		const networkFlowRunId = "flow_run_network_failed_first_read";
		openAcceptedFlowRun(
			sessionId,
			networkFlowRunId,
			"cmd_network_failed_first_read",
			() => undefined,
		);
		expect(
			flowRunFirstReadPhase({
				pending: true,
				status: undefined,
				hasError: true,
			}),
		).toBe("unavailable");
		expect(flowRunReadPollInterval(undefined, true, true)).toBe(false);
		observeFlowRunFirstReadResult(sessionId, networkFlowRunId, {
			status: undefined,
			hasError: true,
		});
		expect(isFlowRunFirstReadPending(sessionId, networkFlowRunId)).toBe(false);
	});

	it("expires an abandoned first-read lease without extending it on remark", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-08-27T00:00:00.000Z"));
		const sessionId = "session_expired_first_read";
		const flowRunId = "flow_run_expired_first_read";
		let expiryNotifications = 0;
		const unsubscribe = subscribeFlowRunFirstReadPending(
			() => (expiryNotifications += 1),
		);
		openAcceptedFlowRun(
			sessionId,
			flowRunId,
			"cmd_expired_first_read",
			() => undefined,
		);
		expiryNotifications = 0;

		vi.advanceTimersByTime(FLOW_RUN_FIRST_READ_LEASE_MS - 1_000);
		openAcceptedFlowRun(
			sessionId,
			flowRunId,
			"cmd_expired_first_read_repeat",
			() => undefined,
		);
		vi.advanceTimersByTime(999);
		expect(isFlowRunFirstReadPending(sessionId, flowRunId)).toBe(true);
		expect(
			flowRunReadPollInterval({ status: "not_found" }, true, false),
		).toBe(500);

		vi.advanceTimersByTime(1);
		expect(expiryNotifications).toBe(1);
		expect(isFlowRunFirstReadPending(sessionId, flowRunId)).toBe(false);
		expect(
			flowRunFirstReadPhase({
				pending: false,
				status: "not_found",
				hasError: false,
			}),
		).toBe("unavailable");
		expect(
			flowRunReadPollInterval({ status: "not_found" }, false, false),
		).toBe(false);
		unsubscribe();
	});
});

function openAcceptedFlowRun(
	sessionId: string,
	flowRunId: string,
	commandId: string,
	openTab: Parameters<typeof openCommandResultTarget>[1],
) {
	return openCommandResultTarget(
		commandResultDTOSchema.parse({
			status: "accepted",
			command_id: commandId,
			command_type: "graph_version.run",
			target_ref: {
				kind: "flow_run",
				session_id: sessionId,
				flow_run_id: flowRunId,
			},
		}),
		openTab,
	);
}

function openCompletedPreviewFlowRun(
	sessionId: string,
	flowRunId: string,
	commandId: string,
	openTab: Parameters<typeof openCommandResultTarget>[1],
) {
	return openCommandResultTarget(
		commandResultDTOSchema.parse({
			status: "completed",
			command_id: commandId,
			command_type: "graph.run.latest",
			result_ref: {
				kind: "flow_run",
				session_id: sessionId,
				flow_run_id: flowRunId,
			},
		}),
		openTab,
	);
}

function initialQuery() {
	return {
		isLoading: true,
		isFetching: true,
		error: null,
		hasLastGoodData: false,
		readUnavailable: false,
		displayData: undefined,
		refetch: () => undefined,
	};
}

function unavailableQuery() {
	return {
		isLoading: false,
		isFetching: false,
		error: null,
		hasLastGoodData: false,
		readUnavailable: true,
		displayData: { status: "not_found" },
		refetch: () => undefined,
	};
}
