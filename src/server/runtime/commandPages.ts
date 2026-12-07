import {
	idSchema,
	materializeUserVisibleRuntimeText,
	type RuntimeRef,
} from "../../core";
import {
	AcceptedMessageCommandFactError,
	type CommandDetailFacts,
	readCommandDetailFactsSync,
} from "../../storage";
import type {
	CommandDetailDTO,
	CommandDetailReadDTO,
	CommandDetailRouteParams,
	CommandDetailRouteResponse,
} from "./commandRouteContracts";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readRouteHttpStatus } from "../readModel/readRouteResponse";
import { detailViewBoundary, isValidSnapshotEventSeq } from "../readModel/detailViewBoundary";
import { interruptSummaryDTO } from "../conversations/interruptPages";

export function readCommandDetail(
	context: AppServerContext,
	commandId: string,
	input: { snapshotEventSeq?: number } = {},
): CommandDetailReadDTO {
	const viewBoundary = detailViewBoundary(input.snapshotEventSeq);
	try {
		const facts = context.db.transaction((tx) =>
			readCommandDetailFactsSync(tx, commandId, viewBoundary),
		);
		if (!facts) {
			return {
				status: "not_found",
				session_id: context.sessionId,
				command_id: commandId,
			};
		}
		return commandDetailDTO(context, facts);
	} catch (error) {
		if (!(error instanceof AcceptedMessageCommandFactError)) throw error;
		return {
			status: "stored_fact_error",
			session_id: context.sessionId,
			command_id: commandId,
			error: {
				code: "command_stored_fact_invalid",
				message: "Stored Command facts could not be materialized.",
			},
		};
	}
}

export function commandDetailDTO(
	context: Pick<AppServerContext, "sessionId">,
	facts: CommandDetailFacts,
): CommandDetailDTO {
	const targetRef = commandRef(
		context,
		facts.command_id,
		facts.view_boundary,
	);
	return {
			status: "ok",
			kind: "command",
			session_id: context.sessionId,
			command_id: facts.command_id,
			command_type: facts.command_type,
			command_status: facts.status,
			queue: {
				scope: facts.queue_scope,
				sequence: facts.queue_seq,
				...(facts.queue_position !== undefined
					? { position: facts.queue_position }
					: {}),
			},
			target: facts.target,
			...(facts.effect ? { effect: facts.effect } : {}),
			...(facts.management ? { management: facts.management } : {}),
 ...(facts.steer ? {steer:facts.steer} : {}),
			...(facts.interrupt ? { interrupt: interruptSummaryDTO(facts.interrupt) } : {}),
			...(facts.failure_code
				? { failure_code: publicFailureCode(facts.failure_code) }
				: {}),
			created_at: facts.created_at,
			updated_at: facts.updated_at,
			...(facts.terminal_at ? { terminal_at: facts.terminal_at } : {}),
			creation_event_seq: facts.creation_event_seq,
			last_event_seq: facts.last_event_seq,
			view_boundary: facts.view_boundary,
			target_ref: targetRef,
		related_refs: commandRelatedRefs(
			context,
			facts.target,
			facts.effect,
			facts.view_boundary,
			facts.management,
			facts.steer,
			facts.interrupt ? interruptSummaryDTO(facts.interrupt) : undefined,
		),
		};
}

export function getCommandDetailRoute(
	context: AppServerContext,
	params: CommandDetailRouteParams,
): CommandDetailRouteResponse {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				command_id: params.commandId,
			},
		};
	}
	if (
		params.commandId.length > 256 ||
		!idSchema.safeParse(params.commandId).success ||
		!isValidSnapshotEventSeq(params.snapshotEventSeq)
	) {
		return {
			http_status: 400,
			body: {
				status: "invalid_request",
				session_id: context.sessionId,
				command_id: params.commandId,
				error: {
					code: "command_identity_invalid",
					message: "Command id or Event boundary is malformed.",
				},
			},
		};
	}
	const body = readCommandDetail(context, params.commandId, {
		snapshotEventSeq: params.snapshotEventSeq,
	});
	return {
		http_status: readRouteHttpStatus(body.status),
		body,
	} as CommandDetailRouteResponse;
}

function commandRef(
	context: Pick<AppServerContext, "sessionId">,
	commandId: string,
	viewBoundary: CommandDetailFacts["view_boundary"],
): RuntimeRef {
	return {
		kind: "command",
		session_id: context.sessionId,
		command_id: commandId,
		...(viewBoundary.kind === "event_snapshot"
			? { snapshot_event_seq: viewBoundary.event_seq }
			: {}),
	};
}

