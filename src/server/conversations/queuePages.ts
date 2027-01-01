import { readQueueCapabilities } from "./queueCapabilityPages";
import { Buffer } from "node:buffer";
import { readConversationReopenStateSync, type StorageReader } from "../../storage";
import { z } from "zod";
import type { ModelInputContentPart, StoredConversationInput } from "../../core";
import { readCommandDetailFactsSync } from "../../storage";
import { isRuntimeNoticeCommand, readCommandByIdSync } from "../../storage";
import {
	readCommandQueueStateSync,
	readEffectiveConversationInputCommandIdSync,
	readQueueScopeOwnerSync,
} from "../../storage";
import { readAcceptedInputContentSync, readQueueEditSourceSync } from "../../storage";
import type { StorageTransaction } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readQueueExecutionTargetDTO } from "./interruptPages";
import { readSteerExecutionTarget } from "./steerPages";
import { conversationInputDisplayParts } from "./conversationInputDtos";
import type {
	QueueEditDTO,
	QueueEditRouteParams,
	QueueEditRouteResponse,
	QueuePageRouteParams,
	QueuePageRouteResponse,
	QueueRouteErrorDTO,
	QueueRowDTO,
} from "./queueRouteContracts";
import { artifactContentPath } from "../readModel/contentUrls";

const PAGE_LIMIT = 30;
const MAX_PAGE_LIMIT = 100;
const PREVIEW_CHARS = 2_000;
const cursorSchema = z
	.object({
		version: z.literal(1),
		queue_scope: z.string(),
		snapshot_event_seq: z
			.number()
			.int()
			.nonnegative()
			.max(Number.MAX_SAFE_INTEGER),
		offset: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	})
	.strict();

export function validQueueIdentity(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value)
	);
}
export function validQueueScope(value: unknown): value is string {
	return (
		value === "session:flow" ||
		(typeof value === "string" &&
			value.startsWith("conversation:") &&
			validQueueIdentity(value.slice("conversation:".length)))
	);
}
export function queueRouteError(
	sessionId: string,
	status: QueueRouteErrorDTO["status"],
	code: string,
	message: string,
): QueueRouteErrorDTO {
	return { status, session_id: sessionId, error: { code, message } };
}

export function getQueuePageRoute(
	context: AppServerContext,
	params: QueuePageRouteParams,
): QueuePageRouteResponse {
	if (params.sessionId !== context.sessionId)
		return {
			http_status: 404,
			body: queueRouteError(
				params.sessionId,
				"not_found",
				"session_not_found",
				"Session is not hosted by this context.",
			),
		};
	const limit = params.limit ?? PAGE_LIMIT;
	let cursor: z.infer<typeof cursorSchema> | undefined;
	try {
		if (
			!validQueueScope(params.queueScope) ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > MAX_PAGE_LIMIT
		)
			throw new Error();
		if (params.cursor !== undefined) {
			if (!/^[A-Za-z0-9_-]{1,1024}$/.test(params.cursor)) throw new Error();
			const decoded = Buffer.from(params.cursor, "base64url");
			if (decoded.toString("base64url") !== params.cursor) throw new Error();
			cursor = cursorSchema.parse(JSON.parse(decoded.toString("utf8")));
			if (cursor.queue_scope !== params.queueScope) throw new Error();
		}
	} catch {
		return {
			http_status: 400,
			body: queueRouteError(
				context.sessionId,
				"invalid_request",
				"queue_query_invalid",
				"Queue scope, limit or cursor is malformed.",
			),
		};
	}
	try {
		return context.db.transaction((tx): QueuePageRouteResponse => {
			if (!readQueueScopeOwnerSync(tx, params.queueScope))
				return {
					http_status: 404,
					body: queueRouteError(
						context.sessionId,
						"not_found",
						"queue_scope_not_found",
						"Queue scope has no current manageable owner.",
					),
				};
			const state = readCommandQueueStateSync(tx, params.queueScope);
			const reopen = params.queueScope.startsWith("conversation:")
				? readConversationReopenStateSync(tx, params.queueScope.slice("conversation:".length)) : undefined;
			// Rows retain the stored FIFO. The reported candidate skips notices that cannot start in this room;
			// Queue Hold suppresses only the automatic head, not the display candidate.
			const head = params.queueScope.startsWith("conversation:")
				? readEffectiveConversationInputCommandIdSync(tx, params.queueScope) : state.head_command_id;
			if (cursor && cursor.snapshot_event_seq !== state.snapshot_event_seq)
				return staleSnapshot(context.sessionId);
			const offset = cursor?.offset ?? 0;
			if (offset > state.pending_count)
				return {
					http_status: 400,
					body: queueRouteError(
						context.sessionId,
						"invalid_request",
						"queue_cursor_invalid",
						"Queue cursor is outside this snapshot.",
					),
				};
			const items = state.ordered_command_ids
				.slice(offset, offset + limit)
				.map((id, index) => queueRow(context, tx, id, offset + index + 1));
			const conversationId = params.queueScope.startsWith("conversation:") ? params.queueScope.slice("conversation:".length) : undefined;
			if (conversationId) for (const row of items) {
				const at = state.ordered_command_ids.indexOf(row.command_id);
				const selection = { target_command_id: row.command_id, ...(row.kind === "input" ? { expected_input_item_id: row.input_item_id } : {}) };
				row.move_up_before = state.ordered_command_ids[at - 1];
				row.move_down_after = state.ordered_command_ids[at + 1];
				row.capabilities = readQueueCapabilities(context, conversationId, state.snapshot_event_seq, selection);
				row.move_up = readQueueCapabilities(context, conversationId, state.snapshot_event_seq, { ...selection, before_command_id: state.ordered_command_ids[at - 1] ?? "" }).actions.move;
				// Admission checks the neighbor identity for either direction; retain that exact neighbor for the command.
				row.move_down = readQueueCapabilities(context, conversationId, state.snapshot_event_seq, { ...selection, before_command_id: state.ordered_command_ids[at + 1] ?? "" }).actions.move;
			}
			const nextOffset = offset + items.length;
			const hasMore = nextOffset < state.pending_count;
			return {
				http_status: 200,
				body: {
					status: "ok",
					kind: "queue",
					session_id: context.sessionId,
					queue_scope: state.queue_scope,
					...(conversationId ? { capabilities: readQueueCapabilities(context, conversationId, state.snapshot_event_seq) } : {}),
					snapshot_event_seq: state.snapshot_event_seq,
					held: state.held,
					hold: state.hold,
					...(reopen ? { pending_ordinary_count: reopen.pending_ordinary_count } : {}),
					can_release: reopen?.can_release ?? state.held,
					pending_count: state.pending_count,
					execution_target: readQueueExecutionTargetDTO(context, tx, params.queueScope),
					guide_target: params.queueScope.startsWith("conversation:")
						? readSteerExecutionTarget(context, tx, {
							sessionId: params.sessionId,
							conversationId: params.queueScope.slice("conversation:".length),
						})
						: { available: false, reason: "target_unavailable" },
					...(head
						? { head_command_id: head }
						: {}),
					...(head && !state.held
						? { automatic_head_command_id: head }
						: {}),
					items,
					page: {
						limit,
						has_more: hasMore,
						...(hasMore
							? {
									next_cursor: Buffer.from(
										JSON.stringify({
											version: 1,
											queue_scope: state.queue_scope,
											snapshot_event_seq: state.snapshot_event_seq,
											offset: nextOffset,
										}),
									).toString("base64url"),
								}
							: {}),
					},
				},
			};
		});
	} catch {
		return storedFactError(context.sessionId);
	}
}

