import { type AppServerContext } from "../bootstrap/contextTypes";
import { postSkillCatalogRefreshRoute } from "../runtime/skillCatalogCommands";
import { type SkillCatalogRefreshRouteParams } from "../runtime/skillCatalogContracts";
import { APP_SERVER_HTTP_SKILL_CATALOG_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { jsonCommandMutation, type MutationHandlers } from "./mutationHandlers";
import { type JsonCommandBody, type RouteFacadeResponse } from "./types";

export type AppServerSkillCatalogMutationRouteResponse =
	RouteFacadeResponse<unknown>;

export type AppServerSkillCatalogMutationRouteFacades = {
	postSkillCatalogRefreshRoute: (
		context: AppServerContext,
		params: SkillCatalogRefreshRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerSkillCatalogMutationRouteResponse>
		| AppServerSkillCatalogMutationRouteResponse;
};

export const skillCatalogMutationHandlers = {
	skill_catalog_refresh: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.skillCatalog?.postSkillCatalogRefreshRoute ?? postSkillCatalogRefreshRoute)(context, params, body)),
} satisfies MutationHandlers<typeof APP_SERVER_HTTP_SKILL_CATALOG_MUTATION_ROUTE_CATALOG>;
