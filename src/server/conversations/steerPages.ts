import { readQueueCapabilities } from "./queueCapabilityPages";
import { readCommandQueueStateSync, type StorageReader } from "../../storage";
import { Buffer } from "node:buffer";
import { z } from "zod";
import {
	readConversationSteersSync,
	readSteerTargetSync,
} from "../../storage";
import { readSessionExecutionStateSync } from "../../storage";
import type { StorageTransaction } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { conversationInputDisplayParts } from "./conversationInputDtos";
import type {
	TurnSteerErrorDTO,
	SteerExecutionTargetDTO,
	TurnSteersRouteParams,
	TurnSteersRouteResponse,
} from "./steerRouteContracts";

export const steerIdentity = z
	.string()
	.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/);
const cursorSchema = z
	.object({
		conversation_id: steerIdentity,
		turn_id: steerIdentity.optional(),
		snapshot_event_seq: z.number().int().nonnegative().safe(),
		offset: z.number().int().nonnegative().safe(),
	})
	.strict();
export function steerRouteError(
	sessionId: string,
	status: TurnSteerErrorDTO["status"],
	code: string,
	message: string,
): TurnSteerErrorDTO {
	return { status, session_id: sessionId, error: { code, message } };
}
export function getConversationSteersRoute(
	context: AppServerContext,
	params: TurnSteersRouteParams,
): TurnSteersRouteResponse {
	const error = (
		httpStatus: 400 | 404 | 500,
		code: string,
		message: string,
	): TurnSteersRouteResponse => ({
		http_status: httpStatus,
		body: steerRouteError(
			params.sessionId,
			httpStatus === 400
				? "invalid_request"
				: httpStatus === 404
					? "not_found"
					: "stored_fact_error",
			code,
			message,
		),
	});
	if (params.sessionId !== context.sessionId)
		return error(
			404,
			"session_not_found",
			"Session is not hosted by this context.",
		);
	let cursor: z.infer<typeof cursorSchema> | undefined;
	const limit = params.limit ?? 50;
	try {
		steerIdentity.parse(params.conversationId);
		if (params.turnId !== undefined) steerIdentity.parse(params.turnId);
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
			throw new Error();
		if (
			params.snapshotEventSeq !== undefined &&
			(!Number.isSafeInteger(params.snapshotEventSeq) ||
				params.snapshotEventSeq < 0)
		)
			throw new Error();
		if (params.cursor !== undefined) {
			if (
				params.cursor.length > 2048 ||
				!/^[A-Za-z0-9_-]+$/.test(params.cursor)
			)
				throw new Error();
			cursor = cursorSchema.parse(
				JSON.parse(Buffer.from(params.cursor, "base64url").toString("utf8")),
			);
			if (
				cursor.conversation_id !== params.conversationId ||
				cursor.turn_id !== params.turnId ||
				(params.snapshotEventSeq !== undefined &&
					cursor.snapshot_event_seq !== params.snapshotEventSeq)
			)
				throw new Error();
		}
	} catch {
		return error(
			400,
			"steer_query_invalid",
			"Steer identity, snapshot or pagination fields are invalid.",
		);
	}
	try {
		return context.db.transaction((tx): TurnSteersRouteResponse => {
			if (
				!tx.sqlite
					.prepare("SELECT 1 FROM conversations WHERE conversation_id=?")
					.get(params.conversationId)
			)
				return error(
					404,
					"conversation_not_found",
					"Conversation does not exist in this Session.",
				);
			if (
				params.turnId &&
				!tx.sqlite
					.prepare("SELECT 1 FROM turns WHERE turn_id=? AND conversation_id=?")
					.get(params.turnId, params.conversationId)
			)
				return error(
					404,
					"turn_not_found",
					"The exact Turn does not belong to this Conversation.",
				);
			const latest = (
				tx.sqlite
					.prepare("SELECT COALESCE(MAX(event_seq),0) AS seq FROM events")
					.get() as { seq: number }
			).seq;
			const snapshot =
				cursor?.snapshot_event_seq ?? params.snapshotEventSeq ?? latest;
			if (snapshot > latest)
				return error(
					400,
					"steer_snapshot_invalid",
					"Steer snapshot is beyond the current Event boundary.",
				);
			const rows = readConversationSteersSync(tx, params.conversationId, {
				throughEventSeq: snapshot,
			}).filter(
				(row) => !params.turnId || row.target_turn_id === params.turnId,
			);
			const offset = cursor?.offset ?? 0;
			if (offset > rows.length)
				return error(
					400,
					"steer_cursor_invalid",
					"Steer cursor is outside this snapshot.",
				);
			const selected = rows.slice(offset, offset + limit);
			const executionTarget = readSteerExecutionTarget(context, tx, params);
			const historical = !executionTarget.available && executionTarget.reason === "historical_view";
			const queueSnapshot = historical ? undefined : readCommandQueueStateSync(
				tx, `conversation:${params.conversationId}`,
			).snapshot_event_seq;
			const hasMore = offset + selected.length < rows.length;
			return {
				http_status: 200,
				body: {
					status: "ok",
					kind: "turn_steers",
					session_id: context.sessionId,
					conversation_id: params.conversationId,
					...(params.turnId ? { turn_id: params.turnId } : {}),
					snapshot_event_seq: snapshot,
					total_count: rows.length,
					visible_count: rows.filter((row) => row.status !== "cancelled").length,
					execution_target: executionTarget,
					items: selected.map(
						({ command, text: ignoredText, parts, ...summary }) => ({
							...summary,
							...(queueSnapshot === undefined ? {} : {
								capabilities: readQueueCapabilities(context, params.conversationId, queueSnapshot, { steer_command_id: summary.steer_command_id }),
							}),
							client_command_id: command.client_command_id,
							conversation_id: params.conversationId,
							created_at: command.created_at,
							parts: conversationInputDisplayParts(context.sessionId, context.db, parts),
							images: parts.flatMap((part) =>
								part.type === "image"
									? [
											{
												source_item_id: part.source_item_id,
												part_ordinal: part.part_ordinal,
												artifact_id: part.artifact_id,
												sha256: part.sha256,
												...(part.filename ? { filename: part.filename } : {}),
												size_bytes: part.size_bytes,
											},
										]
									: [],
							),
						}),
					),
					page: {
						limit,
						has_more: hasMore,
						...(hasMore
							? {
									next_cursor: Buffer.from(
										JSON.stringify({
											conversation_id: params.conversationId,
											...(params.turnId ? { turn_id: params.turnId } : {}),
											snapshot_event_seq: snapshot,
											offset: offset + selected.length,
										}),
									).toString("base64url"),
								}
							: {}),
					},
				},
			};
		});
	} catch {
		return error(
			500,
			"steer_stored_fact_invalid",
			"Stored Steer facts could not be materialized.",
		);
	}
}

