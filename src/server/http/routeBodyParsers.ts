import { captainPendingTurnChoiceSchema, type CaptainPendingTurnChoice } from "../../core";
import { RUNTIME_NOTICE_COMMAND_PREFIXES } from "../../core";
import { parseTransportConversationInput, conversationInputText, type TransportConversationInput } from "../../core";
import { admitInputRequestAnswer, isJsonSafe, type JsonValue } from "../../core";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	isStableId,
	parseCommandRouteEnvelope,
	parseCommandRouteRequestedBy,
} from "./routeBodyPrimitives";
import type {
	ConversationPauseRouteParams,
	ConversationPauseRouteReadDTO,
	FlowRunControlCommandInput,
	FlowRunControlRouteParams,
	FlowRunControlRouteReadDTO,
	FlowRunRouteReadDTO,
	GraphVersionRunRouteParams,
	GraphVersionRunRouteReadDTO,
	InputAnswerCommandInput,
	InputRequestAnswerRouteParams,
	InputRequestAnswerRouteReadDTO,
	RecoveryCommandInput,
	RecoveryRouteParams,
	RecoveryRouteReadDTO,
	RunGraphVersionCommandInput,
} from "../flowRuns/flowCommandRouteContracts";
import type {
	ConfirmGraphPreviewCommandInput,
	GraphPreviewRouteReadDTO,
	RestoreGraphPreviewCommandInput,
} from "../graphs/graphPreviewRouteContracts";
import type {
	CaptainTurnControlCommandInput,
	CaptainTurnControlRouteParams,
	CaptainUserMessageCommandInput,
	CaptainUserMessageRouteReadDTO,
} from "../captain/captainMessageRouteContracts";
import type {
	ShellProcessStopCommandInput,
	ShellProcessStopRouteParams,
	ShellProcessStopRouteReadDTO,
} from "../operations/operationRouteContracts";
import {
	invalidFlowRunControlRouteRequest,
	invalidGraphPreviewRouteRequest,
	invalidFlowRunRouteRequest,
	invalidGraphVersionRunRouteRequest,
	invalidInputRequestAnswerRouteRequest,
	invalidRecoveryRouteRequest,
	invalidCaptainUserMessageRouteRequest,
	invalidShellProcessStopRouteRequest,
} from "./routeInvalidResponses";

type ParsedGraphVersionRunRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			graphId: string;
			requestedBy: RunGraphVersionCommandInput["requestedBy"];
	  }
	| Extract<GraphVersionRunRouteReadDTO, { status: "invalid_request" }>;

type ParsedFlowRunRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			conversationId: string;
			graphId: string;
			requestedBy: RunGraphVersionCommandInput["requestedBy"];
			continueFromNodeRunId?: string;
			initialVariables?: Record<string, JsonValue>;
	  }
	| Extract<FlowRunRouteReadDTO, { status: "invalid_request" }>;

type ParsedCaptainUserMessageRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			messageText: string;
			inputContent?: TransportConversationInput;
			captainPendingTurn?: CaptainPendingTurnChoice;
			conversationId: string;
			requestedBy: CaptainUserMessageCommandInput["requestedBy"];
	  }
	| Extract<CaptainUserMessageRouteReadDTO, { status: "invalid_request" }>;

type ParsedCaptainTurnControlRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			conversationId: string;
			turnId: string;
			requestedBy: CaptainTurnControlCommandInput["requestedBy"];
	  }
	| Extract<CaptainUserMessageRouteReadDTO, { status: "invalid_request" }>;

type ParsedGraphPreviewConfirmRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			graphId: string;
			previewId: string;
			previewHash: string;
			source: ConfirmGraphPreviewCommandInput["source"];
			requestedBy: ConfirmGraphPreviewCommandInput["requestedBy"];
	  }
	| Extract<GraphPreviewRouteReadDTO, { status: "invalid_request" }>;

type ParsedGraphPreviewRestoreRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			graphId: string;
			basePreviewId: string;
			basePreviewHash: string;
			sourcePreviewId: string;
			sourcePreviewHash: string;
			requestedBy: RestoreGraphPreviewCommandInput["requestedBy"];
	  }
	| Extract<GraphPreviewRouteReadDTO, { status: "invalid_request" }>;

type ParsedFlowRunControlRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			requestedBy: FlowRunControlCommandInput["requestedBy"];
			/** Restart only: declared-variable overrides for the fresh Run. */
			initialVariables?: Record<string, JsonValue>;
	  }
	| Extract<FlowRunControlRouteReadDTO, { status: "invalid_request" }>;

type ParsedConversationPauseRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			requestedBy: FlowRunControlCommandInput["requestedBy"];
			expectedTurnId?: string;
	  }
	| Extract<ConversationPauseRouteReadDTO, { status: "invalid_request" }>;

type ParsedInputRequestAnswerRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			answer: JsonValue;
			requestedBy: InputAnswerCommandInput["requestedBy"];
	  }
	| Extract<InputRequestAnswerRouteReadDTO, { status: "invalid_request" }>;

type ParsedRecoveryRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			flowRunId: string;
			recoveryId: string;
			requestedBy: RecoveryCommandInput["requestedBy"];
			initialVariables?: Record<string, JsonValue>;
	  }
	| Extract<RecoveryRouteReadDTO, { status: "invalid_request" }>;

type ParsedShellProcessStopRouteBody =
	| {
			status: "ok";
			clientCommandId: string;
			requestedBy: ShellProcessStopCommandInput["requestedBy"];
			signal?: string;
	  }
	| Extract<ShellProcessStopRouteReadDTO, { status: "invalid_request" }>;

const routeStructuredClone = globalThis.structuredClone;

/**
 * Command ids that only the runtime writes, for the notices it queues for Captain (a finished Agent, an ended command or a reminder, a
 * Flow event or failure). A client may not use them: what Captain reads as a runtime notice must be one.
 */
const RESERVED_CLIENT_COMMAND_ID_PREFIXES = RUNTIME_NOTICE_COMMAND_PREFIXES;

/** The refusal every message route gives a client command id reserved for runtime notices (Captain, Teammate chat, AINode). */
export function reservedClientCommandIdRefusal(
	clientCommandId: string,
): { code: "reserved_client_command_id"; message: string } | undefined {
	if (!RESERVED_CLIENT_COMMAND_ID_PREFIXES.some((prefix) => clientCommandId.startsWith(prefix))) return undefined;
	return {
		code: "reserved_client_command_id",
		message: `client_command_id may not start with ${RESERVED_CLIENT_COMMAND_ID_PREFIXES.join(", ")}: the runtime uses these for its own notices.`,
	};
}

export function parseCaptainUserMessageRouteBody(
	context: Pick<AppServerContext, "sessionId">,
	body: unknown,
): ParsedCaptainUserMessageRouteBody {
	const envelope = parseCommandRouteEnvelope(body, "Captain user message");
	if (envelope.status === "invalid_request") {
		return invalidCaptainUserMessageRouteRequest(context, {
			code: envelope.code,
			message: envelope.message,
		});
	}

	const reserved = reservedClientCommandIdRefusal(envelope.clientCommandId);
	if (reserved) return invalidCaptainUserMessageRouteRequest(context, reserved);

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		"Captain user message",
	);
	if (requestedBy.status === "invalid_request") {
		return invalidCaptainUserMessageRouteRequest(context, {
			code: requestedBy.code,
			message: requestedBy.message,
		});
	}

	let inputContent: TransportConversationInput | undefined;
	let captainPendingTurn: CaptainPendingTurnChoice | undefined;
	let messageText: string;
	try {
		if (envelope.payload.captain_pending_turn !== undefined) captainPendingTurn = captainPendingTurnChoiceSchema.parse(envelope.payload.captain_pending_turn);
		if (envelope.payload.input_content !== undefined) {
			if (envelope.payload.message_text !== undefined) throw new Error("Supply either input_content or message_text, not both.");
			inputContent = parseTransportConversationInput(envelope.payload.input_content);
			messageText = conversationInputText(inputContent.parts);
		} else {
			if (typeof envelope.payload.message_text !== "string" || !envelope.payload.message_text.trim()) throw new Error("Captain message_text must be a non-empty string.");
			messageText = envelope.payload.message_text;
			parseTransportConversationInput({ parts: [{ type: "text", text: messageText }] });
		}
	} catch (error) {
		return invalidCaptainUserMessageRouteRequest(context, { code: "invalid_message_text", message: error instanceof Error ? error.message : "Invalid input content." });
	}

	if (!isStableId(envelope.payload.conversation_id)) {
		return invalidCaptainUserMessageRouteRequest(context, {
			code: "invalid_conversation_id",
			message:
				"Captain user message route payload.conversation_id requires a stable id.",
		});
	}
	if (requestedBy.requestedBy.conversationId !== envelope.payload.conversation_id) {
		return invalidCaptainUserMessageRouteRequest(context, {
			code: "captain_conversation_mismatch",
			message:
				"Captain payload and requested_by conversation_id must match exactly.",
		});
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		messageText,
		...(inputContent ? { inputContent } : {}),
		...(captainPendingTurn ? {captainPendingTurn} : {}),
		conversationId: envelope.payload.conversation_id,
		requestedBy: requestedBy.requestedBy,
	};
}

