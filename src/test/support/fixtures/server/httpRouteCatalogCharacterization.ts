import { request } from "node:http";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../server";
import {
	APP_SERVER_HTTP_PUBLIC_ROUTE_CATALOG,
	APP_SERVER_HTTP_WORKSPACE_ROUTE_CATALOG,
	type AppServerHttpRouteDescriptor,
	matchAppServerHttpRouteCatalog,
} from "../../../../server/http/publicRouteCatalog";
import { createWorkspaceRouteHandler } from "../../../../server/http/workspaceRoutes";
import type { SettingsService } from "../../../../server/settings/settingsService";
import { closeTempSessionDb, openTempSessionDb } from "../../storage/tempSessionDb";
import {
	CURRENT_HTTP_MUTATION_ROUTE_VARIANTS,
	createMissingMutationFacades,
	createRecordingReadFacades,
	httpMutationBody,
	routePathSegments,
	type HttpMutationRouteCall,
	type HttpReadRouteCall,
} from "./httpRouteMatrixSupport";

const METHODS = ["GET", "POST", "PATCH", "DELETE", "PUT", "HEAD", "OPTIONS"] as const;
const MIB = 1024 * 1024;

export type RouteCharacterizationCell = {
	name: string;
	method: string;
	path: string;
	body?: string;
	expectedStatus?: number;
};
export type RouteCharacterizationGroup = {
	key: string;
	cells: RouteCharacterizationCell[];
};
export type RouteCharacterizationResponse = {
	status: number;
	contentType: string | null;
	allow: string | null;
	body: string;
};

/** Independent expectations: do not import the transport's body limit or error builders. */
function bodyLimit(route: AppServerHttpRouteDescriptor): number {
	return ["queue_edit", "turn_steer", "turn_interrupt"].includes(route.route)
		&& route.surface === "mutation" ? 2 * MIB : MIB;
}

function validRefusalBody(route: AppServerHttpRouteDescriptor): string {
	if (APP_SERVER_HTTP_WORKSPACE_ROUTE_CATALOG.includes(route)) return "{";
	const variant = CURRENT_HTTP_MUTATION_ROUTE_VARIANTS.find((item) =>
		item.method === route.methods[0]
		&& matchAppServerHttpRouteCatalog([route], routePathSegments(item.path)).length > 0,
	);
	// The four direct-runtime handlers have no injectable facade. Reject their
	// incomplete envelope before any runtime access; workspace mutations use bad JSON.
	return variant ? httpMutationBody(variant) : "{}";
}

function descriptorGroup(route: AppServerHttpRouteDescriptor): RouteCharacterizationGroup {
	const method = route.methods[0];
	const body = validRefusalBody(route);
	const cells: RouteCharacterizationCell[] = METHODS.map((candidate) => ({
		name: `method:${candidate}`, method: candidate, path: route.samplePath, body,
	}));
	if (route.pattern.some((segment) => typeof segment !== "string" && segment.param === "sessionId")) {
		cells.push({ name: "wrong-session", method,
			path: route.samplePath.replace("/session_app_server", "/session_missing"), body });
	}
	// Sessionless descriptors have no wrong-session coordinate; never invent one.
	cells.push({ name: "unknown-query", method,
		path: `${route.samplePath}${route.samplePath.includes("?") ? "&" : "?"}unknown_field=1`, body });
	if (route.surface === "mutation") {
		cells.push({ name: "invalid-json", method, path: route.samplePath, body: "{" });
		const oversized = "x".repeat(bodyLimit(route) + 1);
		cells.push({ name: "limit-plus-one", method, path: route.samplePath,
			body: oversized, expectedStatus: 413 });
		if (route.samplePath.includes("/session_app_server")) {
			cells.push({ name: "wrong-session-invalid-json", method,
				path: route.samplePath.replace("/session_app_server", "/session_missing"), body: "{" });
			cells.push({ name: "wrong-session-unknown-query-invalid-json", method,
				path: route.samplePath.replace("/session_app_server", "/session_missing") + "?unknown_field=1", body: "{" });
			cells.push({ name: "wrong-session-limit-plus-one", method,
				path: route.samplePath.replace("/session_app_server", "/session_missing"), body: oversized });
		}
		cells.push({ name: "unknown-query-invalid-json", method,
			path: `${route.samplePath}?unknown_field=1`, body: "{" });
		cells.push({ name: "unknown-query-limit-plus-one", method,
			path: `${route.samplePath}?unknown_field=1`, body: oversized });
	}
	// Upload is catalogued as binary, but still owns a distinct 20 MiB write boundary.
	if (route.route === "input_image_upload") {
		cells.push({ name: "invalid-image", method, path: route.samplePath, body: "{" });
		cells.push({ name: "limit-plus-one", method, path: route.samplePath,
			body: "x".repeat(20 * MIB + 1), expectedStatus: 413 });
	}
	if (route.route === "input_upload_init") {
		cells.push({ name: "limit-plus-one", method, path: route.samplePath, body: "x".repeat(4097), expectedStatus: 413 });
	}
	const url = new URL(route.samplePath, "http://unused");
	url.pathname += "/";
	cells.push({ name: "trailing-slash", method, path: url.pathname + url.search, body });
	return { key: `${route.surface}:${route.route}`, cells };
}

