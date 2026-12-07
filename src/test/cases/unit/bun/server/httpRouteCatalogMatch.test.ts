import { aiNodeMutationHandlers } from "../../../../../server/http/aiNodeMutations";
import { describe, expect, it } from "vitest";
import {
	APP_SERVER_HTTP_AI_NODE_MUTATION_ROUTE_CATALOG,
	APP_SERVER_HTTP_BINARY_ROUTE_CATALOG,
	APP_SERVER_HTTP_TEAMMATE_SHELL_MUTATION_ROUTE_CATALOG,
	APP_SERVER_HTTP_READ_ROUTE_CATALOG,
	matchAppServerHttpRouteCatalog,
	type AppServerHttpRouteParams,
} from "../../../../../server/http/publicRouteCatalog";

// If catalog route literals or named parameters widen to string, these guards fail tsc.
type AINodeRoute = typeof APP_SERVER_HTTP_AI_NODE_MUTATION_ROUTE_CATALOG[number];
// @ts-expect-error a table must not gain a handler absent from this domain's catalog
const invalidRouteName: AINodeRoute["route"] = "not_a_route";
// @ts-expect-error a table missing a catalog route is incomplete
const missingHandler: Record<AINodeRoute["route"], () => void> = {};
// @ts-expect-error parameter names come from the pattern, not arbitrary segment positions
const invalidParams: AppServerHttpRouteParams<AINodeRoute> = { sessionId: "s", operationId: "o" };
// @ts-expect-error the command-envelope factory must preserve each handler's exact params
const invalidHandlerParams: Parameters<typeof aiNodeMutationHandlers.ai_node_message>[1] = { sessionId: "s", operationId: "o" };
// @ts-expect-error binary transport tables must also remain exhaustive by route literal
const invalidBinaryRoute: typeof APP_SERVER_HTTP_BINARY_ROUTE_CATALOG[number]["route"] = "not_a_route";
void [invalidRouteName, missingHandler, invalidParams, invalidHandlerParams, invalidBinaryRoute];

describe("HTTP route catalog matching", () => {
	it("returns the descriptor with named params from an already decoded path", () => {
		const [match] = matchAppServerHttpRouteCatalog(APP_SERVER_HTTP_AI_NODE_MUTATION_ROUTE_CATALOG,
			["sessions", "session_1", "ai-nodes", "node:run", "messages"]);
		expect(match.descriptor.route).toBe("ai_node_message");
		expect(match.params).toEqual({ sessionId: "session_1", nodeRunId: "node:run" });
	});

	it("retains overlapping descriptor order and excludes reserved parameter values", () => {
		expect(matchAppServerHttpRouteCatalog(APP_SERVER_HTTP_READ_ROUTE_CATALOG,
			["sessions", "s", "elements", "tree"]).map(({ descriptor }) => descriptor.route))
			.toEqual(["element_tree", "element_page"]);
		expect(matchAppServerHttpRouteCatalog(APP_SERVER_HTTP_TEAMMATE_SHELL_MUTATION_ROUTE_CATALOG,
			["sessions", "s", "teammates", "refresh"]).map(({ descriptor }) => descriptor.route))
			.toEqual(["teammates_refresh"]);
		expect(matchAppServerHttpRouteCatalog(APP_SERVER_HTTP_AI_NODE_MUTATION_ROUTE_CATALOG,
			["sessions", "", "ai-nodes", "n", "messages"])).toEqual([]);
		expect(matchAppServerHttpRouteCatalog(APP_SERVER_HTTP_AI_NODE_MUTATION_ROUTE_CATALOG,
			["sessions", "s", "ai-nodes", "n", "messages", "extra"])).toEqual([]);
	});
});
