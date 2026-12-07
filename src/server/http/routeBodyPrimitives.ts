export type ParsedCommandRouteRequestedBy = {
	actorId: string;
	conversationId?: string;
	turnId?: string;
};

type ParsedCommandRouteEnvelope =
	| {
			status: "ok";
			clientCommandId: string;
			payload: Record<string, unknown>;
	  }
	| { status: "invalid_request"; code: string; message: string };

export function parseCommandRouteEnvelope(
	body: unknown,
	label: string,
): ParsedCommandRouteEnvelope {
	if (!isRouteRecord(body)) {
		return {
			status: "invalid_request",
			code: "invalid_envelope",
			message: `${label} route body must be an object.`,
		};
	}

	if (!isStableId(body.client_command_id)) {
		return {
			status: "invalid_request",
			code: "invalid_client_command_id",
			message: `${label} route body requires a stable client_command_id.`,
		};
	}

	if (!isRouteRecord(body.payload)) {
		return {
			status: "invalid_request",
			code: "invalid_payload",
			message: `${label} route body requires a payload object.`,
		};
	}

	return {
		status: "ok",
		clientCommandId: body.client_command_id,
		payload: body.payload,
	};
}

export function optionalString(
	value: unknown,
): { status: "ok"; value?: string } | { status: "invalid_request" } {
	if (value === undefined) return { status: "ok" };
	return typeof value === "string"
		? { status: "ok", value }
		: { status: "invalid_request" };
}

export function optionalStableId(
	value: unknown,
): { status: "ok"; value?: string } | { status: "invalid_request" } {
	if (value === undefined) return { status: "ok" };
	return isStableId(value)
		? { status: "ok", value }
		: { status: "invalid_request" };
}

export function parseCommandRouteRequestedBy(
	value: unknown,
	label: string,
):
	| { status: "ok"; requestedBy: ParsedCommandRouteRequestedBy }
	| { status: "invalid_request"; code: string; message: string } {
	if (!isRouteRecord(value)) {
		return {
			status: "invalid_request",
			code: "invalid_requested_by",
			message: `${label} route payload requires a requested_by object.`,
		};
	}

	if (!isStableId(value.actor_id)) {
		return {
			status: "invalid_request",
			code: "invalid_actor_id",
			message: `${label} route requested_by requires a stable actor_id.`,
		};
	}

	if (
		value.conversation_id !== undefined &&
		!isStableId(value.conversation_id)
	) {
		return {
			status: "invalid_request",
			code: "invalid_conversation_id",
			message: `${label} route requested_by.conversation_id must be a stable id when present.`,
		};
	}

	if (value.turn_id !== undefined && !isStableId(value.turn_id)) {
		return {
			status: "invalid_request",
			code: "invalid_turn_id",
			message: `${label} route requested_by.turn_id must be a stable id when present.`,
		};
	}

	return {
		status: "ok",
		requestedBy: {
			actorId: value.actor_id,
			conversationId: value.conversation_id,
			turnId: value.turn_id,
		},
	};
}

export function requiredRouteString(
	payload: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = payload[key];
	return typeof value === "string" ? value : undefined;
}

export function isRouteRecord(
	value: unknown,
): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStableId(value: unknown): value is string {
	return (
		typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value)
	);
}