const SESSION = "/sessions/session_app_server";
const domainSamples = {
	read: `${SESSION}/elements/tree`,
	captainGraph: `${SESSION}/captain-turns/turn_1/pause`,
	session: `${SESSION}/kill/stop_action_1/retry`,
	flow: `${SESSION}/flow-runs/flow_run_1/pause`,
	aiNode: `${SESSION}/ai-nodes/node_1/messages`,
	teammateShell: `${SESSION}/operations/operation_1/shell-process/stop`,
	mcpRuntime: `${SESSION}/mcp-runtime/reconnect`,
	skillCatalog: `${SESSION}/skill-catalog/catalog_1/entries/skill_1/resources/file.txt`,
	queue: `${SESSION}/queue/items/command_1/edit`,
	steer: `${SESSION}/conversations/conversation_captain/steers/command_1/retarget`,
	interrupt: `${SESSION}/commands/command_1/cleanup-retry`,
	inputDelivery: `${SESSION}/commands/by-client/client_1/cancel`,
	modelRetry: `${SESSION}/conversations/conversation_captain/turns/turn_1/retry-connection`,
	agentMessage: `${SESSION}/conversations/conversation_agent/agent-messages`,
	agentResume: `${SESSION}/agent-turns/turn_1/resume`,
	reminder: `${SESSION}/reminders/reminder_1/cancel`,
	abandon: `${SESSION}/conversations/conversation_captain/turns/turn_1/abandon`,
	binary: `${SESSION}/flow-runs/flow_run_1/node-results/result_1/content`,
	sse: `${SESSION}/operations/operation_1/shell-output/live`,
};

// These two routes already have frozen wire cells from task-36. When the
// production catalog gains them, retain their old keys/order and do not duplicate cells.
const previouslyUncataloguedRoutes: AppServerHttpRouteDescriptor[] = [
	"nimblings", "teammates/teammate_1/conversation",
].map((suffix) => ({
	surface: "mutation", route: `uncatalogued:${suffix}`, methods: ["POST"],
	pattern: ["sessions", { param: "sessionId" }, ...suffix.split("/")], samplePath: `${SESSION}/${suffix}`,
}));

export const HTTP_ROUTE_CHARACTERIZATION_GROUPS: RouteCharacterizationGroup[] = [
	...APP_SERVER_HTTP_PUBLIC_ROUTE_CATALOG.filter((route) => !previouslyUncataloguedRoutes.some(
		(existing) => existing.samplePath === route.samplePath && existing.methods[0] === route.methods[0],
	)).map(descriptorGroup),
	...Object.entries(domainSamples).map(([domain, path]) => ({
		key: `near-miss:${domain}`,
		cells: [
			{ name: "one-more", method: "POST", path: `${path}/extra`, body: "{", expectedStatus: 404 },
			// Remove the domain segment, retaining the session and leaf; removing an ID
			// instead can expose a genuine shorter read route (405 for POST).
			{ name: "one-less", method: "POST", path: path.split("/").filter((_, index) => index !== 3).join("/"), body: "{", expectedStatus: 404 },
		],
	})),
	{
		key: "boundary:reserved-and-workspace", cells: [
			{ name: "workspace-extra", method: "GET", path: "/workspace/extra", expectedStatus: 404 },
			{ name: "workspace-missing-prefix", method: "GET", path: "/teammates", expectedStatus: 404 },
			{ name: "workspace-teammates-extra", method: "GET", path: "/workspace/teammates/teammate_1/extra" },
			{ name: "workspace-refresh-get", method: "GET", path: "/workspace/teammates/refresh" },
			{ name: "workspace-refresh-patch", method: "PATCH", path: "/workspace/teammates/refresh", body: "{" },
			{ name: "preview-confirm-get", method: "GET", path: `${SESSION}/graph-previews/confirm` },
			{ name: "preview-restore-get", method: "GET", path: `${SESSION}/graph-previews/restore` },
			{ name: "preview-ai-node-get", method: "GET", path: `${SESSION}/graph-previews/ai-node` },
			{ name: "teammate-refresh-get", method: "GET", path: `${SESSION}/teammates/refresh` },
			{ name: "teammate-refresh-patch", method: "PATCH", path: `${SESSION}/teammates/refresh`, body: "{" },
			{ name: "element-tree-wins", method: "GET", path: `${SESSION}/elements/tree` },
		],
	},
	...previouslyUncataloguedRoutes.map(descriptorGroup),
	...["/settings", "/settings/global", "/settings/project", "/settings/apply", "/settings/mcp/reconnect"].map((path) => ({
		key: `settings:${path}`, cells: [
			...METHODS.map((method) => ({ name: `method:${method}`, method, path, body: "{" })),
			{ name: "unknown-query", method: "GET", path: `${path}?unknown_field=1` },
			...(path === "/settings" ? [] : [{ name: "limit-plus-one", method: path.endsWith("global") || path.endsWith("project") ? "PUT" : "POST",
				path, body: "x".repeat(64 * 1024 + 1), expectedStatus: 400 }]),
		],
	})),
];

