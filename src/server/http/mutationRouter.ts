import { type AppServerInterruptMutationRouteFacades, interruptMutationHandlers } from "./interruptRoutes";
import { type AppServerSteerMutationRouteFacades, steerMutationHandlers } from "./steerRoutes";
import { type AppServerQueueMutationRouteFacades, queueMutationHandlers } from "./queueRoutes";
import { type AppServerAINodeMutationRouteFacades, aiNodeMutationHandlers } from "./aiNodeMutations";
import { type AppServerTeammateShellMutationRouteFacades, teammateShellMutationHandlers } from "./teammateShellMutations";
import { type AppServerFlowRunMutationRouteFacades, flowRunMutationHandlers } from "./flowMutations";
import { type AppServerMcpRuntimeMutationRouteFacades, mcpRuntimeMutationHandlers } from "./mcpRuntimeMutations";
import { type AppServerCaptainGraphMutationRouteFacades, captainGraphMutationHandlers } from "./captainGraphMutations";
import { type AppServerSkillCatalogMutationRouteFacades, skillCatalogMutationHandlers } from "./skillCatalogMutations";
import { type AppServerSessionMutationRouteFacades, sessionMutationHandlers } from "./sessionMutations";
import { type ModelSelectionMutationFacade, modelSelectionMutationHandlers } from "./modelSelectionRoutes";
import { type InputDeliveryMutationFacade, inputDeliveryMutationHandlers } from "./inputDeliveryRoutes";
import { type ModelRetryMutationFacade, modelRetryMutationHandlers } from "./modelRetryRoutes";
import { agentMessageMutationHandlers } from "./agentMutations";
import { agentTurnResumeMutationHandlers } from "./agentMutations";
import { reminderCancelMutationHandlers } from "./agentMutations";
import { conversationAbandonMutationHandlers } from "./agentMutations";
import { conversationAvatarMutationHandlers } from "./conversationAvatarRoutes";
import { nimblingMutationHandlers } from "./agentMutations";
import { teammateConversationMutationHandlers } from "./agentMutations";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { type AppHttpJsonResponse, type AppHttpRequestBody } from "./types";
import { APP_SERVER_HTTP_MUTATION_ROUTE_CATALOG, getAppServerHttpRouteCatalogAllowedMethods, matchAppServerHttpRouteCatalog, type AppServerHttpRouteParams } from "./publicRouteCatalog";
import { appHttpRouteNotFoundResponse, parseAppHttpRouteRequest } from "./routeUtils";
import { routeMethodNotAllowedResponse } from "./errorResponses";
import { type MutationHandler, type MutationHandlers } from "./mutationHandlers";

export type AppServerHttpMutationRequest = {
	method: string;
	path: string;
	body?: AppHttpRequestBody;
};

export type AppServerHttpMutationRouteFacades = {
	modelSelection?: ModelSelectionMutationFacade;
	inputDelivery?: InputDeliveryMutationFacade;
	modelRetry?: ModelRetryMutationFacade;
	interrupt?: Partial<AppServerInterruptMutationRouteFacades>;
	steer?: Partial<AppServerSteerMutationRouteFacades>;
	queue?: Partial<AppServerQueueMutationRouteFacades>;
	session?: Partial<AppServerSessionMutationRouteFacades>;
	captainGraph?: Partial<AppServerCaptainGraphMutationRouteFacades>;
	flow?: Partial<AppServerFlowRunMutationRouteFacades>;
	aiNode?: Partial<AppServerAINodeMutationRouteFacades>;
	teammateShell?: Partial<AppServerTeammateShellMutationRouteFacades>;
	mcpRuntime?: Partial<AppServerMcpRuntimeMutationRouteFacades>;
	skillCatalog?: Partial<AppServerSkillCatalogMutationRouteFacades>;
};

export type AppServerHttpMutationRouter = {
	handle(request: AppServerHttpMutationRequest): Promise<AppHttpJsonResponse>;
};

export function createAppServerHttpMutationRouter(
	context: AppServerContext,
	input: {
		facades?: AppServerHttpMutationRouteFacades;
	} = {},
): AppServerHttpMutationRouter {
	return {
		handle: (request) =>
			handleAppServerHttpMutationRequest(context, request, input),
	};
}

export function getAppServerHttpMutationAllowedMethods(segments: readonly string[]): readonly string[] | null {
	return getAppServerHttpRouteCatalogAllowedMethods(APP_SERVER_HTTP_MUTATION_ROUTE_CATALOG, segments);
}

const mutationHandlers = {
	...aiNodeMutationHandlers,
	...flowRunMutationHandlers,
	...captainGraphMutationHandlers,
	...teammateShellMutationHandlers,
	...mcpRuntimeMutationHandlers,
	...skillCatalogMutationHandlers,
	...sessionMutationHandlers,
	...agentMessageMutationHandlers,
	...agentTurnResumeMutationHandlers,
	...reminderCancelMutationHandlers,
	...conversationAbandonMutationHandlers,
	...conversationAvatarMutationHandlers,
	...nimblingMutationHandlers,
	...teammateConversationMutationHandlers,
	...modelSelectionMutationHandlers,
	...inputDeliveryMutationHandlers,
	...modelRetryMutationHandlers,
	...queueMutationHandlers,
	...steerMutationHandlers,
	...interruptMutationHandlers,
} satisfies MutationHandlers<typeof APP_SERVER_HTTP_MUTATION_ROUTE_CATALOG>;

export async function handleAppServerHttpMutationRequest(
	context: AppServerContext,
	request: AppServerHttpMutationRequest,
	input: { facades?: AppServerHttpMutationRouteFacades } = {},
): Promise<AppHttpJsonResponse> {
	const parsed = parseAppHttpRouteRequest(request);
	const matches = matchAppServerHttpRouteCatalog(APP_SERVER_HTTP_MUTATION_ROUTE_CATALOG, parsed.segments);
	const match = matches.find(({ descriptor }) => descriptor.methods.some(method => method === parsed.method));
	if (!match) {
		const first = matches[0];
		return first ? routeMethodNotAllowedResponse(first.descriptor, parsed, [...new Set(matches.flatMap(({ descriptor }) => descriptor.methods))])
			: appHttpRouteNotFoundResponse({ scope: "mutation", method: parsed.method, path: parsed.path });
	}
	// A match carries the descriptor's own parameters. Widen only the dynamic
	// table access; every entry is checked against its named catalog pattern above.
	const handler = mutationHandlers[match.descriptor.route] as MutationHandler<AppServerHttpRouteParams<typeof match.descriptor>>;
	return handler(context, match.params, { ...parsed, body: request.body, facades: input.facades });
}
