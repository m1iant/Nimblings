import { describe, expect, it } from "vitest";
import * as transport from "../../../../../webUI/conversations/input/conversationInputTransport";
import * as queuePanel from "../../../../../webUI/conversations/input/conversationQueuePanel";

describe("Queue and steer read recovery", () => {
	it("read-only network_error uses refresh wording instead of command retry wording", () => {
		const err = transport.failure("read", "network", "network_error", "retry_read");
		expect(err.message).not.toContain("Retry the same request to check its result");
		expect(err.message.toLowerCase()).toContain("refresh");

		// Command operation must preserve its existing command-safety wording.
		const cmdErr = transport.failure("command", "network", "network_error", "same_command");
		expect(cmdErr.message).toContain("Retry the same request to check its result");
	});

	it("queue/steer transient read failures retry with bounded attempts, while permanent/abort failures do not", () => {
		const shouldRetry = (transport as Record<string, unknown>).shouldRetryQueueRead as
			| ((failureCount: number, error: unknown) => boolean)
			| undefined;
		expect(typeof shouldRetry).toBe("function");

		const netErr = transport.failure("read", "network", "network_error", "retry_read");
		const timeoutErr = transport.failure("read", "network", "request_timeout", "retry_read");
		const abortErr = transport.failure("read", "aborted", "request_aborted", "retry_read");
		const badRequestErr = transport.failure("read", "http", "input_invalid", "none", { httpStatus: 400 });
		const gatewayErr = transport.failure("read", "http", "request_failed", "retry_read", { httpStatus: 503 });

		expect(shouldRetry!(0, netErr)).toBe(true);
		expect(shouldRetry!(1, netErr)).toBe(true);
		expect(shouldRetry!(2, netErr)).toBe(false);
		expect(shouldRetry!(0, timeoutErr)).toBe(true);
		expect(shouldRetry!(0, gatewayErr)).toBe(true);
		expect(shouldRetry!(0, abortErr)).toBe(false);
		expect(shouldRetry!(0, badRequestErr)).toBe(false);
	});

	it("an already-cached empty queue stays hidden on background read error (no flash of Queued inputs 0 + red alert)", () => {
		const shouldRender = (queuePanel as Record<string, unknown>).shouldRenderQueuePanel as
			| ((input: {
					hasQueue: boolean;
					held: boolean;
					hasEditor: boolean;
					canManage: boolean;
					hasInitialData: boolean;
					queueReadError: unknown;
					pageReadError: string | undefined;
					steerError: unknown;
					isFetchingMoreSteers: boolean;
					readOnly: boolean;
			  }) => boolean)
			| undefined;
		expect(typeof shouldRender).toBe("function");

		const netErr = transport.failure("read", "network", "network_error", "retry_read");
		// Cached empty queue + transient background refetch failure -> MUST stay hidden
		expect(
			shouldRender!({
				hasQueue: false,
				held: false,
				hasEditor: false,
				canManage: true,
				hasInitialData: true,
				queueReadError: netErr,
				pageReadError: undefined,
				steerError: undefined,
				isFetchingMoreSteers: false,
				readOnly: false,
			}),
		).toBe(false);

		// Initial load failure (never had data) -> MUST render so persistent failure isn't swallowed
		expect(
			shouldRender!({
				hasQueue: false,
				held: false,
				hasEditor: false,
				canManage: true,
				hasInitialData: false,
				queueReadError: netErr,
				pageReadError: undefined,
				steerError: undefined,
				isFetchingMoreSteers: false,
				readOnly: false,
			}),
		).toBe(true);
	});

	it("explicit Refresh or fresher queue read clears stale pageReadError", () => {
		const nextError = (queuePanel as Record<string, unknown>).resolveQueuePageReadErrorAfterRefresh as
			| ((input: {
					currentError: string | undefined;
					errorCapturedAt: number;
					queryDataUpdatedAt: number;
					queryIsError: boolean;
			  }) => string | undefined)
			| undefined;
		expect(typeof nextError).toBe("function");

		expect(
			nextError!({
				currentError: "The target or queue changed. Refresh and review before making a new request.",
				errorCapturedAt: 1000,
				queryDataUpdatedAt: 1050,
				queryIsError: false,
			}),
		).toBeUndefined();

		// Still visible before a fresher successful read lands
		expect(
			nextError!({
				currentError: "The target or queue changed. Refresh and review before making a new request.",
				errorCapturedAt: 1000,
				queryDataUpdatedAt: 900,
				queryIsError: false,
			}),
		).toBe("The target or queue changed. Refresh and review before making a new request.");
	});

	it("visible queue badge total matches rendered rows when notices are queued alongside ordinary inputs or while held", () => {
		const computeCounts = (queuePanel as Record<string, unknown>).computeQueueDisplayCounts as
			| ((input: {
					normalizedCount: number;
					pendingOrdinaryCount?: number;
					hiddenNormalized: number;
					localJobCount: number;
					pendingSteerCount: number;
					retainedInputCount: number;
					held: boolean;
					hasReadOnlyMore: boolean;
			  }) => { visibleTotal: number; hasQueue: boolean })
			| undefined;
		expect(typeof computeCounts).toBe("function");

		// Case 1: Held with 1 queued FlowRun notice (0 ordinary) -> badge MUST be 1 (not 0 above 1 row)
		expect(
			computeCounts!({
				normalizedCount: 1,
				pendingOrdinaryCount: 0,
				hiddenNormalized: 0,
				localJobCount: 0,
				pendingSteerCount: 0,
				retainedInputCount: 0,
				held: true,
				hasReadOnlyMore: false,
			}),
		).toEqual({ visibleTotal: 1, hasQueue: true });

		// Case 2: Unheld with 1 FlowRun notice + 1 user message -> visible panel shows 2 rows, badge MUST be 2 (not 1)
		expect(
			computeCounts!({
				normalizedCount: 2,
				pendingOrdinaryCount: 1,
				hiddenNormalized: 0,
				localJobCount: 0,
				pendingSteerCount: 0,
				retainedInputCount: 0,
				held: false,
				hasReadOnlyMore: false,
			}),
		).toEqual({ visibleTotal: 2, hasQueue: true });

		// Case 3: Unheld reopen-blocked notice only (pending_ordinary_count = 0) -> panel stays suppressed (pageReopenControls contract)
		expect(
			computeCounts!({
				normalizedCount: 1,
				pendingOrdinaryCount: 0,
				hiddenNormalized: 0,
				localJobCount: 0,
				pendingSteerCount: 0,
				retainedInputCount: 0,
				held: false,
				hasReadOnlyMore: false,
			}),
		).toEqual({ visibleTotal: 1, hasQueue: false });
	});

	it("surfaces initial Steer read error even when Queue already loaded empty", () => {
		const shouldRender = (
			queuePanel as unknown as {
				shouldRenderQueuePanel?: (input: {
					hasQueue: boolean;
					held: boolean;
					hasEditor: boolean;
					canManage: boolean;
					hasInitialData: boolean;
					hasInitialSteerData?: boolean;
					queueReadError: unknown;
					pageReadError: string | undefined;
					steerError: unknown;
					isFetchingMoreSteers: boolean;
					readOnly: boolean;
				}) => boolean;
			}
		).shouldRenderQueuePanel;
		expect(typeof shouldRender).toBe("function");

		// Queue succeeded empty, but Steers has never succeeded and failed -> MUST show error
		expect(
			shouldRender!({
				hasQueue: false,
				held: false,
				hasEditor: false,
				canManage: true,
				hasInitialData: true,
				hasInitialSteerData: false,
				queueReadError: null,
				pageReadError: undefined,
				steerError: new Error("initial steer read failed"),
				isFetchingMoreSteers: false,
				readOnly: false,
			}),
		).toBe(true);

		// Once Steers previously succeeded empty, a transient background steer error stays hidden
		expect(
			shouldRender!({
				hasQueue: false,
				held: false,
				hasEditor: false,
				canManage: true,
				hasInitialData: true,
				hasInitialSteerData: true,
				queueReadError: null,
				pageReadError: undefined,
				steerError: new Error("transient steer refetch error"),
				isFetchingMoreSteers: false,
				readOnly: false,
			}),
		).toBe(false);
	});
});