export function parseCaptainTurnControlRouteBody(
	context: AppServerContext,
	params: CaptainTurnControlRouteParams,
	body: unknown,
	action: CaptainTurnControlCommandInput["action"],
): ParsedCaptainTurnControlRouteBody {
	const label = `Captain Turn ${action}`;
	const envelope = parseCommandRouteEnvelope(body, label);
	if (envelope.status === "invalid_request") {
		return invalidCaptainUserMessageRouteRequest(context, envelope);
	}
	if (!isStableId(params.turnId)) {
		return invalidCaptainUserMessageRouteRequest(context, {
			code: "invalid_turn_id",
			message: `${label} requires a stable Turn id.`,
		});
	}
	if (!isStableId(envelope.payload.conversation_id)) {
		return invalidCaptainUserMessageRouteRequest(context, {
			code: "invalid_conversation_id",
			message: `${label} requires payload.conversation_id.`,
		});
	}
	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		label,
	);
	if (requestedBy.status === "invalid_request") {
		return invalidCaptainUserMessageRouteRequest(context, requestedBy);
	}
	if (
		requestedBy.requestedBy.conversationId !== undefined &&
		requestedBy.requestedBy.conversationId !==
			envelope.payload.conversation_id
	) {
		return invalidCaptainUserMessageRouteRequest(context, {
			code: "captain_conversation_mismatch",
			message: `${label} requested_by conversation must match the payload.`,
		});
	}
	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		conversationId: envelope.payload.conversation_id,
		turnId: params.turnId,
		requestedBy: requestedBy.requestedBy,
	};
}

export function parseGraphPreviewConfirmRouteBody(
	context: AppServerContext,
	body: unknown,
): ParsedGraphPreviewConfirmRouteBody {
	const envelope = parseCommandRouteEnvelope(body, "Graph preview confirm");
	if (envelope.status === "invalid_request") {
		return invalidGraphPreviewRouteRequest(context, {
			code: envelope.code,
			message: envelope.message,
		});
	}

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		"Graph preview confirm",
	);
	if (requestedBy.status === "invalid_request") {
		return invalidGraphPreviewRouteRequest(context, {
			code: requestedBy.code,
			message: requestedBy.message,
		});
	}

	if (!isStableId(envelope.payload.preview_id)) {
		return invalidGraphPreviewRouteRequest(context, {
			code: "invalid_preview_id",
			message: "Graph preview confirm route requires payload.preview_id.",
		});
	}
	if (!isStableId(envelope.payload.graph_id)) {
		return invalidGraphPreviewRouteRequest(context, {
			code: "invalid_graph_id",
			message: "Graph preview confirm route requires payload.graph_id.",
		});
	}
	if (envelope.payload.confirmed !== true) {
		return invalidGraphPreviewRouteRequest(context, {
			code: "invalid_confirmed",
			message: "Graph preview confirm route requires payload.confirmed=true.",
		});
	}
	if (!isStableId(envelope.payload.preview_hash)) {
		return invalidGraphPreviewRouteRequest(context, {
			code: "invalid_preview_hash",
			message:
				"Graph preview confirm route requires a stable payload.preview_hash.",
		});
	}
	if (
		envelope.payload.source !== "webui_graph_preview_confirm" &&
		envelope.payload.source !== "captain_control_command"
	) {
		return invalidGraphPreviewRouteRequest(context, {
			code: "invalid_source",
			message:
				"Graph preview confirm route source must be webui_graph_preview_confirm or captain_control_command.",
		});
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		graphId: envelope.payload.graph_id,
		previewId: envelope.payload.preview_id,
		previewHash: envelope.payload.preview_hash,
		source: envelope.payload.source,
		requestedBy: requestedBy.requestedBy,
	};
}

