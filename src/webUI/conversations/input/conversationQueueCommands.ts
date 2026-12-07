import { parseQueueRunNowRequest, type QueueRunNowRequest } from "../../../core";
import { parseQueueGuideRequest, type QueueGuideRequest } from "../../../core";
import { type ConversationCommandContext, type PreparedConversationCommand, prepare, exactKeys, idSchema, sessionPath, enc, type CommandBody, queueScopeSchema } from "./conversationInputTransport";

export function prepareSteerAction(
	context: ConversationCommandContext,
	request: {
		conversationId: string;
		steerCommandId: string;
		action: "cancel" | "retarget";
	},
): PreparedConversationCommand {
	return prepare(context, request, "steer_action", (ctx, value) => {
		exactKeys(value, ["conversationId", "steerCommandId", "action"]);
		idSchema.parse(value.conversationId);
		idSchema.parse(value.steerCommandId);
		if (value.action !== "cancel" && value.action !== "retarget")
			throw new Error();
		return {
			path: `${sessionPath(ctx)}/conversations/${enc(value.conversationId)}/steers/${enc(value.steerCommandId)}/${value.action}`,
			payload: {},
			conversationId: value.conversationId,
			commandId: value.steerCommandId,
		};
	});
}
export function prepareQueueRunNow(
	context: ConversationCommandContext,
	request: CommandBody<QueueRunNowRequest>,
): PreparedConversationCommand {
	return prepare(context, request, "run_now", (ctx, value) => {
		exactKeys(value, [
			"queue_scope",
			"target_command_id",
			"expected_snapshot_event_seq",
			"expected_turn_id",
			"expected_node_run_id",
		]);
		const row = parseQueueRunNowRequest({
			...value,
			client_command_id: ctx.clientCommandId,
		});
		queueScopeSchema.parse(row.queue_scope);
		idSchema.parse(row.target_command_id);
		if (row.expected_turn_id !== null) idSchema.parse(row.expected_turn_id);
		if (row.expected_node_run_id) idSchema.parse(row.expected_node_run_id);
		const { client_command_id: ignoredId, now: ignoredNow, ...payload } = row;
		return {
			path: `${sessionPath(ctx)}/queue/run-now`,
			payload,
			queueScope: row.queue_scope,
			commandId: row.target_command_id,
		};
	});
}
export function prepareQueueGuide(
	context: ConversationCommandContext,
	request: CommandBody<QueueGuideRequest>,
): PreparedConversationCommand {
	return prepare(context, request, "steer", (ctx, value) => {
		exactKeys(value, [
			"queue_scope",
			"target_command_id",
			"expected_input_item_id",
			"expected_snapshot_event_seq",
			"expected_turn_id",
		]);
		const row = parseQueueGuideRequest({
			...value,
			client_command_id: ctx.clientCommandId,
		});
		queueScopeSchema.parse(row.queue_scope);
		idSchema.parse(row.target_command_id);
		idSchema.parse(row.expected_input_item_id);
		idSchema.parse(row.expected_turn_id);
		const { client_command_id: ignoredId, now: ignoredNow, ...payload } = row;
		return {
			path: `${sessionPath(ctx)}/queue/guide`,
			payload,
			queueScope: row.queue_scope,
			conversationId: row.queue_scope.slice("conversation:".length),
			commandId: row.target_command_id,
		};
	});
}
