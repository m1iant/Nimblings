import { type CommandResultDTO, commandResultDTOSchema } from "../../core";
import {
	listActiveFlowRunsSync,
} from "../../storage";
import type { ConfiguredSkillAppServerContext } from "../operations/skillCapability";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	type ParsedCommandRouteRequestedBy,
	parseCommandRouteEnvelope,
	parseCommandRouteRequestedBy,
} from "../http/routeBodyPrimitives";
import type {
	SkillCatalogRefreshInvalidRequestDTO,
	SkillCatalogRefreshRouteParams,
	SkillCatalogRefreshRouteResponse,
	SkillCatalogRouteUnavailableDTO,
} from "./skillCatalogContracts";

export type RefreshSkillCatalogCommandInput = {
	clientCommandId: string;
	reason?: "refresh" | "config_reload";
	requestedBy?: ParsedCommandRouteRequestedBy;
	allowWhileActiveFlowRuns?: boolean;
};

export async function refreshSkillCatalogCommand(
	context: ConfiguredSkillAppServerContext,
	input: RefreshSkillCatalogCommandInput,
): Promise<CommandResultDTO> {
	const activeFlowRuns = await listActiveFlowRunsSync(context.db);
	if (!input.allowWhileActiveFlowRuns && activeFlowRuns.length > 0) {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: input.clientCommandId,
			command_type: "skills.catalog.refresh",
			error: {
				code: "skill_catalog_refresh_blocked_by_active_flow_runs",
				message: "Skill catalog refresh is blocked while FlowRuns are active.",
				details: {
					active_flow_run_ids: activeFlowRuns.map((row) => row.flow_run_id),
				},
			},
			read_model_hint: {
				kind: "skill_catalog_page",
				session_id: context.sessionId,
			},
		});
	}

	const result = await context.refreshSkillCatalog();
	const catalogId = result.catalog_record.catalog_id;
	return commandResultDTOSchema.parse({
		status: "completed",
		command_id: input.clientCommandId,
		command_type: "skills.catalog.refresh",
		result_ref: {
			kind: "skill_catalog",
			session_id: context.sessionId,
			catalog_id: catalogId,
		},
		read_model_hint: {
			kind: "skill_catalog_page",
			session_id: context.sessionId,
			catalog_id: catalogId,
		},
	});
}

export async function postSkillCatalogRefreshRoute(
	context: AppServerContext,
	params: SkillCatalogRefreshRouteParams,
	body: unknown,
): Promise<SkillCatalogRefreshRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: { status: "not_found", session_id: params.sessionId },
		};
	}
	if (!isConfiguredSkillRuntimeContext(context)) {
		return {
			http_status: 503,
			body: skillCatalogRuntimeUnavailable(context),
		};
	}

	const parsed = parseSkillCatalogRefreshRouteBody(context, body);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}

	return {
		http_status: 200,
		body: await refreshSkillCatalogCommand(context, {
			clientCommandId: parsed.clientCommandId,
			reason: parsed.reason,
			requestedBy: parsed.requestedBy,
			allowWhileActiveFlowRuns: parsed.allowWhileActiveFlowRuns,
		}),
	};
}

function isConfiguredSkillRuntimeContext(
	context: AppServerContext,
): context is ConfiguredSkillAppServerContext {
	return (
		"refreshSkillCatalog" in context &&
		typeof context.refreshSkillCatalog === "function"
	);
}

function parseSkillCatalogRefreshRouteBody(
	context: AppServerContext,
	body: unknown,
):
	| {
			status: "ok";
			clientCommandId: string;
			reason?: "refresh" | "config_reload";
			requestedBy?: ParsedCommandRouteRequestedBy;
			allowWhileActiveFlowRuns?: boolean;
	  }
	| SkillCatalogRefreshInvalidRequestDTO {
	const envelope = parseCommandRouteEnvelope(body, "Skill catalog refresh");
	if (envelope.status === "invalid_request") {
		return invalidSkillCatalogRefreshRouteRequest(context, envelope);
	}

	const reason = envelope.payload.reason;
	if (
		reason !== undefined &&
		reason !== "refresh" &&
		reason !== "config_reload"
	) {
		return invalidSkillCatalogRefreshRouteRequest(context, {
			code: "invalid_reason",
			message:
				"Skill catalog refresh route payload.reason must be refresh or config_reload when present.",
		});
	}

	const allow = envelope.payload.allow_while_active_flow_runs;
	if (allow !== undefined && typeof allow !== "boolean") {
		return invalidSkillCatalogRefreshRouteRequest(context, {
			code: "invalid_allow_while_active_flow_runs",
			message:
				"Skill catalog refresh route payload.allow_while_active_flow_runs must be boolean when present.",
		});
	}

	let parsedRequestedBy: ParsedCommandRouteRequestedBy | undefined;
	if (envelope.payload.requested_by !== undefined) {
		const requestedBy = parseCommandRouteRequestedBy(
			envelope.payload.requested_by,
			"Skill catalog refresh",
		);
		if (requestedBy.status === "invalid_request") {
			return invalidSkillCatalogRefreshRouteRequest(context, requestedBy);
		}
		parsedRequestedBy = requestedBy.requestedBy;
	}

	return {
		status: "ok",
		clientCommandId: envelope.clientCommandId,
		reason,
		requestedBy: parsedRequestedBy,
		allowWhileActiveFlowRuns: allow,
	};
}

function skillCatalogRuntimeUnavailable(
	context: AppServerContext,
): SkillCatalogRouteUnavailableDTO {
	return {
		status: "unavailable",
		session_id: context.sessionId,
		code: "skill_runtime_not_configured",
		message: "Configured Skill runtime is not available for this session.",
	};
}

function invalidSkillCatalogRefreshRouteRequest(
	context: AppServerContext,
	error: { code: string; message: string },
): SkillCatalogRefreshInvalidRequestDTO {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		code: error.code,
		message: error.message,
	};
}