export async function openHttpRouteCharacterizationHost() {
	// An isolated, empty database lets real binary and shell SSE readers refuse
	// absent objects normally. No hand-authored SQL, model, runtime or real write command.
	const db = await openTempSessionDb("session_app_server");
	const readCalls: HttpReadRouteCall[] = [];
	const mutationCalls: HttpMutationRouteCall[] = [];
	const unexpectedWrite = () => { throw new Error("Characterization must not invoke a real workspace write."); };
	const workspaceRoute = createWorkspaceRouteHandler({
		allowDrafts: false,
		captainModelSelection: () => ({ status: "unavailable", source: "current_configuration", scope: "captain",
			provider_id: null, model_id: null, reasoning_effort: null, effort_source: "unavailable" }),
		catalog: { list: async () => [], read: () => undefined, rename: unexpectedWrite },
		teammates: {
			list: async () => ({ status: "ok", teammates: [] }),
			read: async (teammateId: string) => ({ status: "not_found", teammate_id: teammateId }),
			mutate: unexpectedWrite,
		},
		deleteSession: async (session_id: string) => ({ status: "not_found", session_id }),
		admission: {}, startSession: unexpectedWrite,
	} as unknown as Parameters<typeof createWorkspaceRouteHandler>[0]);
	const context = { sessionId: "session_app_server", projectRoot: db.session.project_root, db } as AppServerContext;
	const common = {
		host: "127.0.0.1", port: 0,
		mutationFacades: createMissingMutationFacades(mutationCalls), workspaceRoute,
	};
	// Wrong-session reads use the real facades, so their exact 404 is not invented by a stub.
	const rejectionListener = await listenAppServerNodeHttpServer(context, common);
	const listener = await listenAppServerNodeHttpServer(context, {
		...common,
		readFacades: createRecordingReadFacades(readCalls),
		mutationFacades: createMissingMutationFacades(mutationCalls),
		workspaceRoute,
		// Settings method/body handling is real; malformed JSON must never reach a save.
		settingsService: { read: async () => { throw new Error("No settings fixture."); },
			save: unexpectedWrite, apply: unexpectedWrite, reconnectMcp: unexpectedWrite } as unknown as SettingsService,
	});
	return {
		async capture(cell: RouteCharacterizationCell): Promise<RouteCharacterizationResponse> {
			// No response normalization: IDs are fixed inputs; paths/ports/dates are not
			// exposed by these fixtures. HEAD's empty wire body is retained verbatim.
			// Date/connection headers are outside the snapshot; content-type and Allow are included.
			return new Promise((resolve, reject) => {
				const bytes = cell.body !== undefined && !["GET", "HEAD"].includes(cell.method)
					? Buffer.from(cell.body) : undefined;
				const req = request(new URL(cell.path, cell.name.startsWith("wrong-session") ? rejectionListener.url : listener.url), {
					// A rejected oversized request leaves unread bytes. Do not reuse its socket.
					method: cell.method, agent: false,
					headers: { "content-type": "application/json", ...(bytes ? { "content-length": String(bytes.length) } : {}) },
				}, (response) => {
					const chunks: Buffer[] = [];
					response.on("data", (chunk: Buffer) => chunks.push(chunk));
					response.on("error", reject);
					response.on("end", () => resolve({ status: response.statusCode!,
						contentType: typeof response.headers["content-type"] === "string" ? response.headers["content-type"] : null,
						allow: typeof response.headers.allow === "string" ? response.headers.allow : null,
						body: Buffer.concat(chunks).toString("utf8") }));
				});
				req.on("error", reject);
				req.end(bytes);
			});
		},
		async close() {
			await listener.close();
			await rejectionListener.close();
			closeTempSessionDb(db);
		},
	};
}
