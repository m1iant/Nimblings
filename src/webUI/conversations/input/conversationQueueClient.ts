import { z } from "zod";
import { storedRestartReportPartSchema, CONVERSATION_INPUT_LIMITS } from "../../../core";
import { parseQueueEditContent } from "../../../core";
import type { QueueEditDTO, QueueEditRouteParams, QueuePageDTO, QueuePageRouteParams } from "../../../server";
import { idSchema, sequenceSchema, queueScopeSchema, enc, type ConversationReadOptions, failure, requestJson, record, httpFailure, ownData, exactKeys } from "./conversationInputTransport";


// Read success contracts are validated below before entering the shared query cache.
const imageMime = z.enum(["image/png", "image/jpeg", "image/webp"]);
const imageDetail = z.enum(["auto", "low", "high"]);
export const displayPartsSchema = z
	.array(
		z.discriminatedUnion("type", [
 storedRestartReportPartSchema,
			z.object({
				type: z.literal("file"), artifact_id: idSchema, available: z.boolean().optional(), unavailable_reason: z.enum(["deleted", "missing"]).optional(), filename: z.string().min(1),
				content_url: z.string(), mime: z.string().min(1), size_bytes: z.number().int().nonnegative(),
			}).strict(),
			z
				.object({
					type: z.literal("text"),
					text: z.string().max(CONVERSATION_INPUT_LIMITS.maxTextBytes),
				})
				.strict(),
			z
				.object({
					type: z.literal("image"),
					available: z.boolean().optional(), unavailable_reason: z.enum(["deleted", "missing"]).optional(), size_bytes: z.number().int().positive().optional(),
					filename: z.string().optional(),
					artifact_id: z.string().min(1),
					content_url: z.string(),
					mime: imageMime,
					width: z.number().int().positive(),
					height: z.number().int().positive(),
					detail: imageDetail,
				})
				.strict(),
		]),
	)
	.max(128);
const unavailable = z
	.object({ available: z.literal(false), reason: z.string().min(1).max(128) })
	.strict();
export const queueActionDecisionSchema = z.union([z.object({ available: z.literal(true) }).strict(), unavailable]);
export const queueCapabilitiesSchema = z.object({
 queue_scope: queueScopeSchema, snapshot_event_seq: sequenceSchema,
 actions: z.object({ send: queueActionDecisionSchema, guide: queueActionDecisionSchema,
  retarget_as_queue: queueActionDecisionSchema, hold: queueActionDecisionSchema, release: queueActionDecisionSchema,
  move: queueActionDecisionSchema, edit: queueActionDecisionSchema, clear: queueActionDecisionSchema,
  run_now: queueActionDecisionSchema, interrupt: queueActionDecisionSchema }).strict(),
}).strict();
const interruptTargetSchema = z.union([
	unavailable,
	z
		.object({
			available: z.literal(true),
			kind: z.enum(["captain", "ainode"]),
			conversation_id: idSchema,
			expected_turn_id: idSchema.nullable(),
			expected_node_run_id: idSchema.optional(),
			flow_run_id: idSchema.optional(),
			graph_snapshot_id: idSchema.optional(),
			graph_node_id: idSchema.optional(),
			attempt: z.number().int().positive().optional(),
		})
		.strict(),
]);
export const steerTargetSchema = z.union([
	z
		.object({
			available: z.literal(false),
			reason: z.enum([
				"historical_view",
				"session_paused",
				"no_active_turn",
				"target_unavailable",
				"runtime_unsupported",
			]),
		})
		.strict(),
	z
		.object({
			available: z.literal(true),
			kind: z.enum(["captain", "ainode", "agent"]),
			conversation_id: idSchema,
			expected_turn_id: idSchema,
			expected_node_run_id: idSchema.optional(),
		})
		.strict(),
]);
export const paginationSchema = z
	.object({
		limit: z.number().int().min(1).max(100),
		has_more: z.boolean(),
		next_cursor: z.string().min(1).max(2048).optional(),
	})
	.strict()
	.refine((v) => v.has_more === (v.next_cursor !== undefined));
