import { z } from "zod";
import type { TurnSteersDTO, TurnSteersRouteParams } from "../../server";
import { idSchema, sequenceSchema, type ConversationReadOptions, ownData, exactKeys, enc } from "./input/conversationInputTransport";
import { queueCapabilitiesSchema, steerTargetSchema, displayPartsSchema, paginationSchema, readValidated, readQuery, assertContentUrls } from "./input/conversationQueueClient";

const steersSchema = z
	.object({
		status: z.literal("ok"),
		kind: z.literal("turn_steers"),
		session_id: idSchema,
		conversation_id: idSchema,
		turn_id: idSchema.optional(),
		snapshot_event_seq: sequenceSchema,
		total_count: sequenceSchema,
		visible_count: sequenceSchema.optional(),
		execution_target: steerTargetSchema.optional(),
		items: z
			.array(
				z
					.object({
					capabilities: queueCapabilitiesSchema.optional(),
						steer_command_id: idSchema,
					source_queue_command_id: idSchema.optional(),
						input_item_id: idSchema,
						target_turn_id: idSchema,
						status: z.enum([
							"pending",
							"applied",
							"cancelled",
							"needs_retarget",
							"retargeted",
						]),
						accepted_event_seq: sequenceSchema,
						application: z
							.object({
								event_seq: sequenceSchema,
								model_call_id: idSchema,
								model_input_ordinal: sequenceSchema,
								model_operation_status: z.enum([
									"starting",
									"running",
									"finished",
									"crashed",
								]),
								model_outcome: z
									.enum([
										"success",
										"failure",
										"denied",
										"invalid",
										"cancelled",
										"interrupted",
										"unknown",
									])
									.optional(),
							})
							.strict()
							.optional(),
						retarget_command_id: idSchema.optional(),
						client_command_id: z.string().min(1),
						conversation_id: idSchema,
						created_at: z.string(),
						parts: displayPartsSchema,
						images: z
							.array(
								z
									.object({
										filename: z.string().optional(),
										source_item_id: idSchema,
										part_ordinal: sequenceSchema.max(127),
										artifact_id: z.string().min(1),
										sha256: z.string().regex(/^[a-f0-9]{64}$/),
										size_bytes: z.number().int().positive(),
									})
									.strict(),
							)
							.max(5),
					})
					.strict(),
			)
			.max(100),
		page: paginationSchema,
	})
	.strict();
export function readTurnSteers(
	input: TurnSteersRouteParams,
	options?: ConversationReadOptions,
): Promise<TurnSteersDTO> {
	return readValidated(
		() => {
			input = ownData(input);
			exactKeys(input, [
				"sessionId",
				"conversationId",
				"turnId",
				"snapshotEventSeq",
				"limit",
				"cursor",
			]);
			idSchema.parse(input.sessionId);
			idSchema.parse(input.conversationId);
			if (input.turnId !== undefined) idSchema.parse(input.turnId);
			if (input.snapshotEventSeq !== undefined)
				sequenceSchema.parse(input.snapshotEventSeq);
			if (input.cursor !== undefined)
				z.string()
					.regex(/^[A-Za-z0-9_-]{1,2048}$/)
					.parse(input.cursor);
			z.number()
				.int()
				.min(1)
				.max(100)
				.parse(input.limit ?? 50);
			return readQuery(
				`/sessions/${enc(input.sessionId)}/conversations/${enc(input.conversationId)}/steers`,
				{
					turn_id: input.turnId,
					snapshot_event_seq: input.snapshotEventSeq,
					limit: input.limit,
					cursor: input.cursor,
				},
			);
		},
		(value) => {
			const row = steersSchema.parse(value);
			if (
				row.session_id !== input.sessionId ||
				row.conversation_id !== input.conversationId ||
				row.turn_id !== input.turnId ||
				(input.snapshotEventSeq !== undefined &&
					row.snapshot_event_seq !== input.snapshotEventSeq) ||
				row.page.limit !== (input.limit ?? 50) ||
				row.items.length > row.page.limit ||
				row.items.length > row.total_count ||
				(row.visible_count !== undefined && (row.visible_count > row.total_count || row.items.filter((item) => item.status !== "cancelled").length > row.visible_count))
			)
				throw new Error();
			if (
				row.execution_target?.available &&
				(input.cursor !== undefined ||
					input.snapshotEventSeq !== undefined ||
					row.execution_target.conversation_id !== input.conversationId ||
					(input.turnId !== undefined &&
						row.execution_target.expected_turn_id !== input.turnId))
			)
				throw new Error();
			for (const item of row.items) {
				if (
					item.conversation_id !== input.conversationId ||
					(input.turnId !== undefined &&
						item.target_turn_id !== input.turnId) ||
					item.accepted_event_seq > row.snapshot_event_seq ||
					(item.application &&
						item.application.event_seq > row.snapshot_event_seq)
				)
					throw new Error();
				assertContentUrls(input.sessionId, item.parts);
			}
			return row;
		},
		options,
	);
}