export function parseGraphPreviewRestoreRouteBody(
	context: AppServerContext,
	body: unknown,
): ParsedGraphPreviewRestoreRouteBody {
	const envelope = parseCommandRouteEnvelope(body, "Graph preview restore");
	if (envelope.status === "invalid_request") {
		return invalidGraphPreviewRouteRequest(context, envelope);
	}
	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		"Graph preview restore",
	);
	if (requestedBy.status === "invalid_request") {
		return invalidGraphPreviewRouteRequest(context, requestedBy);
	}
	if (!isStableId(envelope.payload.graph_id)) {
		return invalidGraphPreviewRouteRequest(context, {
			code: "invalid_graph_id",
			message: "Graph preview restore route requires payload.graph_id.",
		});
	}
	const requiredIds = [
		["base_preview_id", envelope.payload.base_preview_id],
		["base_preview_hash", envelope.payload.base_preview_hash],
		["source_preview_id", envelope.payload.source_preview_id],
		["source_preview_hash", envelope.payload.source_preview_hash],
	] as const;
	for (const [field, value] of requiredIds) {
		if (!isStableId(value)) {
			return invalidGraphPreviewRouteRequest(context, {
				code: `invalid_${field}`,
				message: `Graph preview restore route requires stable payload.${field}.`,
			});
		}
	}
	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		graphId: envelope.payload.graph_id as string,
		basePreviewId: envelope.payload.base_preview_id as string,
		basePreviewHash: envelope.payload.base_preview_hash as string,
		sourcePreviewId: envelope.payload.source_preview_id as string,
		sourcePreviewHash: envelope.payload.source_preview_hash as string,
		requestedBy: requestedBy.requestedBy,
	};
}

export function parseGraphVersionRunRouteBody(
	context: AppServerContext,
	params: GraphVersionRunRouteParams,
	body: unknown,
): ParsedGraphVersionRunRouteBody {
	const envelope = parseCommandRouteEnvelope(body, "GraphVersion run");
	if (envelope.status === "invalid_request") {
		return invalidGraphVersionRunRouteRequest(context, params, {
			code: envelope.code,
			message: envelope.message,
		});
	}
	const reservedVersionRun = reservedClientCommandIdRefusal(envelope.clientCommandId);
	if (reservedVersionRun) return invalidGraphVersionRunRouteRequest(context, params, reservedVersionRun);

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		"GraphVersion run",
	);
	if (requestedBy.status === "invalid_request") {
		return invalidGraphVersionRunRouteRequest(context, params, {
			code: requestedBy.code,
			message: requestedBy.message,
		});
	}
	if (!isStableId(envelope.payload.graph_id)) {
		return invalidGraphVersionRunRouteRequest(context, params, {
			code: "invalid_graph_id",
			message: "GraphVersion run requires a stable payload.graph_id.",
		});
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		graphId: envelope.payload.graph_id,
		requestedBy: requestedBy.requestedBy,
	};
}

export function parseFlowRunRouteBody(
	context: AppServerContext,
	body: unknown,
): ParsedFlowRunRouteBody {
	const envelope = parseCommandRouteEnvelope(body, "FlowRun");
	if (envelope.status === "invalid_request") {
		return invalidFlowRunRouteRequest(context, {
			code: envelope.code,
			message: envelope.message,
		});
	}
	const reservedRun = reservedClientCommandIdRefusal(envelope.clientCommandId);
	if (reservedRun) return invalidFlowRunRouteRequest(context, reservedRun);
	if (!isStableId(envelope.payload.conversation_id)) {
		return invalidFlowRunRouteRequest(context, {
			code: "invalid_conversation_id",
			message: "FlowRun requires a stable payload.conversation_id.",
		});
	}
	if (!isStableId(envelope.payload.graph_id)) {
		return invalidFlowRunRouteRequest(context, {
			code: "invalid_graph_id",
			message: "FlowRun requires a stable payload.graph_id.",
		});
	}
	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		"FlowRun",
	);
	if (requestedBy.status === "invalid_request") {
		return invalidFlowRunRouteRequest(context, {
			code: requestedBy.code,
			message: requestedBy.message,
		});
	}
	// Continuing an ended Run: the attempt to start again, and optional
	// overrides of the variables recomputed for that point.
	const continueFrom = (envelope.payload as { continue_from_node_run_id?: unknown }).continue_from_node_run_id;
	if (continueFrom !== undefined && !isStableId(continueFrom)) {
		return invalidFlowRunRouteRequest(context, {
			code: "invalid_continue_from_node_run_id",
			message: "continue_from_node_run_id must be the stable id of an attempt in an ended Run.",
		});
	}
	const initialVariables = (envelope.payload as { initial_variables?: unknown }).initial_variables;
	if (
		initialVariables !== undefined &&
		(initialVariables === null || typeof initialVariables !== "object" || Array.isArray(initialVariables) || !isJsonSafe(initialVariables))
	) {
		return invalidFlowRunRouteRequest(context, {
			code: "invalid_initial_variables",
			message: "initial_variables must be a JSON object keyed by declared Graph Variable names.",
		});
	}
	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		conversationId: envelope.payload.conversation_id,
		graphId: envelope.payload.graph_id,
		requestedBy: requestedBy.requestedBy,
		...(continueFrom !== undefined ? { continueFromNodeRunId: continueFrom as string } : {}),
		...(initialVariables !== undefined ? { initialVariables: initialVariables as Record<string, JsonValue> } : {}),
	};
}