export function getQueueEditRoute(
	context: AppServerContext,
	params: QueueEditRouteParams,
): QueueEditRouteResponse {
	if (params.sessionId !== context.sessionId)
		return {
			http_status: 404,
			body: queueRouteError(
				params.sessionId,
				"not_found",
				"session_not_found",
				"Session is not hosted by this context.",
			),
		};
	if (
		!validQueueScope(params.queueScope) ||
		!validQueueIdentity(params.commandId) ||
		!Number.isSafeInteger(params.expectedSnapshotEventSeq) ||
		params.expectedSnapshotEventSeq < 0
	)
		return {
			http_status: 400,
			body: queueRouteError(
				context.sessionId,
				"invalid_request",
				"queue_edit_query_invalid",
				"Exact Queue scope, Command and snapshot are required.",
			),
		};
	try {
		return context.db.transaction((tx): QueueEditRouteResponse => {
			const owner = readQueueScopeOwnerSync(tx, params.queueScope);
			if (!owner)
				return {
					http_status: 404,
					body: queueRouteError(
						context.sessionId,
						"not_found",
						"queue_scope_not_found",
						"Queue scope has no current manageable owner.",
					),
				};
			const state = readCommandQueueStateSync(tx, params.queueScope);
			if (state.snapshot_event_seq !== params.expectedSnapshotEventSeq)
				return staleSnapshot(context.sessionId);
			if (owner.kind === "graph")
				return {
					http_status: 400,
					body: queueRouteError(
						context.sessionId,
						"invalid_request",
						"queue_edit_unsupported",
						"FlowRun queue items do not have editable input.",
					),
				};
			const position = state.ordered_command_ids.indexOf(params.commandId) + 1;
			const source =
				position > 0 ? readQueueEditSourceSync(tx, params.commandId) : null;
			if (!source || source.command.queue_scope !== params.queueScope)
				return {
					http_status: 409,
					body: queueRouteError(
						context.sessionId,
						"invalid_request",
						"queue_item_not_editable",
						"Command is no longer a queued input in this Queue.",
					),
				};
			const body: QueueEditDTO = {
				status: "ok",
				kind: "queue_edit",
				session_id: context.sessionId,
				queue_scope: params.queueScope,
				snapshot_event_seq: state.snapshot_event_seq,
				command_id: source.command.command_id,
				input_item_id: source.input_item_id,
				queue_seq: source.command.queue_seq,
				effective_position: position,
				input_content: {
					parts: source.parts.map((part) =>
						part.type === "text"
							? { type: "text", text: part.text }
							: part.type === "file"
								? { type: "retained_file", artifact_id: part.artifact_id, source_item_id: part.source_item_id, part_ordinal: part.part_ordinal }
							: {
									type: "retained_image",
									source_item_id: part.source_item_id,
									part_ordinal: part.part_ordinal,
									artifact_id: part.artifact_id,
									detail: part.detail,
								},
					),
				},
				...(source.parts.some(part => part.type === "file") ? {
					files: source.parts.flatMap(part => part.type === "file"
						? [{ ...part, content_url: artifactContentPath(context.sessionId, part.artifact_id) }] : []),
				} : {}),
				images: source.parts.flatMap((part) =>
					part.type !== "image"
						? []
						: [
								{
									source_item_id: part.source_item_id,
									part_ordinal: part.part_ordinal,
									artifact_id: part.artifact_id,
									sha256: part.sha256,
									...(part.filename ? { filename: part.filename } : {}),
									mime: part.mime,
									size_bytes: part.size_bytes,
									width: part.width,
									height: part.height,
									detail: part.detail,
									content_url: artifactContentPath(context.sessionId, part.artifact_id),
								},
							],
				),
			};
			return { http_status: 200, body };
		});
	} catch {
		return storedFactError(context.sessionId);
	}
}

