import { describe, expect, it } from "vitest";

import {
	APP_SERVER_HTTP_BINARY_ROUTE_CATALOG,
	APP_SERVER_HTTP_PUBLIC_ROUTE_CATALOG,
	APP_SERVER_HTTP_SSE_ROUTE_CATALOG,
	APP_SERVER_HTTP_WORKSPACE_ROUTE_CATALOG,
	getAppServerHttpRouteCatalogAllowedMethods,
	getAppServerHttpMutationAllowedMethods,
	isAppServerHttpReadPath,
	isAppServerHttpRouteCatalogPath,
} from "../../../../../server";
import {
	CURRENT_HTTP_MUTATION_COMMAND_BEHAVIOR,
	CURRENT_HTTP_BINARY_ROUTE_VARIANTS,
	CURRENT_HTTP_MUTATION_ROUTE_VARIANTS,
	CURRENT_HTTP_READ_ROUTE_VARIANTS,
	CURRENT_HTTP_SSE_ROUTE_VARIANTS,
	CURRENT_HTTP_WORKSPACE_ROUTE_VARIANTS,
	CURRENT_PUBLIC_HTTP_ROUTE_INVENTORY,
	DIRECT_RUNTIME_HTTP_ROUTE_INVENTORY,
	routePathSegments,
} from "../../../../support/fixtures/server/httpRouteMatrixSupport";

describe("server public HTTP route inventory", () => {
	it("keeps read, mutation, and SSE route matrices aligned with the public inventory", () => {
		expect(
			CURRENT_PUBLIC_HTTP_ROUTE_INVENTORY.map(routeInventoryKey).sort(),
		).toEqual(
			[
				...DIRECT_RUNTIME_HTTP_ROUTE_INVENTORY.map(route => routeMatrixKey(route.surface, route.method, route.path)),
				...CURRENT_HTTP_WORKSPACE_ROUTE_VARIANTS.map((route) =>
					routeMatrixKey(route.surface, route.method, route.path),
				),
				...CURRENT_HTTP_READ_ROUTE_VARIANTS.map((route) =>
					routeMatrixKey("read", "GET", route.path),
				),
				...CURRENT_HTTP_BINARY_ROUTE_VARIANTS.map((route) =>
					routeMatrixKey("binary", route.method, route.path),
				),
				...CURRENT_HTTP_MUTATION_ROUTE_VARIANTS.map((route) =>
					routeMatrixKey("mutation", route.method, route.path),
				),
				...CURRENT_HTTP_SSE_ROUTE_VARIANTS.map((route) =>
					routeMatrixKey("sse", "GET", route.path),
				),
			].sort(),
		);

		expect(
			new Set(CURRENT_PUBLIC_HTTP_ROUTE_INVENTORY.map(routeInventoryKey)).size,
		).toBe(CURRENT_PUBLIC_HTTP_ROUTE_INVENTORY.length);
	});

	it("keeps the production public route catalog aligned with the public inventory", () => {
		expect(
			APP_SERVER_HTTP_PUBLIC_ROUTE_CATALOG.flatMap((route) =>
				route.methods.map((method) =>
					routeCatalogKey(route.surface, method, route.samplePath, route.route),
				),
			).sort(),
		).toEqual(
			CURRENT_PUBLIC_HTTP_ROUTE_INVENTORY.map((route) =>
				routeCatalogKey(route.surface, route.method, route.path, route.route),
			).sort(),
		);
	});

	it("classifies every public route through the production recognizers", () => {
		for (const route of CURRENT_PUBLIC_HTTP_ROUTE_INVENTORY) {
			const segments = routePathSegments(route.path);
			const workspaceMethods = getAppServerHttpRouteCatalogAllowedMethods(
				APP_SERVER_HTTP_WORKSPACE_ROUTE_CATALOG,
				segments,
			);
			if (workspaceMethods && ["/sessions/session_app_server", "/sessions/session_app_server/artifacts/artifact_1"].includes(route.path)) {
				expect(workspaceMethods).toEqual(["DELETE"]);
				expect(isAppServerHttpReadPath(segments)).toBe(true);
				continue;
			}
			if (workspaceMethods) {
				expect(workspaceMethods).toEqual(route.allowedMethods);
				expect(isAppServerHttpReadPath(segments)).toBe(false);
				expect(getAppServerHttpMutationAllowedMethods(segments)).toBeNull();
				continue;
			}
			if (route.surface === "read") {
				expect(isAppServerHttpReadPath(segments)).toBe(true);
				continue;
			}
			if (route.surface === "mutation") {
				expect(getAppServerHttpMutationAllowedMethods(segments)).toEqual(
					route.allowedMethods.filter((method) => method !== "GET"),
				);
				continue;
			}
			if (route.surface === "binary") {
				expect(isAppServerHttpRouteCatalogPath(APP_SERVER_HTTP_BINARY_ROUTE_CATALOG, segments)).toBe(true);
				expect(getAppServerHttpRouteCatalogAllowedMethods(APP_SERVER_HTTP_BINARY_ROUTE_CATALOG, segments)).toEqual(
					route.allowedMethods,
				);
				continue;
			}
			expect(isAppServerHttpRouteCatalogPath(APP_SERVER_HTTP_SSE_ROUTE_CATALOG, segments)).toBe(true);
			expect(getAppServerHttpRouteCatalogAllowedMethods(APP_SERVER_HTTP_SSE_ROUTE_CATALOG, segments)).toEqual(
				route.allowedMethods,
			);
		}
	});

	it("keeps Teammate refresh distinct from detail paths and rejects deeper workspace paths", () => {
		expect(
			getAppServerHttpRouteCatalogAllowedMethods(
				APP_SERVER_HTTP_WORKSPACE_ROUTE_CATALOG,
				["workspace", "teammates", "refresh"],
			),
		).toEqual(["POST"]);
		expect(
			getAppServerHttpRouteCatalogAllowedMethods(
				APP_SERVER_HTTP_WORKSPACE_ROUTE_CATALOG,
				["workspace", "teammates", "teammate_1", "extra"],
			),
		).toBeNull();
	});

	it("classifies every mutation route command behavioral", () => {
		expect(Object.keys(CURRENT_HTTP_MUTATION_COMMAND_BEHAVIOR).sort()).toEqual(
			[
				...new Set(
					CURRENT_HTTP_MUTATION_ROUTE_VARIANTS.map(
						(route) => route.expectedRoute,
					),
				),
			].sort(),
		);
	});
});

function routeInventoryKey(
	route: (typeof CURRENT_PUBLIC_HTTP_ROUTE_INVENTORY)[number],
): string {
	return routeMatrixKey(route.surface, route.method, route.path);
}

function routeMatrixKey(surface: string, method: string, path: string): string {
	return `${surface} ${method} ${path}`;
}

function routeCatalogKey(
	surface: string,
	method: string,
	path: string,
	route: string,
): string {
	return `${surface} ${method} ${path} ${route}`;
}