export function parseFlowRunControlRouteBody(
	context: AppServerContext,
	params: FlowRunControlRouteParams,
	body: unknown,
	action: "pause" | "resume" | "cancel" | "restart",
): ParsedFlowRunControlRouteBody {
	const label = `FlowRun ${action}`;
	const envelope = parseCommandRouteEnvelope(body, label);
	if (envelope.status === "invalid_request") {
		return invalidFlowRunControlRouteRequest(context, params, {
			code: envelope.code,
			message: envelope.message,
		});
	}

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		label,
	);
	if (requestedBy.status === "invalid_request") {
		return invalidFlowRunControlRouteRequest(context, params, {
			code: requestedBy.code,
			message: requestedBy.message,
		});
	}

	const initialVariables = (envelope.payload as { initial_variables?: unknown }).initial_variables;
	if (initialVariables !== undefined) {
		if (
			action !== "restart" ||
			initialVariables === null ||
			typeof initialVariables !== "object" ||
			Array.isArray(initialVariables) ||
			!isJsonSafe(initialVariables)
		) {
			return invalidFlowRunControlRouteRequest(context, params, {
				code: "invalid_initial_variables",
				message:
					action === "restart"
						? "initial_variables must be a JSON object keyed by declared Graph Variable names."
						: `FlowRun ${action} does not accept initial_variables.`,
			});
		}
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		requestedBy: requestedBy.requestedBy,
		...(initialVariables !== undefined
			? { initialVariables: initialVariables as Record<string, JsonValue> }
			: {}),
	};
}

export function parseConversationPauseRouteBody(
	context: AppServerContext,
	params: ConversationPauseRouteParams,
	body: unknown,
): ParsedConversationPauseRouteBody {
	const label = "Conversation interrupt";
	const invalid = (error: { code: string; message: string }) => ({
		status: "invalid_request" as const,
		session_id: context.sessionId,
		conversation_id: params.conversationId,
		code: error.code,
		message: error.message,
	});
	const envelope = parseCommandRouteEnvelope(body, label);
	if (envelope.status === "invalid_request") return invalid(envelope);
	const requestedBy = parseCommandRouteRequestedBy(envelope.payload.requested_by, label);
	if (requestedBy.status === "invalid_request") return invalid(requestedBy);
	const expectedTurnId = (envelope.payload as { expected_turn_id?: unknown }).expected_turn_id;
	if (expectedTurnId !== undefined && !isStableId(expectedTurnId)) {
		return invalid({ code: "invalid_expected_turn_id", message: `${label} expected_turn_id must be a stable Turn id.` });
	}
	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		requestedBy: requestedBy.requestedBy,
		...(expectedTurnId !== undefined ? { expectedTurnId: expectedTurnId as string } : {}),
	};
}

export function parseInputRequestAnswerRouteBody(
	context: AppServerContext,
	params: InputRequestAnswerRouteParams,
	body: unknown,
): ParsedInputRequestAnswerRouteBody {
	const boundary = snapshotInputRequestAnswerRouteBody(body);
	if (!boundary.ok) {
		return invalidInputRequestAnswerRouteRequest(context, params, {
			code: boundary.code,
			message: boundary.message,
		});
	}
	const envelope = parseCommandRouteEnvelope(
		boundary.body,
		"Input request answer",
	);
	if (envelope.status === "invalid_request") {
		return invalidInputRequestAnswerRouteRequest(context, params, {
			code: envelope.code,
			message: envelope.message,
		});
	}

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		"Input request answer",
	);
	if (requestedBy.status === "invalid_request") {
		return invalidInputRequestAnswerRouteRequest(context, params, {
			code: requestedBy.code,
			message: requestedBy.message,
		});
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		answer: envelope.payload.answer as JsonValue,
		requestedBy: requestedBy.requestedBy,
	};
}

