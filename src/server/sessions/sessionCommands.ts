import { type CommandResultDTO, commandResultDTOSchema } from "../../core";
import type {
	AppServerContext,
} from "../bootstrap/contextTypes";
import {
	optionalString,
	parseCommandRouteEnvelope,
	parseCommandRouteRequestedBy,
} from "../http/routeBodyPrimitives";

export type SessionCreateRequestedBy = {
	actorId: string;
	conversationId?: string;
	turnId?: string;
};

export type SessionCreateServiceInput = {
	projectRoot: string;
	commandId: string;
	clientCommandId: string;
	/** Normalized target bound to the durable command before creation starts. */
	targetSessionId: string;
	title?: string;
	requestedBy: SessionCreateRequestedBy;
};

export type SessionCreateService = {
	createSession(
		input: SessionCreateServiceInput,
	): Promise<CommandResultDTO> | CommandResultDTO;
};

export type SessionCreateRouteParams = Record<string, never>;

export type SessionCreateCommandInput = {
	clientCommandId: string;
	title?: string;
	requestedBy: SessionCreateRequestedBy;
};

export type SessionCreateRouteReadDTO =
	| CommandResultDTO
	| {
			status: "invalid_request";
			code: string;
			message: string;
	  };

export type SessionCreateRouteResponse = {
	http_status: 200 | 400;
	body: SessionCreateRouteReadDTO;
};

type ParsedSessionCreateRouteBody =
	| ({
			status: "ok";
	  } & SessionCreateCommandInput)
	| Extract<SessionCreateRouteReadDTO, { status: "invalid_request" }>;

const inFlightSessionCreates = new WeakMap<
	AppServerContext,
	Map<string, Promise<CommandResultDTO>>
>();

export async function postSessionCreateRoute(
	context: AppServerContext,
	ignoredParams: SessionCreateRouteParams,
	body: unknown,
): Promise<SessionCreateRouteResponse> {
	const parsed = parseSessionCreateRouteBody(body);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}

	return {
		http_status: 200,
		body: await createSessionCommand(context, parsed),
	};
}

export async function createSessionCommand(
	context: AppServerContext,
	input: SessionCreateCommandInput,
): Promise<CommandResultDTO> {
	const sessionCreationService = context.sessionCreationService;
	if (!sessionCreationService) {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: input.clientCommandId,
			command_type: "session.create",
			error: {
				code: "session_creation_service_missing",
				message:
					"Session creation is not configured for this AppServer host.",
				details: {
					project_root_available:
						(context.projectRoot ?? context.db.session.project_root).length > 0,
				},
			},
		});
	}

	// Creating another Session is a host/project action, not work accepted into
	// this Session database's thirteen-type execution Command queue.
	return coalesceSessionCreate(context, input.clientCommandId, () =>
		applySessionCreateCommand(
			sessionCreationService,
			sessionCreateServiceInput(context, input, input.clientCommandId),
		),
	);
}

async function applySessionCreateCommand(
	service: NonNullable<AppServerContext["sessionCreationService"]>,
	serviceInput: SessionCreateServiceInput,
): Promise<CommandResultDTO> {
	let resultRef: { kind: "session"; session_id: string };
	try {
		const result = await service.createSession(serviceInput);
		if (result.status !== "completed" || result.result_ref?.kind !== "session") {
			throw new Error(
				`Session creation service returned ${result.status} without a completed Session ref.`,
			);
		}
		if (result.result_ref.session_id !== serviceInput.targetSessionId) {
			throw new Error(
				`Session creation service returned Session ID ${JSON.stringify(result.result_ref.session_id)}; expected ${JSON.stringify(serviceInput.targetSessionId)}.`,
			);
		}
		resultRef = {
			kind: "session",
			session_id: result.result_ref.session_id,
		};
	} catch (error) {
		const summary = {
			code: "session_create_failed",
			message:
				error instanceof Error ? error.message : "Session creation failed.",
		};
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: serviceInput.commandId,
			command_type: "session.create",
			error: summary,
		});
	}

	return commandResultDTOSchema.parse({
		status: "completed",
		command_id: serviceInput.commandId,
		command_type: "session.create",
		result_ref: resultRef,
		read_model_hint: {
			kind: "session_page",
			session_id: resultRef.session_id,
		},
	});
}

function coalesceSessionCreate(
	context: AppServerContext,
	commandId: string,
	start: () => Promise<CommandResultDTO>,
): Promise<CommandResultDTO> {
	let attempts = inFlightSessionCreates.get(context);
	if (!attempts) {
		attempts = new Map();
		inFlightSessionCreates.set(context, attempts);
	}
	const existing = attempts.get(commandId);
	if (existing) return existing;

	const attempt = start();
	attempts.set(commandId, attempt);
	const clear = () => {
		if (attempts?.get(commandId) === attempt) attempts.delete(commandId);
	};
	void attempt.then(clear, clear);
	return attempt;
}

function parseSessionCreateRouteBody(
	body: unknown,
): ParsedSessionCreateRouteBody {
	const label = "Session create";
	const envelope = parseCommandRouteEnvelope(body, label);
	if (envelope.status === "invalid_request") return envelope;

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		label,
	);
	if (requestedBy.status === "invalid_request") return requestedBy;

	const title = optionalString(envelope.payload.title);
	if (title.status === "invalid_request") {
		return {
			status: "invalid_request",
			code: "invalid_session_title",
			message: "Session create route payload.title must be a string.",
		};
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		title: title.value?.trim() || undefined,
		requestedBy: requestedBy.requestedBy,
	};
}

function sessionCreateServiceInput(
	context: AppServerContext,
	input: SessionCreateCommandInput,
	commandId: string,
): SessionCreateServiceInput {
	return {
		projectRoot: context.projectRoot ?? context.db.session.project_root,
		commandId,
		clientCommandId: input.clientCommandId,
		targetSessionId: `session_${commandId}`,
		title: input.title,
		requestedBy: input.requestedBy,
	};
}