/** Capabilities are current read hints; admission independently rechecks the exact target. */
export function readSteerExecutionTarget(
	context: AppServerContext,
	tx: StorageReader,
	params: TurnSteersRouteParams,
): SteerExecutionTargetDTO {
	if (params.cursor !== undefined || params.snapshotEventSeq !== undefined)
		return { available: false, reason: "historical_view" };
	const latest = tx.sqlite
		.prepare(
			`SELECT turn_id FROM turns WHERE conversation_id=? AND started_at IS NOT NULL
			 AND status IN ('running','waiting_tool','waiting_agent','waiting_input') ORDER BY turn_ordinal DESC LIMIT 1`,
		)
		.get(params.conversationId) as { turn_id: string } | undefined;
	if (!latest) return {
		available: false,
		reason: tx.sqlite.prepare("SELECT 1 FROM turns WHERE conversation_id=? LIMIT 1").get(params.conversationId)
			? "target_unavailable" : "no_active_turn",
	};
	if (params.turnId !== undefined && params.turnId !== latest.turn_id)
		return { available: false, reason: "historical_view" };
	if (readSessionExecutionStateSync(tx).status !== "running")
		return { available: false, reason: "session_paused" };
	const target = readSteerTargetSync(tx, params.conversationId, latest.turn_id);
	if (!target) return { available: false, reason: "target_unavailable" };
	if (
		context.supportsTurnSteer?.({
			conversationId: params.conversationId,
			turnId: latest.turn_id,
		}) !== true
	)
		return { available: false, reason: "runtime_unsupported" };
	return {
		available: true,
		kind: target.kind,
		conversation_id: params.conversationId,
		expected_turn_id: latest.turn_id,
		...(target.node_run_id ? { expected_node_run_id: target.node_run_id } : {}),
	};
}