type InputRequestAnswerRouteSnapshot =
	| Readonly<{
			ok: true;
			body: Readonly<Record<string, unknown>>;
	  }>
	| Readonly<{
			ok: false;
			code: string;
			message: string;
	  }>;

function snapshotInputRequestAnswerRouteBody(
	body: unknown,
): InputRequestAnswerRouteSnapshot {
	try {
		const envelope = exactRouteOwnDataFields(
			body,
			["client_command_id", "payload"],
			[],
		);
		if (!envelope) {
			return {
				ok: false,
				code: "invalid_envelope",
				message:
					"Input request answer route body requires exactly client_command_id and payload own data fields.",
			};
		}
		const payloadKeys = exactRouteOwnKeys(
			envelope.payload,
			["answer", "requested_by"],
			[],
		);
		if (!payloadKeys) {
			return {
				ok: false,
				code: "invalid_answer_payload",
				message:
					"Input request answer payload requires exactly answer and requested_by own fields.",
			};
		}
		const answerDescriptor = payloadKeys.get("answer");
		if (!answerDescriptor) {
			return {
				ok: false,
				code: "invalid_answer",
				message: "Input request answer must be an enumerable own data field.",
			};
		}
		if (
			!answerDescriptor.enumerable ||
			!Object.hasOwn(answerDescriptor, "value")
		) {
			return {
				ok: false,
				code: "invalid_answer",
				message: "Input request answer must be an enumerable own data field.",
			};
		}
		const requesterDescriptor = payloadKeys.get("requested_by");
		if (!requesterDescriptor) {
			return {
				ok: false,
				code: "invalid_requested_by",
				message:
					"Input request answer requested_by must be an enumerable own data field.",
			};
		}
		if (
			!requesterDescriptor.enumerable ||
			!Object.hasOwn(requesterDescriptor, "value")
		) {
			return {
				ok: false,
				code: "invalid_requested_by",
				message:
					"Input request answer requested_by must be an enumerable own data field.",
			};
		}
		const requester = exactRouteOwnDataFields(
			requesterDescriptor.value,
			["actor_id"],
			["conversation_id", "turn_id"],
		);
		if (!requester) {
			return {
				ok: false,
				code: "invalid_requested_by",
				message:
					"Input request answer requested_by requires one exact own-data requester shape.",
			};
		}
		const answerAdmission = admitInputRequestAnswer(answerDescriptor.value);
		if (!answerAdmission.ok) {
			return {
				ok: false,
				code: answerAdmission.code,
				message: answerAdmission.message,
			};
		}
		if (!passesRouteStructuredCloneOracle(body)) {
			return {
				ok: false,
				code: "invalid_envelope",
				message:
					"Input request answer route body must be cloneable non-Proxy data.",
			};
		}
		return {
			ok: true,
			body: freezeRouteRecord({
				client_command_id: envelope.client_command_id,
				payload: freezeRouteRecord({
					answer: answerAdmission.answer,
					requested_by: freezeRouteRecord(requester),
				}),
			}),
		};
	} catch {
		return {
			ok: false,
			code: "invalid_envelope",
			message: "Input request answer route body is not structural data.",
		};
	}
}

function exactRouteOwnDataFields(
	value: unknown,
	required: readonly string[],
	optional: readonly string[],
): Record<string, unknown> | undefined {
	const descriptors = exactRouteOwnKeys(value, required, optional);
	if (!descriptors) return undefined;
	const fields = Object.create(null) as Record<string, unknown>;
	for (const [key, descriptor] of descriptors) {
		if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
			return undefined;
		}
		Object.defineProperty(fields, key, {
			value: descriptor.value,
			enumerable: true,
			writable: false,
			configurable: false,
		});
	}
	return fields;
}