const queueRowBase = {
 capabilities: queueCapabilitiesSchema.optional(),
 move_up: queueActionDecisionSchema.optional(), move_down: queueActionDecisionSchema.optional(),
 move_up_before: idSchema.optional(), move_down_after: idSchema.optional(),
	command_id: idSchema,
	client_command_id: z.string().min(1).optional(),
	queue_seq: sequenceSchema,
	effective_position: z.number().int().positive(),
	created_at: z.string(),
	updated_at: z.string(),
};
const queuePageSchema = z
	.object({
		status: z.literal("ok"),
		kind: z.literal("queue"),
 capabilities: queueCapabilitiesSchema.optional(),
		session_id: idSchema,
		queue_scope: queueScopeSchema,
		snapshot_event_seq: sequenceSchema,
		held: z.boolean(),
		hold: z.object({ command_id: idSchema, event_seq: sequenceSchema, reason: z.union([z.object({ kind: z.literal("reopen"), epoch_id: idSchema }).strict(), z.object({ kind: z.enum(["stop", "kill"]), stop_action_id: idSchema }).strict(), z.object({ kind: z.literal("user") }).strict()]).optional() }).strict().optional(),
		pending_ordinary_count: sequenceSchema.optional(),
		can_release: z.boolean().optional(),
		pending_count: sequenceSchema,
		execution_target: interruptTargetSchema.optional(),
		guide_target: steerTargetSchema.optional(),
		head_command_id: idSchema.optional(),
		automatic_head_command_id: idSchema.optional(),
		items: z
			.array(
				z.discriminatedUnion("kind", [
					z
						.object({
							...queueRowBase,
							kind: z.literal("input"),
							command_type: z.enum([
								"captain.send_message",
								"ainode.send_message",
								"steer.retarget_as_queue",
							]),
							origin_steer_command_id: idSchema.optional(),
							conversation_id: idSchema,
							input_item_id: idSchema,
							can_edit: z.boolean(),
							edit_unavailable_reason: z.string().min(1).max(500).optional(),
							preview_parts: displayPartsSchema,
							preview_truncated: z.boolean(),
						})
						.strict(),
					z
						.object({
							...queueRowBase,
							kind: z.literal("graph_run"),
							command_type: z.literal("graph.run"),
							graph_id: idSchema,
							graph_snapshot_id: idSchema.optional(),
							can_edit: z.literal(false),
						})
						.strict(),
				]),
			)
			.max(100),
		page: paginationSchema,
	})
	.strict();
const editImageSchema = z
	.object({
		filename: z.string().optional(),
		source_item_id: idSchema,
		part_ordinal: sequenceSchema.max(127),
		artifact_id: z.string().min(1),
		sha256: z.string().regex(/^[a-f0-9]{64}$/),
		mime: imageMime,
		size_bytes: z.number().int().positive(),
		width: z.number().int().positive(),
		height: z.number().int().positive(),
		detail: imageDetail,
		content_url: z.string(),
	})
	.strict();
const queueEditSchema = z
	.object({
		status: z.literal("ok"),
		kind: z.literal("queue_edit"),
		session_id: idSchema,
		queue_scope: queueScopeSchema,
		snapshot_event_seq: sequenceSchema,
		command_id: idSchema,
		input_item_id: idSchema,
		queue_seq: sequenceSchema,
		effective_position: z.number().int().positive(),
		input_content: z.unknown(),
		images: z.array(editImageSchema).max(5),
		files: z.array(editImageSchema.omit({ width: true, height: true, detail: true }).extend({
			type: z.literal("file"), filename: z.string().min(1), mime: z.string().min(1), size_bytes: z.number().int().nonnegative(),
		})).max(128).optional(),
	})
	.strict();
