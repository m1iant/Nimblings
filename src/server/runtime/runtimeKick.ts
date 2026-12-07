import type {
	BackgroundFlowRunRuntimeDrainer,
	FlowRunScheduler,
	KickFlowRunRuntimeInput,
} from "../../execution";
import { type FlowRunRuntimeBoundary, readFlowRunRuntimeBoundary } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { publishFlowRunTargetUpdated } from "../live/publish";

/** Direct product callers publish their exact successful kick before wake. */
export function createProductHostFlowRunScheduler(input: {
	context: AppServerContext;
	baseFlowRuntimeService: FlowRunScheduler;
	drainer: Pick<BackgroundFlowRunRuntimeDrainer, "wake">;
}): FlowRunScheduler {
	return {
		...input.baseFlowRuntimeService,
		async kick(kickInput) {
			const before = readFlowRunRuntimeBoundary(
				input.context.db,
				kickInput.flowRunId,
			);
			const result = await input.baseFlowRuntimeService.kick(kickInput);
			publishAdvancedFlowRunBoundary(
				input.context,
				kickInput.flowRunId,
				before,
				"product_host_kick",
			);
			input.drainer.wake(kickInput.flowRunId);
			return result;
		},
	};
}

/**
 * Kick runtime work after its initiating command has already committed.
 *
 * Runner ownership moves a thrown scheduler kick into durable recovery. A
 * post-commit runtime error must therefore not replace the accepted command
 * result with an HTTP 500. The latest durable FlowRun state is published on a
 * best-effort basis so generic AppServer clients can refresh immediately.
 */
export async function kickFlowRunRuntimeAfterDurableCommand(
	context: AppServerContext,
	input: KickFlowRunRuntimeInput,
): Promise<void> {
	if (!context.flowRuntimeService) return;
	if (context.wakeFlowRuntime) {
		context.wakeFlowRuntime(input.flowRunId);
		return;
	}
	let before: FlowRunRuntimeBoundary | undefined;
	try {
		before = readFlowRunRuntimeBoundary(context.db, input.flowRunId);
	} catch {
		// Runtime execution remains best effort after the durable Command commits.
	}
	try {
		await context.flowRuntimeService.kick(input);
	} catch {
		try {
			if (before) {
				publishAdvancedFlowRunBoundary(
					context,
					input.flowRunId,
					before,
					"runtime_kick_error",
				);
			}
		} catch {
			// The already-committed command result remains authoritative even if
			// best-effort recovery publication fails.
		}
	}
}

function publishAdvancedFlowRunBoundary(
	context: AppServerContext,
	flowRunId: string,
	before: FlowRunRuntimeBoundary | undefined,
	messageKind: "product_host_kick" | "runtime_kick_error",
): void {
	const after = readFlowRunRuntimeBoundary(context.db, flowRunId);
	if (!flowRunBoundaryAdvanced(before, after)) return;
	publishFlowRunTargetUpdated(context, {
		flowRunId: flowRunId,
		latestEventSeq: after.latestEventSeq,
		serverMessageId: `server_push_${messageKind}_${flowRunId}_${after.latestEventSeq}`,
	});
}

function flowRunBoundaryAdvanced(
	before: FlowRunRuntimeBoundary | undefined,
	after: FlowRunRuntimeBoundary | undefined,
): after is FlowRunRuntimeBoundary {
	if (!after) return false;
	return (
		!before ||
		after.status !== before.status ||
		after.latestEventSeq !== before.latestEventSeq
	);
}