function exactRouteOwnKeys(
	value: unknown,
	required: readonly string[],
	optional: readonly string[],
): Map<string, PropertyDescriptor> | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const prototype = Object.getPrototypeOf(value) as object | null;
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const allowed = new Set([...required, ...optional]);
	const keys = Reflect.ownKeys(value);
	if (
		keys.length < required.length ||
		keys.length > required.length + optional.length
	) {
		return undefined;
	}
	const descriptors = new Map<string, PropertyDescriptor>();
	for (const key of keys) {
		if (typeof key !== "string" || !allowed.has(key)) return undefined;
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor) return undefined;
		descriptors.set(key, descriptor);
	}
	if (!required.every((key) => descriptors.has(key))) return undefined;
	return descriptors;
}

function freezeRouteRecord(
	fields: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
	const snapshot = Object.create(null) as Record<string, unknown>;
	for (const key of Object.keys(fields)) {
		Object.defineProperty(snapshot, key, {
			value: fields[key],
			enumerable: true,
			writable: false,
			configurable: false,
		});
	}
	return Object.freeze(snapshot);
}

function passesRouteStructuredCloneOracle(value: unknown): boolean {
	if (typeof routeStructuredClone !== "function") return false;
	try {
		routeStructuredClone(value);
		return true;
	} catch {
		return false;
	}
}

export function parseRecoveryRouteBody(
	context: AppServerContext,
	params: RecoveryRouteParams,
	body: unknown,
	action: "resume" | "restart" | "cancel",
): ParsedRecoveryRouteBody {
	const envelope = parseCommandRouteEnvelope(body, `Recovery ${action}`);
	if (envelope.status === "invalid_request") {
		return invalidRecoveryRouteRequest(context, params, {
			code: envelope.code,
			message: envelope.message,
		});
	}

	const flowRunId = envelope.payload.flow_run_id;
	if (!isStableId(flowRunId)) {
		return invalidRecoveryRouteRequest(context, params, {
			code: "invalid_flow_run_id",
			message: "Recovery route payload requires a stable flow_run_id.",
		});
	}

	const recoveryId = envelope.payload.recovery_id;
	if (!isStableId(recoveryId)) {
		return invalidRecoveryRouteRequest(context, params, {
			code: "invalid_recovery_id",
			message: "Recovery route payload requires a stable recovery_id.",
			flowRunId: flowRunId,
		});
	}

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		`Recovery ${action}`,
	);
	if (requestedBy.status === "invalid_request") {
		return invalidRecoveryRouteRequest(context, params, {
			code: requestedBy.code,
			message: requestedBy.message,
			flowRunId: flowRunId,
			recoveryId,
		});
	}

	const initialVariables = (envelope.payload as { initial_variables?: unknown }).initial_variables;
	if (initialVariables !== undefined) {
		if (
			action !== "restart" ||
			initialVariables === null ||
			typeof initialVariables !== "object" ||
			Array.isArray(initialVariables) ||
			!isJsonSafe(initialVariables)
		) {
			return invalidRecoveryRouteRequest(context, params, {
				code: "invalid_initial_variables",
				message:
					action === "restart"
						? "initial_variables must be a JSON object keyed by declared Graph Variable names."
						: `Recovery ${action} does not accept initial_variables.`,
				flowRunId: flowRunId,
				recoveryId,
			});
		}
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		flowRunId: flowRunId,
		recoveryId,
		requestedBy: requestedBy.requestedBy,
		...(initialVariables !== undefined
			? { initialVariables: initialVariables as Record<string, JsonValue> }
			: {}),
	};
}

export function parseShellProcessStopRouteBody(
	context: AppServerContext,
	params: ShellProcessStopRouteParams,
	body: unknown,
): ParsedShellProcessStopRouteBody {
	const envelope = parseCommandRouteEnvelope(body, "Shell process stop");
	if (envelope.status === "invalid_request") {
		return invalidShellProcessStopRouteRequest(context, params, {
			code: envelope.code,
			message: envelope.message,
		});
	}

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		"Shell process stop",
	);
	if (requestedBy.status === "invalid_request") {
		return invalidShellProcessStopRouteRequest(context, params, {
			code: requestedBy.code,
			message: requestedBy.message,
		});
	}

	const signal = envelope.payload.signal;
	if (
		signal !== undefined &&
		(typeof signal !== "string" || signal.trim().length === 0)
	) {
		return invalidShellProcessStopRouteRequest(context, params, {
			code: "invalid_signal",
			message: "Shell process stop signal must be a non-empty string.",
		});
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		requestedBy: requestedBy.requestedBy,
		signal: typeof signal === "string" ? signal : undefined,
	};
}