export const QUEUE_NOTICE_EDIT_UNAVAILABLE = "This is a runtime notice. It can be cancelled but not edited.";

/** A person's own queued input can be edited; a runtime notice cannot (an edit would turn it into a message from a person). */
function queueEditability(tx: StorageReader, commandId: string): { can_edit: boolean; edit_unavailable_reason?: string } {
	const command = readCommandByIdSync(tx, commandId);
	if (command && isRuntimeNoticeCommand(tx, command)) return { can_edit: false, edit_unavailable_reason: QUEUE_NOTICE_EDIT_UNAVAILABLE };
	return { can_edit: true };
}

function queueRow(
	context: AppServerContext,
	tx: StorageReader,
	id: string,
	position: number,
): QueueRowDTO {
	const facts = readCommandDetailFactsSync(tx, id);
	if (facts?.status !== "queued") throw new Error("Queue Command fact missing");
	const base = {
		command_id: id,
		client_command_id: readCommandByIdSync(tx,id)?.client_command_id,
		queue_seq: facts.queue_seq,
		effective_position: position,
		created_at: facts.created_at,
		updated_at: facts.updated_at,
	};
	if (facts.command_type === "graph.run" && facts.target.kind === "graph")
		return {
			...base,
			kind: "graph_run",
			command_type: "graph.run",
			can_edit: false,
			graph_id: facts.target.graph_id,
			...(facts.target.graph_snapshot_id
				? { graph_snapshot_id: facts.target.graph_snapshot_id }
				: {}),
		};
	const source = readQueueEditSourceSync(tx, id);
	if (
		!source ||
		(facts.command_type !== "captain.send_message" &&
			facts.command_type !== "ainode.send_message" && facts.command_type !== "steer.retarget_as_queue") ||
		(facts.target.kind !== "conversation_send" && facts.target.kind !== "turn_steer")
	)
		throw new Error("Queue input fact missing");
	let remaining = PREVIEW_CHARS;
	let truncated = false;
	// Display the accepted snapshot; model-facing parts intentionally flatten reports.
	const content = readAcceptedInputContentSync(tx, source.input_item_id);
	const parts: (ModelInputContentPart | StoredConversationInput["parts"][number])[] = (content?.stored_parts ?? source.parts).map((part) => {
		if (part.type !== "text") return part;
		const text = part.text.slice(0, remaining);
		remaining -= text.length;
		truncated ||= text.length < part.text.length;
		return { type: "text", text };
	});
	return {
		...base,
		kind: "input",
		command_type: facts.command_type,
 ...(facts.steer ? {origin_steer_command_id:facts.steer.steer_command_id} : {}),
		...queueEditability(tx, id),
		conversation_id: facts.target.conversation_id,
		input_item_id: source.input_item_id,
		preview_parts: conversationInputDisplayParts(context.sessionId, context.db, parts),
		preview_truncated: truncated,
	};
}
function staleSnapshot(sessionId: string) {
	return {
		http_status: 409 as const,
		body: queueRouteError(
			sessionId,
			"stale_snapshot",
			"queue_snapshot_stale",
			"Queue changed; reload it before continuing.",
		),
	};
}
function storedFactError(sessionId: string) {
	return {
		http_status: 500 as const,
		body: queueRouteError(
			sessionId,
			"stored_fact_error",
			"queue_stored_fact_invalid",
			"Stored Queue facts could not be materialized.",
		),
	};
}
