import type { ServerPush } from "../../core";
import { shellProcessByToolOperationSync } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	isActiveShellOperationStatus,
	shellOutputStreamId,
	shellProcessDetailDTO,
} from "../readModel/detailDtos";
import { readShellLiveOutputSnapshot } from "../operations/operationShell";
import type { ShellLiveOutputSnapshotReadDTO } from "../operations/operationRouteContracts";
import type { ServerPushSubscription } from "./serverPushBus";

export type ShellLiveOutputAttachRouteParams = {
	sessionId: string;
	operationId: string;
	afterServerMessageId?: string;
	queueLimit?: number;
	contentDeltaMaxBufferedChars?: number;
};

export type ShellLiveOutputAttachRouteResponse =
	| {
			http_status: 200;
			body: {
				status: "ok";
				session_id: string;
				operation_id: string;
				snapshot: Extract<ShellLiveOutputSnapshotReadDTO, { status: "ok" }>;
				stream: ServerPushSubscription;
			};
	  }
	| {
			http_status: 200 | 404 | 503;
			body: Exclude<ShellLiveOutputSnapshotReadDTO, { status: "ok" }>;
	  };

export async function openShellLiveOutputRoute(
	context: AppServerContext,
	params: ShellLiveOutputAttachRouteParams,
): Promise<ShellLiveOutputAttachRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				operation_id: params.operationId,
			},
		};
	}

	const target = await readShellLiveOutputAttachTarget(
		context,
		params.operationId,
	);
	if (target.status !== "active") return target.response;
	if (!context.serverPushBus) {
		return {
			http_status: 503,
			body: {
				status: "unavailable",
				session_id: context.sessionId,
				operation_id: params.operationId,
				process_ref: target.processRef,
				error: {
					code: "server_push_bus_unavailable",
					message: "ServerPush live delivery is not configured.",
				},
			},
		};
	}

	const subscription = context.serverPushBus.subscribe({
		sessionId: context.sessionId,
		afterServerMessageId: params.afterServerMessageId,
		queueLimit: params.queueLimit,
		contentDeltaMaxBufferedChars: params.contentDeltaMaxBufferedChars,
		include: (push) =>
			isShellLiveOutputPush(push, {
				operationId: params.operationId,
				streamId: target.streamId,
			}),
	});
	let snapshot: ShellLiveOutputSnapshotReadDTO;
	try {
		snapshot = await readShellLiveOutputSnapshot(context, params.operationId);
	} catch (error) {
		subscription?.close();
		throw error;
	}
	if (snapshot.status === "not_found")
		return closeStreamAndReturn(subscription, {
			http_status: 404,
			body: snapshot,
		});
	if (snapshot.status === "unavailable")
		return closeStreamAndReturn(subscription, {
			http_status: 503,
			body: snapshot,
		});
	if (snapshot.status === "not_active")
		return closeStreamAndReturn(subscription, {
			http_status: 200,
			body: snapshot,
		});

	return {
		http_status: 200,
		body: {
			status: "ok",
			session_id: context.sessionId,
			operation_id: params.operationId,
			snapshot,
			stream: subscription,
		},
	};
}

function closeStreamAndReturn<
	TResponse extends ShellLiveOutputAttachRouteResponse,
>(
	subscription: ServerPushSubscription | undefined,
	response: TResponse,
): TResponse {
	subscription?.close();
	return response;
}

function isShellLiveOutputPush(
	push: ServerPush,
	input: {
		operationId: string;
		streamId: string;
	},
): boolean {
	if (push.kind === "content_delta") {
		return (
			push.stream_id === input.streamId &&
			(push.content_kind === "shell_stdout" ||
				push.content_kind === "shell_stderr")
		);
	}
	if (push.kind === "heartbeat" || push.kind === "server_notice") return true;
	if (push.kind !== "target_updated") return false;
	return (
		push.read_model_hints.some(
			(hint) =>
				hint.kind === "operation_detail" &&
				hint.operation_id === input.operationId,
		) ||
		[...push.affected_targets, ...(push.affected_refs ?? [])].some(
			(ref) =>
				ref.kind === "operation" && ref.operation_id === input.operationId,
		)
	);
}

async function readShellLiveOutputAttachTarget(
	context: AppServerContext,
	operationId: string,
): Promise<
	| {
			status: "active";
			processRef: string;
			streamId: string;
	  }
	| { status: "response"; response: ShellLiveOutputAttachRouteResponse }
> {
	const shellProcess = await shellProcessByToolOperationSync(
		context.db,
		operationId,
	);
	if (!shellProcess) {
		return {
			status: "response",
			response: {
				http_status: 404,
				body: {
					status: "not_found",
					session_id: context.sessionId,
					operation_id: operationId,
				},
			},
		};
	}
	// A stored ending does not end the stream while this host still holds the process
	// (the Stop wrote its ending before the signal landed): output keeps coming until it lets go.
	const heldByRuntime =
		context.shellProcessController?.snapshot?.(shellProcess.process_ref) !==
		undefined;
	if (
		!isActiveShellOperationStatus(shellProcess.operation.operation_status) &&
		!heldByRuntime
	) {
		return {
			status: "response",
			response: {
				http_status: 200,
				body: {
					status: "not_active",
					session_id: context.sessionId,
					operation_id: operationId,
					process_ref: shellProcess.process_ref,
					operation_status: shellProcess.operation.operation_status,
					outcome: shellProcess.operation.outcome ?? "unknown",
					process: shellProcessDetailDTO(context, shellProcess),
				},
			},
		};
	}
	return {
		status: "active",
		processRef: shellProcess.process_ref,
		streamId: shellOutputStreamId(shellProcess.process_ref),
	};
}