function commandRelatedRefs(
	context: Pick<AppServerContext, "sessionId">,
	target: CommandDetailDTO["target"],
	effect: CommandDetailDTO["effect"],
	viewBoundary: CommandDetailFacts["view_boundary"],
	management?: CommandDetailDTO["management"],
	steer?: CommandDetailDTO["steer"],
	interrupt?: CommandDetailDTO["interrupt"],
): RuntimeRef[] {
	const refs: RuntimeRef[] = [];
	if (target.kind === "queue_management") {
		refs.push(target.queue_scope.startsWith("conversation:") ? { kind: "conversation", session_id: context.sessionId, conversation_id: target.queue_scope.slice("conversation:".length) } : { kind: "session", session_id: context.sessionId });
		const effect = management?.effect;
		const ids = effect?.event_type === "queue.item.edited" ? [effect.old_command_id, effect.replacement_command_id] : effect && "target_command_id" in effect ? [effect.target_command_id] : [];
		for (const id of ids) refs.push(commandRef(context, id, viewBoundary));
	} else if (target.kind === "turn_steer") {
 refs.push({kind:"conversation_turn",session_id:context.sessionId,conversation_id:target.conversation_id,turn_id:target.turn_id});
 if(target.input_item_id)refs.push({kind:"message",session_id:context.sessionId,conversation_id:target.conversation_id,message_id:target.input_item_id,...(viewBoundary.kind === "event_snapshot" ? {snapshot_event_seq:viewBoundary.event_seq} : {})});
 } else if (target.kind === "conversation_send") {
		refs.push({
			kind: "message",
			session_id: context.sessionId,
			message_id: target.input_item_id,
			conversation_id: target.conversation_id,
			...(viewBoundary.kind === "event_snapshot"
				? { snapshot_event_seq: viewBoundary.event_seq }
				: {}),
		});
		refs.push({
			kind: "conversation",
			session_id: context.sessionId,
			conversation_id: target.conversation_id,
		});
	} else if (target.kind === "graph") {
		refs.push({
			kind: "graph",
			session_id: context.sessionId,
			graph_id: target.graph_id,
		});
	} else if (target.kind === "input_request") {
		refs.push({
			kind: "input_request",
			session_id: context.sessionId,
			input_request_id: target.input_request_id,
		});
	} else if (target.kind === "turn") {
		refs.push({
			kind: "conversation_turn",
			session_id: context.sessionId,
			conversation_id: target.conversation_id,
			turn_id: target.turn_id,
		});
	} else if (target.kind === "flow") {
		refs.push({
			kind: "flow_run",
			session_id: context.sessionId,
			flow_run_id: target.flow_run_id,
		});
	}
	if (effect?.kind === "turn" && (target.kind === "conversation_send" || target.kind === "turn_steer")) {
		refs.push({
			kind: "conversation_turn",
			session_id: context.sessionId,
			conversation_id: target.conversation_id,
			turn_id: effect.turn_id,
		});
	} else if (effect?.kind === "flow_run") {
		refs.push({
			kind: "flow_run",
			session_id: context.sessionId,
			flow_run_id: effect.flow_run_id,
		});
	}
	if (steer) {
 refs.push(commandRef(context,steer.steer_command_id,viewBoundary));
 if(steer.retarget_command_id)refs.push(commandRef(context,steer.retarget_command_id,viewBoundary));
 if(steer.application)refs.push({kind:"operation",session_id:context.sessionId,operation_id:steer.application.model_call_id,...(viewBoundary.kind === "event_snapshot" ? {snapshot_event_seq:viewBoundary.event_seq} : {})});
 }
	if (interrupt) {
		const snapshot = viewBoundary.kind === "event_snapshot" ? { snapshot_event_seq: viewBoundary.event_seq } : {};
		for (const id of new Set([interrupt.interrupt_command_id, interrupt.input_command_id, interrupt.selected_command_id].filter((id): id is string => id !== undefined)))
			refs.push(commandRef(context, id, viewBoundary));
		refs.push({ kind: "message", session_id: context.sessionId, conversation_id: interrupt.conversation_id, message_id: interrupt.input_item_id, ...snapshot });
		for (const id of [interrupt.old_turn_id, interrupt.replacement_turn_id]) {
			if (id) refs.push({ kind: "conversation_turn", session_id: context.sessionId, conversation_id: interrupt.conversation_id, turn_id: id });
		}
	}
	return refs;
}

function publicFailureCode(value: string): string {
	if (/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) return value;
	const materialized = materializeUserVisibleRuntimeText(value);
	return /^[A-Za-z0-9_.:-]{1,128}$/.test(materialized.text)
		? materialized.text
		: "command_failed";
}
