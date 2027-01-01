import { z } from "zod";
import {
	CONVERSATION_INPUT_LIMITS,
	parseTransportConversationInput,
	type InputImageDetail,
	type TextInputPart,
	type TransportImageInputPart,
	type TransportFileInputPart,
} from "./conversationInput";

export const QUEUE_MANAGEMENT_COMMAND_TYPES = [
	"queue.item.cancel",
	"queue.clear",
	"queue.item.edit",
	"queue.item.move",
	"queue.hold",
	"queue.release",
] as const;
export type QueueManagementCommandType =
	(typeof QUEUE_MANAGEMENT_COMMAND_TYPES)[number];
type QueueEffectBase = {
	queue_scope: string;
	expected_snapshot_event_seq: number;
};
export type QueueManagementEffect = QueueEffectBase &
	(
		| { event_type: "queue.item.cancelled"; target_command_id: string }
		| { event_type: "queue.cleared"; cancelled_command_ids: string[] }
		| {
				event_type: "queue.item.edited";
				old_command_id: string;
				replacement_command_id: string;
				effective_position: number;
		  }
		| {
				event_type: "queue.item.moved";
				target_command_id: string;
				before_command_id: string;
				after_command_id?: never;
		  }
		| {
				event_type: "queue.item.moved";
				target_command_id: string;
				after_command_id: string;
				before_command_id?: never;
		  }
		| { event_type: "queue.held"; hold_reason?: { kind: "reopen"; epoch_id: string } }
		| { event_type: "queue.released" }
	);
export type RetainedQueueImagePart = {
	type: "retained_image";
	source_item_id: string;
	part_ordinal: number;
	artifact_id: string;
	detail?: InputImageDetail;
};
export type RetainedFileInputPart = Omit<RetainedQueueImagePart, "type" | "detail"> & { type: "retained_file" };
export type QueueEditContentPart =
	| TextInputPart
	| TransportImageInputPart
	| RetainedQueueImagePart
	| RetainedFileInputPart
	| TransportFileInputPart;
export type QueueEditContent = { parts: QueueEditContentPart[] };
type QueueManagementBase = {
	client_command_id: string;
	queue_scope: string;
	expected_snapshot_event_seq: number;
	now?: string;
};
export type QueueManagementRequest = QueueManagementBase &
	(
		| { command_type: "queue.item.cancel"; target_command_id: string }
		| { command_type: "queue.clear" | "queue.hold" | "queue.release" }
		| {
				command_type: "queue.item.edit";
				target_command_id: string;
				input_content: QueueEditContent;
		  }
		| {
				command_type: "queue.item.move";
				target_command_id: string;
				before_command_id: string;
				after_command_id?: never;
		  }
		| {
				command_type: "queue.item.move";
				target_command_id: string;
				after_command_id: string;
				before_command_id?: never;
		  }
	);

const id = z.string().min(1).max(4096);
const retained = z
	.object({
		type: z.literal("retained_image"),
		source_item_id: id,
		part_ordinal: z
			.number()
			.int()
			.min(0)
			.max(CONVERSATION_INPUT_LIMITS.maxParts - 1),
		artifact_id: id,
		detail: z.enum(["auto", "low", "high"]).optional(),
	})
	.strict();
const retainedFile = retained.omit({ detail: true }).extend({ type: z.literal("retained_file") });
const base = z.object({
	client_command_id: id,
	queue_scope: id,
	expected_snapshot_event_seq: z
		.number()
		.int()
		.min(0)
		.max(Number.MAX_SAFE_INTEGER),
	now: z.string().datetime({ offset: true }).optional(),
});
const effectBase = z.object({
	queue_scope: id,
	expected_snapshot_event_seq: z
		.number()
		.int()
		.min(0)
		.max(Number.MAX_SAFE_INTEGER),
});
export const queueManagementEffectSchema = z.union([
	effectBase
		.extend({
			event_type: z.literal("queue.item.cancelled"),
			target_command_id: id,
		})
		.strict(),
	effectBase
		.extend({
			event_type: z.literal("queue.cleared"),
			cancelled_command_ids: z.array(id),
		})
		.strict(),
	effectBase
		.extend({
			event_type: z.literal("queue.item.edited"),
			old_command_id: id,
			replacement_command_id: id,
			effective_position: z.number().int().positive(),
		})
		.strict(),
	effectBase
		.extend({
			event_type: z.literal("queue.item.moved"),
			target_command_id: id,
			before_command_id: id,
		})
		.strict(),
	effectBase
		.extend({
			event_type: z.literal("queue.item.moved"),
			target_command_id: id,
			after_command_id: id,
		})
		.strict(),
	effectBase
		.extend({ event_type: z.literal("queue.held"), hold_reason: z.object({ kind: z.literal("reopen"), epoch_id: id }).strict().optional() })
		.strict(),
	effectBase.extend({ event_type: z.literal("queue.released") })
		.strict(),
]);
export function parseQueueManagementEffect(
	value: unknown,
): QueueManagementEffect {
	return queueManagementEffectSchema.parse(value);
}
const requestSchema = z.union([
	base
		.extend({
			command_type: z.literal("queue.item.cancel"),
			target_command_id: id,
		})
		.strict(),
	base
		.extend({
			command_type: z.enum(["queue.clear", "queue.hold", "queue.release"]),
		})
		.strict(),
	base
		.extend({
			command_type: z.literal("queue.item.edit"),
			target_command_id: id,
			input_content: z.unknown(),
		})
		.strict(),
	base
		.extend({
			command_type: z.literal("queue.item.move"),
			target_command_id: id,
			before_command_id: id,
		})
		.strict(),
	base
		.extend({
			command_type: z.literal("queue.item.move"),
			target_command_id: id,
			after_command_id: id,
		})
		.strict(),
]);

export function parseQueueEditContent(value: unknown): QueueEditContent {
	const input = z
		.object({
			parts: z
				.array(z.unknown())
				.min(1)
				.max(CONVERSATION_INPUT_LIMITS.maxParts),
		})
		.strict()
		.parse(value);
	const retainedByOrdinal = new Map<number, RetainedQueueImagePart | RetainedFileInputPart>();
	const transport = parseTransportConversationInput({
		parts: Array.from(input.parts, (part, ordinal) => {
			if (part && typeof part === "object" && "type" in part && part.type === "retained_file") {
				const file = retainedFile.parse(part);
				retainedByOrdinal.set(ordinal, file);
				return { type: "file", artifact_id: file.artifact_id, upload_token: "retained" };
			}
			if (
				part &&
				typeof part === "object" &&
				"type" in part &&
				part.type === "retained_image"
			) {
				const image = retained.parse(part);
				retainedByOrdinal.set(ordinal, image);
				return {
					type: "image",
					artifact_id: image.artifact_id,
					upload_token: "retained",
					...(image.detail ? { detail: image.detail } : {}),
				};
			}
			return part;
		}),
	});
	return {
		parts: transport.parts.map(
			(part, ordinal) => {
                if (part.type === "restart_report") throw new Error("Send a report as a new user message; queue editing cannot grant report authority.");
                return retainedByOrdinal.get(ordinal) ?? part;
            },
		),
	};
}

export function parseQueueManagementRequest(
	value: unknown,
): QueueManagementRequest {
	const request = requestSchema.parse(value);
	return request.command_type === "queue.item.edit"
		? {
				...request,
				input_content: parseQueueEditContent(request.input_content),
			}
		: request;
}