export function assertContentUrls(
	sessionId: string,
	parts: { type: string; artifact_id?: string; content_url?: string }[],
) {
	for (const part of parts)
		if (
			part.content_url !== undefined &&
			part.content_url !==
				`/sessions/${enc(sessionId)}/artifacts/${enc(part.artifact_id ?? "")}/content`
		)
			throw new Error();
}
export function readQuery(
	path: string,
	values: Record<string, string | number | undefined>,
): string {
	const query = new URLSearchParams();
	for (const [key, value] of Object.entries(values))
		if (value !== undefined) query.set(key, String(value));
	return query.size ? `${path}?${query}` : path;
}
export async function readValidated<T>(
	buildPath: () => string,
	validate: (value: unknown) => T,
	options?: ConversationReadOptions,
): Promise<T> {
	let path: string;
	try {
		path = buildPath();
	} catch {
		throw failure("read", "rejected", "input_invalid", "none");
	}
	const { response, body } = await requestJson(
		path,
		"read",
		{ method: "GET" },
		options,
	);
	if (!response.ok || record(body).status !== "ok")
		throw httpFailure("read", response.status, body);
	try {
		return validate(body);
	} catch {
		throw failure(
			"read",
			"invalid_response",
			"invalid_response",
			"retry_read",
			{ httpStatus: response.status },
		);
	}
}
export function readQueuePage(
	input: QueuePageRouteParams,
	options?: ConversationReadOptions,
): Promise<QueuePageDTO> {
	return readValidated(
		() => {
			input = ownData(input);
			exactKeys(input, ["sessionId", "queueScope", "limit", "cursor"]);
			idSchema.parse(input.sessionId);
			queueScopeSchema.parse(input.queueScope);
			z.number()
				.int()
				.min(1)
				.max(100)
				.parse(input.limit ?? 30);
			if (input.cursor !== undefined)
				z.string()
					.regex(/^[A-Za-z0-9_-]{1,1024}$/)
					.parse(input.cursor);
			return readQuery(`/sessions/${enc(input.sessionId)}/queue`, {
				queue_scope: input.queueScope,
				limit: input.limit,
				cursor: input.cursor,
			});
		},
		(value) => {
			const row = queuePageSchema.parse(value);
			if (
				row.session_id !== input.sessionId ||
				row.queue_scope !== input.queueScope ||
				row.page.limit !== (input.limit ?? 30) ||
				row.items.length > row.page.limit ||
				row.items.length > row.pending_count
			)
				throw new Error();
			if (input.queueScope.startsWith("conversation:")) {
				const conversationId = input.queueScope.slice(13);
				if (
					row.items.some(
						(item) =>
							item.kind !== "input" || item.conversation_id !== conversationId,
					) ||
					(row.execution_target?.available &&
						row.execution_target.conversation_id !== conversationId) ||
					(row.guide_target?.available &&
						row.guide_target.conversation_id !== conversationId)
				)
					throw new Error();
			} else if (row.items.some((item) => item.kind !== "graph_run"))
				throw new Error();
			for (const item of row.items)
				if (item.kind === "input")
					assertContentUrls(input.sessionId, item.preview_parts);
			return row;
		},
		options,
	);
}
export function readQueueEdit(
	input: QueueEditRouteParams,
	options?: ConversationReadOptions,
): Promise<QueueEditDTO> {
	return readValidated(
		() => {
			input = ownData(input);
			exactKeys(input, [
				"sessionId",
				"queueScope",
				"commandId",
				"expectedSnapshotEventSeq",
			]);
			idSchema.parse(input.sessionId);
			idSchema.parse(input.commandId);
			queueScopeSchema.parse(input.queueScope);
			sequenceSchema.parse(input.expectedSnapshotEventSeq);
			return readQuery(
				`/sessions/${enc(input.sessionId)}/queue/items/${enc(input.commandId)}/edit`,
				{
					queue_scope: input.queueScope,
					expected_snapshot_event_seq: input.expectedSnapshotEventSeq,
				},
			);
		},
		(value) => {
			const row = queueEditSchema.parse(value);
			if (
				row.session_id !== input.sessionId ||
				row.queue_scope !== input.queueScope ||
				row.command_id !== input.commandId ||
				row.snapshot_event_seq !== input.expectedSnapshotEventSeq
			)
				throw new Error();
			const inputContent = parseQueueEditContent(row.input_content);
			for (const image of row.images)
				assertContentUrls(input.sessionId, [{ ...image, type: "image" }]);
			const files = row.files ?? [];
			assertContentUrls(input.sessionId, files);
			const retainedFiles = inputContent.parts.filter(p => p.type === "retained_file");
			if (files.length !== retainedFiles.length || retainedFiles.some(p => !files.some(f =>
				f.source_item_id === p.source_item_id && f.part_ordinal === p.part_ordinal && f.artifact_id === p.artifact_id)))
				throw new Error();
			const retained = inputContent.parts.filter(
				(p) => p.type === "retained_image",
			);
			if (
				inputContent.parts.some((p) => p.type === "image" || p.type === "file") ||
				retained.length !== row.images.length ||
				retained.some(
					(p) =>
						!row.images.some(
							(image) =>
								image.source_item_id === p.source_item_id &&
								image.part_ordinal === p.part_ordinal &&
								image.artifact_id === p.artifact_id,
						),
				)
			)
				throw new Error();
			return { ...row, input_content: inputContent };
		},
		options,
	);
}
