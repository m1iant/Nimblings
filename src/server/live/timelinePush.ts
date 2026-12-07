
import {
	type TimelineEventTarget,
	readFlowRun,
	readTimelineEvents,
	TimelineReadError,
} from "../../storage";
import type {
	AppServerContext,
} from "../bootstrap/contextTypes";
import {
	timelineEventToDTO,
	timelineTargetDTO,
} from "../readModel/timelineEventDtos";
import type {
	FlowRunTimelineRouteParams,
	SessionTimelineRouteParams,
	TimelineReadDTO,
	TimelineReadOptions,
	TimelineRouteResponse,
} from "../readModel/timelineRouteContracts";
import { AppServerPublicSafeHttpError } from "../http/publicSafeError";
import { readRouteHttpStatus } from "../readModel/readRouteResponse";

export async function readSessionTimeline(
	context: AppServerContext,
	options: TimelineReadOptions = {},
): Promise<TimelineReadDTO> {
	return readTimeline(context, { kind: "session" }, options);
}

export async function readFlowRunTimeline(
	context: AppServerContext,
	flowRunId: string,
	options: TimelineReadOptions = {},
): Promise<TimelineReadDTO> {
	return readTimeline(
		context,
		{ kind: "flow_run", flow_run_id: flowRunId },
		options,
	);
}

export async function getSessionTimelineRoute(
	context: AppServerContext,
	params: SessionTimelineRouteParams,
): Promise<TimelineRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
			},
		};
	}

	return timelineRouteResponse(
		await readSessionTimeline(context, params.options ?? {}),
	);
}

export async function getFlowRunTimelineRoute(
	context: AppServerContext,
	params: FlowRunTimelineRouteParams,
): Promise<TimelineRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				flow_run_id: params.flowRunId,
			},
		};
	}
	const flowRun = await readFlowRun(context.db, params.flowRunId);
	if (!flowRun) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: context.sessionId,
				flow_run_id: params.flowRunId,
			},
		};
	}

	const body = await readFlowRunTimeline(
		context,
		params.flowRunId,
		params.options ?? {},
	);
	return timelineRouteResponse(body);
}

function timelineRouteResponse(
	body: TimelineReadDTO,
): TimelineRouteResponse {
	return { http_status: readRouteHttpStatus(body.status), body };
}

async function readTimeline(
	context: AppServerContext,
	target: TimelineEventTarget,
	options: TimelineReadOptions,
): Promise<TimelineReadDTO> {
	try {
		const page = await readTimelineEvents(context.db, {
			target,
			after_event_seq: options.afterEventSeq,
			before_event_seq: options.beforeEventSeq,
			through_event_seq: options.snapshotEventSeq,
			limit: options.limit,
		});

		return {
			status: "ok",
			session_id: context.sessionId,
			target: timelineTargetDTO(context, target),
			snapshot_event_seq: page.snapshot_event_seq,
			items: page.events.map((event) =>
				timelineEventToDTO(context, event),
			),
			limit: page.limit,
			oldest_event_seq: page.oldest_event_seq,
			newest_event_seq: page.newest_event_seq,
			has_older: page.has_older,
			has_newer: page.has_newer,
		};
	} catch (error) {
		if (!(error instanceof TimelineReadError)) throw error;
		if (
			error.code === "timeline_flow_run_not_found" &&
			target.kind === "flow_run"
		) {
			return {
				status: "not_found",
				session_id: context.sessionId,
				...(target.kind === "flow_run"
					? { flow_run_id: target.flow_run_id }
					: {}),
			};
		}
		if (
			error.code === "timeline_flow_run_not_found" ||
			error.code === "timeline_event_contract_invalid" ||
			error.code === "timeline_event_owner_missing" ||
			error.code === "timeline_event_owner_mismatch"
		) {
			// A persisted normalized fact failed server-side materialization. This
			// is not a bad client query and must reach the HTTP 500 fail-closed path.
			throw AppServerPublicSafeHttpError.timelineMaterialization(error);
		}
		return {
			status: "invalid_request",
			session_id: context.sessionId,
			code: error.code,
			message: publicTimelineReadErrorMessage(error),
		};
	}
}

function publicTimelineReadErrorMessage(error: TimelineReadError): string {
	switch (error.code) {
		case "timeline_boundary_conflict":
			return "after_event_seq and before_event_seq are mutually exclusive.";
		case "timeline_invalid_boundary":
			return "Timeline boundaries must be non-negative safe integers.";
		case "timeline_invalid_limit":
			return "Timeline limit must be a positive safe integer.";
		case "timeline_future_snapshot":
			return "snapshot_event_seq cannot be newer than the durable timeline.";
		case "timeline_event_contract_invalid":
		case "timeline_event_owner_missing":
		case "timeline_event_owner_mismatch":
			throw AppServerPublicSafeHttpError.timelineMaterialization(error);
		case "timeline_flow_run_not_found":
			return "FlowRun was not found in this timeline snapshot.";
	}
}
