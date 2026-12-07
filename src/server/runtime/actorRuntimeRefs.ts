import { type RuntimeRef } from "../../core";
import type { AppServerContext } from "../bootstrap/contextTypes";

export function teammateRuntimeRef(
	context: AppServerContext,
	teammateId: string,
): RuntimeRef {
	return {
		kind: "teammate",
		session_id: context.sessionId,
		teammate_id: teammateId,
	};
}

export function actorRuntimeRef(
	context: AppServerContext,
	actorId: string,
): RuntimeRef {
	return {
		kind: "actor",
		session_id: context.sessionId,
		actor_id: actorId,
	};
}
